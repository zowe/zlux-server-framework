/*
  This program and the accompanying materials are
  made available under the terms of the Eclipse Public License v2.0 which accompanies
  this distribution, and is available at https://www.eclipse.org/legal/epl-v20.html

  SPDX-License-Identifier: EPL-2.0

  Copyright Contributors to the Zowe Project.
*/

const assert = require('assert');
const crypto = require('crypto');
const http = require('http');
const express = require('express');
const cookieParser = require('cookie-parser');
const expressSession = require('express-session');

const SESSION_COOKIE = 'test.sid';
const TOKEN_COOKIE = 'testToken';

// Drives login and refresh through express-session with the app server's own
// session store, which keeps session objects in memory.
describe('webauth login session ID', function () {
  let webauth;
  let sessionStore;
  let savedClusterManager;

  before(function () {
    // the store is only local when there is no cluster manager (see test/lib/webauth.js)
    savedClusterManager = process.clusterManager;
    delete process.clusterManager;
    try {
      webauth = require('../../lib/webauth');
      sessionStore = require('../../lib/sessionStore').sessionStore;
    } catch (e) {
      console.warn('Could not load webauth module:', e.message);
      this.skip();
    }
  });

  after(function () {
    if (savedClusterManager !== undefined) {
      process.clusterManager = savedClusterManager;
    }
  });

  // Authenticates with password 'right' in the body, or the TOKEN_COOKIE value 'valid'.
  // A password login issues a new TOKEN_COOKIE.
  function makeHandler() {
    return {
      pluginID: 'testAuth',
      pluginDef: { authenticationCategory: 'test' },
      getCapabilities: () => ({ canGetStatus: true }),
      getStatus: (state) => ({ authenticated: !!state.authenticated, username: state.username }),
      authenticate(req, state) {
        if (req.body && req.body.password === 'right') {
          state.username = req.body.username;
          state.authenticated = true;
          return Promise.resolve({ success: true, username: state.username,
            cookies: [{ name: TOKEN_COOKIE, value: 'issued-' + req.body.username, options: {} }] });
        }
        if (req.cookies && req.cookies[TOKEN_COOKIE] === 'valid') {
          state.username = 'TOKENUSER';
          state.authenticated = true;
          return Promise.resolve({ success: true, username: state.username });
        }
        return Promise.resolve({ success: false });
      }
    };
  }

  function makeApp(options = {}) {
    const handler = makeHandler();
    const auth = webauth({
      getAllHandlers: () => [handler],
      getAuthHandlerForService: () => null,
      getBestAuthenticationHandler: () => handler,
      sessionTimeoutMs: -1,
      defaultType: 'test',
      isRbacEnabled: () => false
    }, 'test', false, { enabled: false });

    const app = express();
    app.use(cookieParser());
    app.use(expressSession({
      name: SESSION_COOKIE,
      genid: options.genid,
      secret: 'test-secret',
      store: sessionStore,
      resave: true, saveUninitialized: false,
      cookie: { secure: 'auto', sameSite: true }
    }));
    app.use(express.json());
    app.use((req, res, next) => {
      req.zluxData = { webApp: { authServiceHandleMaps: {} }, plugin: {} };
      next();
    });
    app.post('/start', (req, res) => {
      req.session.started = true;
      req.session.authPlugins = { testAuth: {} };
      res.status(204).end();
    });
    app.post('/auth', (req, res) => auth.doLogin(req, res));
    app.get('/auth-refresh', (req, res) => auth.refreshStatus(req, res));
    app.get('/state', (req, res) => {
      const authPlugins = req.session.authPlugins || {};
      res.json({
        started: !!req.session.started,
        authenticated: !!(authPlugins.testAuth && authPlugins.testAuth.authenticated)
      });
    });
    if (options.slow) {
      app.get('/slow', (req, res) => {
        options.slow.entered();
        options.slow.released.then(() => res.json({}));
      });
    }
    return app;
  }

  async function withServer(app, test) {
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      await test(`http://127.0.0.1:${server.address().port}`);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  }

  // Returns the response status and body, and the session cookie value if one was set.
  async function send(baseUrl, method, path, cookies = {}, body) {
    const headers = { 'Connection': 'close' };
    const cookieHeader = Object.keys(cookies).map((name) => `${name}=${cookies[name]}`).join('; ');
    if (cookieHeader) {
      headers['Cookie'] = cookieHeader;
    }
    if (body) {
      headers['Content-Type'] = 'application/json';
    }
    const response = await fetch(baseUrl + path,
      { method, headers, body: body ? JSON.stringify(body) : undefined });
    let sid;
    for (const setCookie of response.headers.getSetCookie()) {
      const [nameValue] = setCookie.split(';');
      const index = nameValue.indexOf('=');
      if (nameValue.substring(0, index) === SESSION_COOKIE) {
        sid = nameValue.substring(index + 1);
      }
    }
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : undefined, sid };
  }

  const LOGIN = { username: 'alice', password: 'right' };

  async function startSession(baseUrl, cookies = {}) {
    const started = await send(baseUrl, 'POST', '/start', cookies);
    assert.ok(started.sid, 'the session should be saved');
    return started.sid;
  }

  it('moves the session to a new ID on login and keeps its data', async function () {
    await withServer(makeApp(), async (baseUrl) => {
      const sid = await startSession(baseUrl);

      const login = await send(baseUrl, 'POST', '/auth', { [SESSION_COOKIE]: sid }, LOGIN);
      assert.strictEqual(login.status, 200);
      assert.ok(login.sid, 'login should set a session cookie');
      assert.notStrictEqual(login.sid, sid);

      const previous = await send(baseUrl, 'GET', '/state', { [SESSION_COOKIE]: sid });
      assert.deepStrictEqual(previous.body, { started: false, authenticated: false });
      const current = await send(baseUrl, 'GET', '/state', { [SESSION_COOKIE]: login.sid });
      assert.deepStrictEqual(current.body, { started: true, authenticated: true });
    });
  });

  it('does not store the login under the previous ID when a request served under it ends later', async function () {
    let entered, release;
    const slow = {
      entered: () => entered(),
      released: new Promise((resolve) => { release = resolve; })
    };
    const slowEntered = new Promise((resolve) => { entered = resolve; });
    await withServer(makeApp({ slow }), async (baseUrl) => {
      const sid = await startSession(baseUrl);
      const slowRequest = send(baseUrl, 'GET', '/slow', { [SESSION_COOKIE]: sid });
      await slowEntered;

      const login = await send(baseUrl, 'POST', '/auth', { [SESSION_COOKIE]: sid }, LOGIN);
      assert.strictEqual(login.status, 200);
      release();
      await slowRequest;

      const previous = await send(baseUrl, 'GET', '/state', { [SESSION_COOKIE]: sid });
      assert.strictEqual(previous.body.authenticated, false);
      const current = await send(baseUrl, 'GET', '/state', { [SESSION_COOKIE]: login.sid });
      assert.strictEqual(current.body.authenticated, true);
    });
  });

  it('moves the session to a new ID when a refresh authenticates it', async function () {
    await withServer(makeApp(), async (baseUrl) => {
      const sid = await startSession(baseUrl);

      const refresh = await send(baseUrl, 'GET', '/auth-refresh',
        { [SESSION_COOKIE]: sid, [TOKEN_COOKIE]: 'valid' });
      assert.strictEqual(refresh.status, 200);
      assert.ok(refresh.sid);
      assert.notStrictEqual(refresh.sid, sid);

      const previous = await send(baseUrl, 'GET', '/state', { [SESSION_COOKIE]: sid });
      assert.strictEqual(previous.body.authenticated, false);
      const current = await send(baseUrl, 'GET', '/state', { [SESSION_COOKIE]: refresh.sid });
      assert.strictEqual(current.body.authenticated, true);
    });
  });

  it('keeps the session ID when refreshing an authenticated session', async function () {
    await withServer(makeApp(), async (baseUrl) => {
      const login = await send(baseUrl, 'POST', '/auth', {}, LOGIN);
      assert.strictEqual(login.status, 200);

      const refresh = await send(baseUrl, 'GET', '/auth-refresh', { [SESSION_COOKIE]: login.sid });
      assert.strictEqual(refresh.status, 200);
      assert.strictEqual(refresh.sid, undefined, 'refresh should not set a new session cookie');
      const current = await send(baseUrl, 'GET', '/state', { [SESSION_COOKIE]: login.sid });
      assert.strictEqual(current.body.authenticated, true);
    });
  });

  it('keeps the session ID when login fails', async function () {
    await withServer(makeApp(), async (baseUrl) => {
      const sid = await startSession(baseUrl);
      const login = await send(baseUrl, 'POST', '/auth', { [SESSION_COOKIE]: sid },
        { username: 'alice', password: 'wrong' });
      assert.strictEqual(login.status, 401);
      assert.strictEqual(login.sid, undefined);
      const current = await send(baseUrl, 'GET', '/state', { [SESSION_COOKIE]: sid });
      assert.deepStrictEqual(current.body, { started: true, authenticated: false });
    });
  });

  it('generates a cookie-derived session ID from the cookies set by the login', async function () {
    // like generateHaSessionId, which derives the ID from a request cookie
    const genid = (req) => (req.cookies && req.cookies[TOKEN_COOKIE])
      || crypto.randomBytes(16).toString('hex');
    const sessionIdOf = (sid) => decodeURIComponent(sid).replace(/^s:/, '').split('.')[0];
    await withServer(makeApp({ genid }), async (baseUrl) => {
      const sid = await startSession(baseUrl, { [TOKEN_COOKIE]: 'before-login' });
      assert.strictEqual(sessionIdOf(sid), 'before-login');

      const login = await send(baseUrl, 'POST', '/auth',
        { [SESSION_COOKIE]: sid, [TOKEN_COOKIE]: 'before-login' }, LOGIN);
      assert.strictEqual(login.status, 200);
      assert.strictEqual(sessionIdOf(login.sid), 'issued-alice');

      const previous = await send(baseUrl, 'GET', '/state', { [SESSION_COOKIE]: sid });
      assert.strictEqual(previous.body.authenticated, false);
    });
  });
});
