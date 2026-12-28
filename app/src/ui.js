const $ = (id) => document.getElementById(id);
let state = null;
let stateAt = 0;
let createMode = false;
let busy = false;
let pane = 'timer';

function hm(sec) {
  const m = Math.floor(sec / 60);
  return Math.floor(m / 60) + 'h ' + String(m % 60).padStart(2, '0') + 'm';
}
function hms(sec) {
  const p = (n) => String(n).padStart(2, '0');
  return p(Math.floor(sec / 3600)) + ':' + p(Math.floor(sec / 60) % 60) + ':' + p(Math.floor(sec) % 60);
}
function timeOf(iso) {
  return iso ? new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : null;
}
function show(id) {
  for (const v of document.querySelectorAll('.view')) v.classList.toggle('show', v.id === id);
}
function setState(s) { state = s; stateAt = Date.now(); render(); }

function render() {
  if (!state) return;
  const s = state;
  $('logout').hidden = !s.loggedIn;
  const working = s.dayState === 'working', paused = s.dayState === 'paused';
  $('dot').className = 'dot' + (working ? (s.isIdle ? ' idle' : ' on') : '');
  $('dot').textContent = working ? (s.isIdle ? 'Idle' : 'Working') : (paused ? 'Paused' : 'Clocked out');
  if (!s.configured) return show('v-setup');
  if (!s.loggedIn) return show('v-login');
  show('v-main');
  $('hello').textContent = (s.name ? 'Hi, ' + s.name.split(' ')[0] : s.email) + '. This shift';
  const primary = $('primary');
  primary.textContent = working ? 'Pause' : (paused ? 'Resume' : 'Clock in');
  primary.className = 'big' + (working ? ' pause' : '');
  primary.disabled = busy;
  $('clockout').hidden = !(working || paused);
  $('clockout').disabled = busy;
  const st = $('status');
  st.className = 'status' + (working && s.isIdle ? ' idle' : '');
  st.textContent = working
    ? (s.isIdle ? 'No mouse or keyboard activity' : 'Working since ' + timeOf(s.startedAt))
    : (s.message || (paused ? 'Paused. Press Resume to continue.' : 'Not clocked in'));
  $('r-today').textContent = hm(s.todayActiveSec);
  $('r-idle').textContent = hm(Math.max(0, s.todayTrackedSec - s.todayActiveSec));
  $('r-shot').textContent = timeOf(s.lastShotAt) || 'None';
  $('r-sync').textContent = (s.lastSyncAt ? 'Synced at ' + timeOf(s.lastSyncAt) : 'Not synced yet') + '  ·  v' + s.version + (s.updateReady ? '  ·  update ready' : '');
  const n = $('notice');
  if (s.syncError) { n.className = 'notice warn'; n.textContent = s.syncError; }
  else if (s.lastError) { n.className = 'notice warn'; n.textContent = 'Problem: ' + s.lastError; }
  else {
    n.className = 'notice';
    n.textContent = 'While you are clocked in and not paused, Kelvin records the app and window you use, idle time, and one random screenshot every ' +
      s.intervalMin + (s.intervalMin === 1 ? ' minute' : ' minutes') + '. Nothing is recorded while paused or clocked out.';
  }
  drawClock();
}

// time in the current shift: continues after a pause, goes back to zero after clock out
function drawClock() {
  if (!state || !state.loggedIn) return;
  const extra = state.dayState === 'working' ? (Date.now() - stateAt) / 1000 : 0;
  $('clock').textContent = hms(Math.max(0, state.shiftSec + extra));
}
setInterval(drawClock, 1000);

// ---------- tabs and report ----------
function showPane(name) {
  pane = name;
  $('tab-timer').classList.toggle('on', name === 'timer');
  $('tab-report').classList.toggle('on', name === 'report');
  $('tab-leave').classList.toggle('on', name === 'leave');
  $('p-timer').hidden = name !== 'timer';
  $('p-report').hidden = name !== 'report';
  $('p-leave').hidden = name !== 'leave';
  if (name === 'report') loadReport();
  if (name === 'leave') loadLeave();
}
$('tab-leave').addEventListener('click', () => showPane('leave'));

// ---------- leave requests ----------
const KINDS = { casual: 'Casual leave', sick: 'Sick leave', annual: 'Annual leave', unpaid: 'Unpaid leave', other: 'Other' };
function dayLabel(iso) { const [y, m, d] = iso.split('-').map(Number); return new Date(y, m - 1, d).toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' }); }
async function loadLeave() {
  const box = $('lv-rows');
  const res = await window.tracker.leaveList();
  if (!res.ok) { box.replaceChildren(div('rrow none', res.error)); return; }
  if (!res.rows.length) { box.replaceChildren(div('rrow none', 'No leave requests yet.')); return; }
  box.replaceChildren(...res.rows.map((r) => {
    const row = document.createElement('div'); row.className = 'rrow';
    const tag = document.createElement('span'); tag.className = 'tag ' + r.status; tag.textContent = r.status === 'pending' ? 'Waiting' : r.status === 'approved' ? 'Approved' : 'Rejected';
    const right = div('h', ''); right.append(tag);
    row.append(div('d', r.from_day === r.to_day ? dayLabel(r.from_day) : dayLabel(r.from_day) + ' to ' + dayLabel(r.to_day)), right, div('s', KINDS[r.kind] || r.kind));
    const act = div('s r', '');
    if (r.status === 'pending') { const b = document.createElement('button'); b.className = 'link'; b.textContent = 'Cancel'; b.addEventListener('click', async () => { await window.tracker.leaveCancel(r.id); loadLeave(); }); act.append(b); }
    row.append(act);
    return row;
  }));
}
$('lv-send').addEventListener('click', async () => {
  const note = $('lv-note'), btn = $('lv-send');
  const from = $('lv-from').value, to = $('lv-to').value || from;
  btn.disabled = true; note.className = 'note'; note.textContent = 'Sending...';
  const res = await window.tracker.leaveCreate({ from, to, kind: $('lv-kind').value, reason: $('lv-reason').value });
  btn.disabled = false;
  if (!res.ok) { note.className = 'note err'; note.textContent = res.error; return; }
  note.className = 'note ok'; note.textContent = 'Request sent. HR will approve or reject it.';
  $('lv-from').value = ''; $('lv-to').value = ''; $('lv-reason').value = '';
  loadLeave();
});
$('tab-timer').addEventListener('click', () => showPane('timer'));
$('tab-report').addEventListener('click', () => showPane('report'));

function div(cls, text) { const d = document.createElement('div'); d.className = cls; d.textContent = text; return d; }
async function loadReport() {
  const box = $('rep-rows');
  if (!box.children.length) box.replaceChildren(div('rrow none', 'Loading...'));
  const res = await window.tracker.report();
  if (!res.ok) { box.replaceChildren(div('rrow none', res.error)); return; }
  let total = 0;
  const today = new Date().toDateString();
  box.replaceChildren(...res.days.map((d) => {
    total += d.tracked;
    const date = new Date(d.date);
    const row = document.createElement('div');
    row.className = 'rrow' + (d.first ? '' : ' none');
    const label = date.toDateString() === today ? 'Today' : date.toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' });
    row.append(div('d', label), div('h', d.first ? hm(d.tracked) : 'No time'));
    if (d.first) {
      const span = d.working ? 'In ' + timeOf(d.first) + ', working now' : (d.clockedOut ? timeOf(d.first) + ' to ' + timeOf(d.last) : 'In ' + timeOf(d.first) + ', no clock out');
      row.append(div('s', span), div('s r', 'Active ' + hm(d.active)));
    }
    return row;
  }));
  $('rep-total').textContent = hm(total) + ' worked';
}
setInterval(() => { if (pane === 'report' && state && state.loggedIn) loadReport(); }, 60000);

// ---------- login ----------
function setLoginMode(create) {
  createMode = create;
  $('login-title').textContent = create ? 'Create your account' : 'Welcome back';
  $('login-sub').textContent = create ? 'Use the work email your admin added.' : 'Log in with your work email.';
  $('login-btn').textContent = create ? 'Create account' : 'Log in';
  $('switch-text').textContent = create ? 'Already have a password?' : 'First time here?';
  $('switch-link').textContent = create ? 'Log in' : 'Create your account';
  $('password').autocomplete = create ? 'new-password' : 'current-password';
  $('login-note').textContent = '';
}
$('switch-link').addEventListener('click', () => setLoginMode(!createMode));
$('forgot-link').addEventListener('click', () => window.tracker.openReset());

async function doLogin() {
  if (busy) return;
  busy = true; $('login-btn').disabled = true;
  const note = $('login-note');
  note.className = 'note'; note.textContent = 'Please wait...';
  const res = await window.tracker.login($('email').value, $('password').value, createMode);
  busy = false; $('login-btn').disabled = false;
  if (res.ok) { note.textContent = ''; $('password').value = ''; showPane('timer'); setState(await window.tracker.getState()); }
  else if (res.info) { setLoginMode(false); note.className = 'note ok'; note.textContent = res.info; }
  else { note.className = 'note err'; note.textContent = res.error; }
}
$('login-btn').addEventListener('click', doLogin);
$('password').addEventListener('keydown', (e) => { if (e.key === 'Enter') doLogin(); });

$('cfg-save').addEventListener('click', async () => {
  const res = await window.tracker.saveConfig($('cfg-url').value, $('cfg-key').value);
  const note = $('cfg-note');
  if (res.ok) { note.textContent = ''; setState(await window.tracker.getState()); }
  else { note.className = 'note err'; note.textContent = res.error; }
});

// ---------- clock in, pause, resume, clock out ----------
async function act(fn) {
  if (busy || !state) return;
  busy = true; render();
  const res = await fn();
  busy = false;
  const s = await window.tracker.getState();
  if (res && !res.ok && res.error) s.message = res.error;
  setState(s);
}
$('primary').addEventListener('click', () => act(() => state.dayState === 'working' ? window.tracker.pause() : window.tracker.start()));
$('clockout').addEventListener('click', () => act(() => window.tracker.clockOut()));

$('logout').addEventListener('click', async () => {
  await window.tracker.logout();
  setState(await window.tracker.getState());
});

window.tracker.onState(setState);
window.tracker.getState().then(setState);
