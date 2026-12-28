const { app, BrowserWindow, Tray, Menu, ipcMain, powerMonitor, desktopCapturer, screen, safeStorage, nativeImage } = require('electron');
const fs = require('fs');
const path = require('path');
const { Api } = require('./api');
const { WindowWatcher } = require('./window-watcher');

const TICK_MS = 5000;
const FLUSH_MS = 60000;
const AUTO_STOP_IDLE_SEC = 60 * 60; // clock out after 1 hour with no activity
const MAX_QUEUE_ROWS = 20000;
const MAX_PENDING_SHOTS = 300;
const SHOT_MAX_WIDTH = 1366;
const SHOT_JPEG_QUALITY = 55;

let win = null;
let tray = null;
let quitting = false;
let api = null;
let profile = null;
let settings = { screenshot_interval_min: 10, idle_threshold_min: 5 };
let userDir, pendingDir, queueFile, sessionFile, configFile;
let watcher = null;

const st = {
  tracking: false,
  session: null,        // { id, started_at }
  activeSec: 0,
  idleSec: 0,
  earlierActiveSec: 0,  // from earlier sessions today
  earlierTrackedSec: 0, // active + idle from earlier sessions today
  earlierShiftSec: 0,   // active + idle since the last clock in (the big timer); zero after clock out
  dayState: 'out',      // 'out' (not clocked in), 'working', 'paused'
  lastSessionId: null,
  idleStreak: 0,
  locked: false,
  lastTick: 0,
  segs: new Map(),
  pending: [],          // recent active ticks, held until we know the user was not idle
  lastError: '',
  queue: [],
  lastShotAt: null,
  lastSyncAt: null,
  syncError: '',
  message: '',
};
let tickTimer = null, flushTimer = null, shotTimer = null, settingsTimer = null;
let flushing = false;
let stopping = false;

// ---------- files ----------
function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { return fallback; }
}
function writeJson(file, data) {
  try { fs.writeFileSync(file, JSON.stringify(data)); } catch (_) {}
}
function loadConfig() {
  // config.json next to the app (resources folder) lets the admin pre-fill the workspace for everyone
  for (const file of [path.join(process.resourcesPath || '', 'config.json'), path.join(__dirname, '..', 'config.json')]) {
    const baked = readJson(file, {});
    if (baked.supabaseUrl && baked.supabaseKey) return { ...baked, baked: true };
  }
  return { ...readJson(configFile, {}), baked: false };
}
function saveSession(s) {
  try {
    if (!s) { fs.rmSync(sessionFile, { force: true }); return; }
    const raw = JSON.stringify({ refresh_token: s.refresh_token, user: s.user });
    if (safeStorage.isEncryptionAvailable()) fs.writeFileSync(sessionFile, safeStorage.encryptString(raw));
  } catch (_) {}
}
function loadSession() {
  try {
    if (!fs.existsSync(sessionFile) || !safeStorage.isEncryptionAvailable()) return null;
    return JSON.parse(safeStorage.decryptString(fs.readFileSync(sessionFile)));
  } catch (_) { return null; }
}

function initApi() {
  const cfg = loadConfig();
  api = new Api(cfg.supabaseUrl, cfg.supabaseKey);
  api.onSession = (s) => { saveSession(s); if (!s) onLoggedOut(); };
}

// ---------- state to window ----------
function publicState() {
  return {
    configured: !!(api && api.ready),
    loggedIn: !!(api && api.session && profile),
    name: profile ? profile.full_name : '',
    email: api && api.session ? api.session.user.email : '',
    tracking: st.tracking,
    startedAt: st.session ? st.session.started_at : null,
    activeSec: Math.round(st.activeSec),
    idleSec: Math.round(st.idleSec),
    todayActiveSec: Math.round(st.earlierActiveSec + st.activeSec),
    todayTrackedSec: Math.round(st.earlierTrackedSec + st.activeSec + st.idleSec),
    shiftSec: Math.round(st.earlierShiftSec + st.activeSec + st.idleSec),
    dayState: st.tracking ? 'working' : st.dayState,
    isIdle: st.tracking && isIdleNow(),
    intervalMin: settings.screenshot_interval_min,
    lastShotAt: st.lastShotAt,
    lastSyncAt: st.lastSyncAt,
    syncError: st.syncError,
    message: st.message,
    lastError: st.lastError,
    version: app.getVersion(),
    updateReady: updateReady,
  };
}
function push() {
  if (win && !win.isDestroyed()) win.webContents.send('state', publicState());
  updateTray();
}

// ---------- login ----------
async function loadProfile() {
  const rows = await api.rest('GET', 'profiles?id=eq.' + api.session.user.id + '&select=full_name,role,active');
  if (!rows || !rows.length) throw new Error('Your account is not set up yet. Ask your admin.');
  if (!rows[0].active) throw new Error('Your account is turned off. Ask your admin.');
  profile = rows[0];
  await loadSettings();
  await loadToday();
}
async function loadSettings() {
  try {
    const rows = await api.rest('GET', 'settings?id=eq.1&select=screenshot_interval_min,idle_threshold_min');
    if (rows && rows[0]) settings = rows[0];
  } catch (_) {}
}
function fmtHm(sec) {
  const m = Math.floor(sec / 60);
  return Math.floor(m / 60) + 'h ' + String(m % 60).padStart(2, '0') + 'm';
}
function localMidnight(daysAgo) {
  const d = new Date(); d.setHours(0, 0, 0, 0); d.setDate(d.getDate() - (daysAgo || 0));
  return d;
}
async function loadToday() {
  try {
    const rows = await api.rest('GET', 'work_sessions?user_id=eq.' + api.session.user.id +
      '&started_at=gte.' + encodeURIComponent(localMidnight(0).toISOString()) + '&select=id,active_seconds,idle_seconds,end_reason&order=started_at');
    const earlier = (rows || []).filter((r) => !st.session || r.id !== st.session.id);
    st.earlierActiveSec = earlier.reduce((a, r) => a + (r.active_seconds || 0), 0);
    st.earlierTrackedSec = earlier.reduce((a, r) => a + (r.active_seconds || 0) + (r.idle_seconds || 0), 0);
    if (!st.tracking) {
      const last = earlier[earlier.length - 1];
      st.lastSessionId = last ? last.id : null;
      st.dayState = last && last.end_reason !== 'clock_out' ? 'paused' : 'out';
      // the current shift is everything after the last clock out
      let shift = 0;
      for (const r of earlier) { if (r.end_reason === 'clock_out') shift = 0; else shift += (r.active_seconds || 0) + (r.idle_seconds || 0); }
      st.earlierShiftSec = shift;
    }
  } catch (_) {}
}
// the employee's own report for the last 7 days
async function loadReport() {
  const rows = await api.rest('GET', 'work_sessions?user_id=eq.' + api.session.user.id +
    '&started_at=gte.' + encodeURIComponent(localMidnight(6).toISOString()) +
    '&select=id,started_at,ended_at,last_seen_at,active_seconds,idle_seconds,end_reason&order=started_at');
  const days = new Map();
  for (let n = 0; n < 7; n++) { const d = localMidnight(n); days.set(d.toDateString(), { date: d.toISOString(), first: null, last: null, clockedOut: false, tracked: 0, active: 0, idle: 0 }); }
  for (const r of rows || []) {
    const day = days.get(new Date(r.started_at).toDateString());
    if (!day) continue;
    const live = st.session && r.id === st.session.id;
    const a = live ? Math.round(st.activeSec) : r.active_seconds, i = live ? Math.round(st.idleSec) : r.idle_seconds;
    day.active += a; day.idle += i; day.tracked += a + i;
    if (!day.first) day.first = r.started_at;
    day.last = live ? null : (r.ended_at || r.last_seen_at);
    day.clockedOut = !live && r.end_reason === 'clock_out';
    day.working = !!live;
  }
  return [...days.values()];
}
function niceAuthError(e) {
  const m = String(e && e.message || e);
  if (/EMAIL_NOT_INVITED|Database error saving new user/i.test(m)) return 'This email is not on the team list. Ask your admin to add you first.';
  if (/Invalid login credentials/i.test(m)) return 'Wrong email or password.';
  if (/already registered|already been registered/i.test(m)) return 'This email already has a password. Use Log in.';
  if (/abort|fetch failed|ENOTFOUND|network/i.test(m)) return 'No internet connection. Try again.';
  return m;
}
function onLoggedOut() {
  profile = null;
  if (st.tracking) stopTracking(true);
  push();
}

// ---------- tracking ----------
function sysIdleSec() {
  try { return powerMonitor.getSystemIdleTime(); } catch (_) { return 0; }
}
function isIdleNow() {
  return st.locked || sysIdleSec() >= settings.idle_threshold_min * 60;
}
function addSeg(idle, appName, title, atMs, dt) {
  const key = (idle ? '1' : '0') + '\u0001' + appName + '\u0001' + title;
  const seg = st.segs.get(key);
  if (seg) seg.seconds += dt;
  else st.segs.set(key, { app: appName, title, is_idle: idle, started_at: new Date(atMs).toISOString(), seconds: dt });
}
function commitPending(all) {
  const keepMs = settings.idle_threshold_min * 60000 + 15000;
  while (st.pending.length && (all || Date.now() - st.pending[0].at > keepMs)) {
    const p = st.pending.shift();
    addSeg(false, p.app, p.title, p.at, p.dt);
  }
}

// errors are shown in the app and sent to the dashboard (Settings > Tracker problems)
const reported = new Map();
function reportError(where, e) {
  const text = (where + ': ' + String(e && e.message || e)).slice(0, 300);
  st.lastError = text;
  const last = reported.get(text) || 0;
  if (Date.now() - last < 10 * 60000) return;
  reported.set(text, Date.now());
  if (api && api.session) {
    api.rest('POST', 'client_log', { user_id: api.session.user.id, message: text, app_version: app.getVersion() }, 'return=minimal').catch(() => {});
  }
}

function tick() {
  if (!st.tracking) return;
  const now = Date.now();
  let dt = (now - st.lastTick) / 1000;
  st.lastTick = now;
  if (dt <= 0) return;
  if (dt > 30) dt = 0; // computer was asleep, do not count the gap
  const idleSecs = sysIdleSec();
  const idle = st.locked || idleSecs >= settings.idle_threshold_min * 60;
  if (dt > 0) {
    if (idle) {
      // the minutes before idle was detected had no input either: move them from active to idle
      const cutoff = now - idleSecs * 1000;
      const keep = [];
      for (const p of st.pending) {
        if (p.at >= cutoff) { addSeg(true, 'Idle', '', p.at, p.dt); st.activeSec -= p.dt; st.idleSec += p.dt; st.idleStreak += p.dt; }
        else keep.push(p);
      }
      st.pending = keep;
      commitPending(true);
      addSeg(true, 'Idle', '', now - dt * 1000, dt);
      st.idleSec += dt; st.idleStreak += dt;
    } else {
      const w = watcher.current;
      let appName = (w.app || 'Unknown').slice(0, 120);
      const title = (w.title || '').slice(0, 200);
      if (appName === 'Electron' && title === 'Kelvin') appName = 'Kelvin';
      st.pending.push({ at: now - dt * 1000, dt, app: appName, title });
      st.activeSec += dt; st.idleStreak = 0;
      commitPending(false);
    }
  }
  if (!stopping && st.idleStreak >= AUTO_STOP_IDLE_SEC) {
    st.message = 'Paused after 1 hour with no activity.';
    stopTracking(false, 'auto');
    return;
  }
  push();
}

function drainSegs() {
  for (const seg of st.segs.values()) {
    const secs = Math.round(seg.seconds);
    if (secs < 1 || !st.session) continue;
    st.queue.push({ user_id: api.session.user.id, session_id: st.session.id, started_at: seg.started_at,
      seconds: secs, app: seg.app, title: seg.title, is_idle: seg.is_idle });
  }
  st.segs.clear();
  if (st.queue.length > MAX_QUEUE_ROWS) st.queue.splice(0, st.queue.length - MAX_QUEUE_ROWS);
  writeJson(queueFile, st.queue);
}

async function flush(final, reason) {
  if (flushing) return;
  flushing = true;
  try {
    if (st.session) drainSegs();
    if (!api || !api.session) return;
    // 1. activity rows
    st.queue = st.queue.filter((r) => r.user_id === api.session.user.id);
    while (st.queue.length) {
      const batch = st.queue.slice(0, 500);
      try {
        await api.rest('POST', 'activity', batch, 'return=minimal');
      } catch (e) {
        // a rejected batch (not a network problem) would block the queue forever, so drop it
        if (![400, 403, 409, 422].includes(e.status)) throw e;
      }
      st.queue.splice(0, batch.length);
      writeJson(queueFile, st.queue);
    }
    // 2. session heartbeat
    if (st.session) {
      const body = { last_seen_at: new Date().toISOString(), active_seconds: Math.round(st.activeSec), idle_seconds: Math.round(st.idleSec) };
      if (final) { body.ended_at = final; body.end_reason = reason || 'pause'; }
      await api.rest('PATCH', 'work_sessions?id=eq.' + st.session.id, body, 'return=minimal');
    }
    // 3. screenshots waiting to upload
    try { await uploadPendingShots(); } catch (e) { reportError('Screenshot upload failed', e); throw e; }
    st.lastSyncAt = new Date().toISOString();
    st.syncError = '';
  } catch (e) {
    st.syncError = e.loggedOut ? 'Please log in again.' : 'Offline. Data is saved and will upload later.';
  } finally {
    flushing = false;
    push();
  }
}

async function startTracking() {
  if (st.tracking || !profile) return;
  st.message = '';
  await loadSettings();
  const startedAt = new Date().toISOString();
  const rows = await api.rest('POST', 'work_sessions',
    { user_id: api.session.user.id, started_at: startedAt, last_seen_at: startedAt }, 'return=representation');
  await loadToday();
  st.session = { id: rows[0].id, started_at: startedAt };
  st.activeSec = 0; st.idleSec = 0; st.idleStreak = 0; st.segs.clear(); st.pending = []; st.lastError = '';
  st.lastTick = Date.now();
  st.tracking = true;
  st.dayState = 'working';
  watcher.start();
  tickTimer = setInterval(tick, TICK_MS);
  flushTimer = setInterval(() => flush(null), FLUSH_MS);
  settingsTimer = setInterval(loadSettings, 10 * 60000);
  scheduleShot(0);
  push();
}

async function stopTracking(skipSync, reason) {
  if (!st.tracking || stopping) return;
  stopping = true;
  try {
  tick();
  commitPending(true);
  st.tracking = false;
  clearInterval(tickTimer); clearInterval(flushTimer); clearInterval(settingsTimer); clearTimeout(shotTimer);
  watcher.stop();
  // if it stopped because of a long idle, end the session when the idle time began
  const endedAt = new Date(Date.now() - (st.idleStreak >= AUTO_STOP_IDLE_SEC ? st.idleStreak * 1000 : 0)).toISOString();
  if (!skipSync) {
    for (let i = 0; i < 100 && flushing; i++) await new Promise((r) => setTimeout(r, 100));
    await flush(endedAt, reason || 'pause');
  }
  st.earlierActiveSec += st.activeSec;
  st.earlierTrackedSec += st.activeSec + st.idleSec;
  st.earlierShiftSec = reason === 'clock_out' ? 0 : st.earlierShiftSec + st.activeSec + st.idleSec;
  st.activeSec = 0; st.idleSec = 0;
  st.lastSessionId = st.session ? st.session.id : st.lastSessionId;
  st.session = null;
  st.dayState = reason === 'clock_out' ? 'out' : 'paused';
  } finally { stopping = false; }
  push();
}

// ---------- screenshots ----------
function scheduleShot(windowIndex) {
  clearTimeout(shotTimer);
  if (!st.tracking || !st.session) return;
  const interval = settings.screenshot_interval_min * 60000;
  const start = new Date(st.session.started_at).getTime();
  // one screenshot at a random moment inside each interval window
  let at = start + windowIndex * interval + (0.05 + Math.random() * 0.9) * interval;
  let idx = windowIndex;
  while (at <= Date.now()) { idx += 1; at = start + idx * interval + (0.05 + Math.random() * 0.9) * interval; }
  shotTimer = setTimeout(async () => {
    try { await takeShot(); } catch (e) { reportError('Screenshot failed', e); }
    scheduleShot(idx + 1);
  }, at - Date.now());
}

async function takeShot() {
  if (!st.tracking || st.locked) return; // still captured when idle, so the admin sees what was on screen
  const primary = screen.getPrimaryDisplay();
  const fullW = Math.round(primary.size.width * primary.scaleFactor);
  const fullH = Math.round(primary.size.height * primary.scaleFactor);
  const scale = Math.min(1, SHOT_MAX_WIDTH / fullW);
  const sources = await desktopCapturer.getSources({ types: ['screen'],
    thumbnailSize: { width: Math.round(fullW * scale), height: Math.round(fullH * scale) } });
  if (!sources.length) throw new Error('Windows returned no screen to capture');
  const src = sources.find((s) => String(s.display_id) === String(primary.id)) || sources[0];
  if (!src.thumbnail || src.thumbnail.isEmpty()) throw new Error('The captured image was empty');
  const jpeg = src.thumbnail.toJPEG(SHOT_JPEG_QUALITY);
  const now = new Date();
  const uid = api.session.user.id;
  const name = now.getTime() + '.jpg';
  const meta = { user_id: uid, session_id: st.session.id, taken_at: now.toISOString(),
    path: uid + '/' + now.toISOString().slice(0, 10) + '/' + name,
    app: (watcher.current.app || '').slice(0, 120), title: (watcher.current.title || '').slice(0, 200) };
  fs.writeFileSync(path.join(pendingDir, name), jpeg);
  writeJson(path.join(pendingDir, name + '.json'), meta);
  st.lastShotAt = meta.taken_at;
  push();
  uploadPendingShots().catch((e) => reportError('Screenshot upload failed', e));
}

let uploadingShots = false;
async function uploadPendingShots() {
  if (uploadingShots || !api || !api.session) return;
  uploadingShots = true;
  try {
    let files = fs.readdirSync(pendingDir).filter((f) => f.endsWith('.jpg')).sort();
    while (files.length > MAX_PENDING_SHOTS) { // too many waiting: drop the oldest
      const old = files.shift();
      fs.rmSync(path.join(pendingDir, old), { force: true });
      fs.rmSync(path.join(pendingDir, old + '.json'), { force: true });
    }
    for (const f of files) {
      const img = path.join(pendingDir, f);
      const meta = readJson(img + '.json', null);
      if (!meta || meta.user_id !== api.session.user.id) {
        if (!meta) fs.rmSync(img, { force: true });
        continue;
      }
      await api.upload('screenshots', meta.path, fs.readFileSync(img), 'image/jpeg');
      try {
        await api.rest('POST', 'screenshots', meta, 'return=minimal');
      } catch (e) {
        if (e.status !== 409) throw e; // 409 = row already saved on an earlier try
      }
      fs.rmSync(img, { force: true });
      fs.rmSync(img + '.json', { force: true });
    }
  } finally { uploadingShots = false; }
}

// ---------- automatic updates ----------
let updateReady = false;
function setupUpdates() {
  if (!app.isPackaged || process.platform !== 'win32') return;
  if (!fs.existsSync(path.join(process.resourcesPath, 'app-update.yml'))) return; // zip copy: no auto update
  let autoUpdater;
  try { ({ autoUpdater } = require('electron-updater')); } catch (e) { reportError('Updater missing', e); return; }
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true; // installs quietly the next time the app closes
  autoUpdater.on('error', (e) => reportError('Update check failed', e));
  autoUpdater.on('update-downloaded', () => {
    updateReady = true;
    push();
    installUpdateIfFree(autoUpdater);
  });
  const check = () => autoUpdater.checkForUpdates().catch(() => {});
  setTimeout(check, 15000);
  setInterval(check, 3 * 60 * 60000);
  setInterval(() => installUpdateIfFree(autoUpdater), 5 * 60000);
}
function installUpdateIfFree(autoUpdater) {
  // never interrupt a running timer: restart into the new version only while the timer is stopped
  if (!updateReady || st.tracking || quitting) return;
  quitting = true;
  try { autoUpdater.quitAndInstall(true, true); } catch (_) { quitting = false; }
}

// ---------- window and tray ----------
function iconPath(name) { return path.join(__dirname, '..', 'assets', name); }

function createWindow() {
  win = new BrowserWindow({
    width: 400, height: 660, resizable: false, maximizable: false, fullscreenable: false,
    show: false, title: 'Kelvin', icon: iconPath('icon.png'), backgroundColor: '#f6f6f4',
    autoHideMenuBar: true,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, backgroundThrottling: false },
  });
  win.setMenu(null);
  win.loadFile(path.join(__dirname, 'ui.html'));
  win.once('ready-to-show', () => win.show());
  win.on('close', (e) => {
    if (!quitting && st.tracking) { e.preventDefault(); win.hide(); }
  });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
}
function showWindow() {
  if (!win || win.isDestroyed()) createWindow(); else { win.show(); win.focus(); }
}
function updateTray() {
  if (!tray) return;
  tray.setToolTip(st.tracking ? 'Kelvin: working' : (st.dayState === 'paused' ? 'Kelvin: paused' : 'Kelvin: clocked out'));
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Open Kelvin', click: showWindow },
    st.tracking
      ? { label: 'Pause', click: () => stopTracking(false, 'pause') }
      : { label: st.dayState === 'paused' ? 'Resume' : 'Clock in', enabled: !!profile, click: () => startTracking().catch(() => {}) },
    { type: 'separator' },
    { label: 'Quit', click: () => app.quit() },
  ]));
}

// ---------- app start ----------
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', showWindow);

  app.whenReady().then(async () => {
    userDir = app.getPath('userData');
    pendingDir = path.join(userDir, 'pending-shots');
    fs.mkdirSync(pendingDir, { recursive: true });
    queueFile = path.join(userDir, 'queue.json');
    sessionFile = path.join(userDir, 'session.bin');
    configFile = path.join(userDir, 'config.json');
    st.queue = readJson(queueFile, []);
    watcher = new WindowWatcher(userDir);
    initApi();

    try {
      tray = new Tray(nativeImage.createFromPath(iconPath('tray.png')));
      tray.on('click', showWindow);
    } catch (_) { tray = null; }

    powerMonitor.on('lock-screen', () => { st.locked = true; });
    powerMonitor.on('unlock-screen', () => { st.locked = false; });
    powerMonitor.on('suspend', () => { if (st.tracking) { tick(); flush(null); } });
    powerMonitor.on('resume', () => { st.lastTick = Date.now(); });

    const saved = loadSession();
    if (api.ready && saved) {
      api.restore(saved);
      try { await loadProfile(); flush(null); } catch (e) { if (e.loggedOut || !api.session) profile = null; }
    }
    createWindow();
    updateTray();
    setupUpdates();
  });

  app.on('window-all-closed', () => { if (!st.tracking) app.quit(); });

  app.on('before-quit', (e) => {
    if (quitting) return;
    quitting = true;
    if (st.tracking) {
      e.preventDefault();
      Promise.race([stopTracking(false, 'pause'), new Promise((r) => setTimeout(r, 8000))]).finally(() => app.exit(0));
    }
  });
}

// ---------- messages from the window ----------
ipcMain.handle('open-reset', () => { require('electron').shell.openExternal('https://kelvin.motiongraphix.io/'); return { ok: true }; });

ipcMain.handle('get-state', () => publicState());

ipcMain.handle('save-config', (_e, { url, key }) => {
  const test = new Api(url, key);
  if (!test.ready) return { ok: false, error: 'Enter the project URL (starts with https://) and the key.' };
  writeJson(configFile, { supabaseUrl: test.url, supabaseKey: test.key });
  initApi();
  push();
  return { ok: true };
});

ipcMain.handle('login', async (_e, { email, password, create }) => {
  try {
    email = String(email || '').trim().toLowerCase();
    if (!email || !password) return { ok: false, error: 'Enter your email and password.' };
    if (create) {
      if (String(password).length < 8) return { ok: false, error: 'Use at least 8 characters for the password.' };
      const loggedIn = await api.signUp(email, password);
      if (!loggedIn) return { ok: false, info: 'Check your email and click the confirm link. Then log in here.' };
    } else {
      await api.signIn(email, password);
    }
    await loadProfile();
    flush(null);
    push();
    return { ok: true };
  } catch (e) {
    if (api.session && !profile) api.signOut();
    return { ok: false, error: niceAuthError(e) };
  }
});

ipcMain.handle('logout', async () => {
  if (st.tracking) await stopTracking(false, 'pause');
  api.signOut();
  return { ok: true };
});

ipcMain.handle('start', async () => {
  try { await startTracking(); return { ok: true }; }
  catch (e) { return { ok: false, error: e.loggedOut ? 'Please log in again.' : 'Could not start. Check your internet and try again.' }; }
});

ipcMain.handle('pause', async () => { await stopTracking(false, 'pause'); return { ok: true }; });

ipcMain.handle('clockout', async () => {
  try {
    if (st.tracking) await stopTracking(false, 'clock_out');
    else if (st.lastSessionId) {
      await api.rest('PATCH', 'work_sessions?id=eq.' + st.lastSessionId, { end_reason: 'clock_out' }, 'return=minimal');
      st.dayState = 'out';
      st.earlierShiftSec = 0;
    }
    st.message = 'Clocked out. Total today: ' + fmtHm(st.earlierTrackedSec) + '.';
    push();
    return { ok: true };
  } catch (e) { return { ok: false, error: 'Could not clock out. Check your internet and try again.' }; }
});

ipcMain.handle('leave-list', async () => {
  try {
    const rows = await api.rest('GET', 'leave_requests?user_id=eq.' + api.session.user.id + '&select=id,from_day,to_day,kind,reason,status,created_at&order=created_at.desc&limit=20');
    return { ok: true, rows: rows || [] };
  } catch (e) { return { ok: false, error: 'Could not load your leave requests. Check your internet.' }; }
});
ipcMain.handle('leave-create', async (_e, { from, to, kind, reason }) => {
  try {
    const ok = (v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ''));
    if (!ok(from) || !ok(to)) return { ok: false, error: 'Pick the first and last day.' };
    if (to < from) return { ok: false, error: 'The last day is before the first day.' };
    if (!['casual', 'sick', 'annual', 'unpaid', 'other'].includes(kind)) kind = 'other';
    await api.rest('POST', 'leave_requests', { user_id: api.session.user.id, from_day: from, to_day: to, kind, reason: String(reason || '').slice(0, 300) }, 'return=minimal');
    return { ok: true };
  } catch (e) { return { ok: false, error: 'Could not send the request. Check your internet and try again.' }; }
});
ipcMain.handle('leave-cancel', async (_e, id) => {
  try { await api.rest('DELETE', 'leave_requests?id=eq.' + Number(id) + '&status=eq.pending', undefined, 'return=minimal'); return { ok: true }; }
  catch (e) { return { ok: false, error: 'Could not cancel the request.' }; }
});

ipcMain.handle('report', async () => {
  try { return { ok: true, days: await loadReport() }; }
  catch (e) { return { ok: false, error: 'Could not load the report. Check your internet.' }; }
});
