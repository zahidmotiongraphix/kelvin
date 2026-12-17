// Small Supabase client using plain fetch (no extra libraries).
class Api {
  constructor(url, key) {
    this.url = String(url || '').trim().replace(/\/+$/, '');
    this.key = String(key || '').trim();
    this.session = null; // { access_token, refresh_token, expires_at, user }
    this.onSession = null; // called when tokens change
    this._refreshing = null;
  }

  get ready() { return /^(https:\/\/.+|http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$)/.test(this.url) && this.key.length > 20; }

  async _fetch(path, opts = {}, timeoutMs = 20000) {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      return await fetch(this.url + path, { ...opts, signal: ctrl.signal });
    } finally { clearTimeout(t); }
  }

  _setSession(data) {
    if (!data || !data.access_token) return false;
    this.session = {
      access_token: data.access_token,
      refresh_token: data.refresh_token,
      expires_at: Date.now() + (data.expires_in || 3600) * 1000,
      user: data.user ? { id: data.user.id, email: data.user.email } : (this.session && this.session.user),
    };
    if (this.onSession) this.onSession(this.session);
    return true;
  }

  async _auth(path, body) {
    const res = await this._fetch('/auth/v1/' + path, {
      method: 'POST',
      headers: { apikey: this.key, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    let data = {};
    try { data = await res.json(); } catch (_) {}
    if (!res.ok) {
      const msg = data.msg || data.error_description || data.message || data.error || ('Error ' + res.status);
      const err = new Error(String(msg));
      err.status = res.status;
      throw err;
    }
    return data;
  }

  async signIn(email, password) {
    const data = await this._auth('token?grant_type=password', { email, password });
    this._setSession(data);
    return this.session;
  }

  // Returns true when logged in right away, false when the email must be confirmed first.
  async signUp(email, password) {
    const data = await this._auth('signup', { email, password });
    return this._setSession(data);
  }

  restore(saved) {
    if (saved && saved.refresh_token && saved.user) {
      this.session = { access_token: null, refresh_token: saved.refresh_token, expires_at: 0, user: saved.user };
    }
  }

  signOut() { this.session = null; if (this.onSession) this.onSession(null); }

  async token() {
    if (!this.session) throw new Error('Not logged in');
    if (this.session.access_token && Date.now() < this.session.expires_at - 60000) return this.session.access_token;
    if (!this._refreshing) {
      this._refreshing = (async () => {
        try {
          const data = await this._auth('token?grant_type=refresh_token', { refresh_token: this.session.refresh_token });
          this._setSession(data);
        } catch (e) {
          // 400/401 means the login is no longer valid. Network errors keep the session.
          if (e.status === 400 || e.status === 401) { this.signOut(); e.loggedOut = true; }
          throw e;
        } finally { this._refreshing = null; }
      })();
    }
    await this._refreshing;
    return this.session.access_token;
  }

  async rest(method, path, body, prefer) {
    const token = await this.token();
    const headers = { apikey: this.key, Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
    if (prefer) headers.Prefer = prefer;
    const res = await this._fetch('/rest/v1/' + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    if (!res.ok) {
      const err = new Error('Request failed (' + res.status + '): ' + text.slice(0, 200));
      err.status = res.status;
      throw err;
    }
    return text ? JSON.parse(text) : null;
  }

  async upload(bucket, path, buffer, contentType) {
    const token = await this.token();
    const res = await this._fetch('/storage/v1/object/' + bucket + '/' + path, {
      method: 'POST',
      headers: { apikey: this.key, Authorization: 'Bearer ' + token, 'Content-Type': contentType },
      body: buffer,
    }, 60000);
    if (res.ok) return true;
    const text = await res.text();
    if (/duplicate|already exists/i.test(text)) return true; // uploaded on an earlier try
    const err = new Error('Upload failed (' + res.status + '): ' + text.slice(0, 200));
    err.status = res.status;
    throw err;
  }
}

module.exports = { Api };
