const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { test } = require("node:test");
const { createContext, Script } = require("node:vm");

const app = new Script(readFileSync(join(__dirname, "../js/app.js"), "utf8"));
const loginPage = readFileSync(join(__dirname, "../index.html"), "utf8");
const loginScript = new Script(loginPage.match(/<script>([\s\S]*?)<\/script>/)[1]);
const token = "fixture-session-token";
const storedUser = JSON.stringify({ token, role: "Analyst", username: "Fixture user" });

function storage(entries = []) {
  const values = new Map(entries);
  return {
    getItem(key) { return values.get(key) ?? null; },
    setItem(key, value) { values.set(key, value); },
    removeItem(key) { values.delete(key); },
  };
}

function browser(fetch, { deferSocket = false, apiBase = "http://localhost:3000/api/" } = {}) {
  const localStorage = storage([["cy_user", storedUser], ["cy_theme", "dark"]]);
  const sessionStorage = storage();
  const destinations = [];
  const requests = [];
  const timers = [];
  const controller = new AbortController();
  let socketStarts = 0;
  let disconnects = 0;
  let script;
  const context = createContext({
    localStorage,
    sessionStorage,
    document: {
      addEventListener() {},
      body: { classList: { add() {} } },
      createElement: () => ({}),
      head: { appendChild(element) {
        script = element;
        if (!deferSocket) script.onload();
      } },
      getElementById: () => null,
    },
    window: {
      socVendor: { apiBase, socketOrigin: "http://localhost:3000" },
      location: { replace: path => destinations.push(path) },
    },
    io() {
      socketStarts++;
      return { on() {}, disconnect() { disconnects++; } };
    },
    setTimeout(callback) { timers.push(callback); },
    AbortSignal: {
      timeout(milliseconds) {
        assert.equal(milliseconds, 5000);
        return controller.signal;
      },
    },
    fetch(url, options) {
      requests.push({ url, options });
      return fetch(url, options);
    },
  });
  app.runInContext(context);
  return {
    localStorage, sessionStorage, destinations, requests, timers, controller,
    logout: () => context.logout(),
    authFetch: url => context.authFetch(url),
    disconnects: () => disconnects,
    socketStarts: () => socketStarts,
    loadSocket: () => script.onload(),
  };
}

function loginNotice(sessionStorage) {
  const status = { hidden: true, dataset: {}, textContent: "" };
  loginScript.runInNewContext({
    sessionStorage,
    document: { getElementById: () => status, addEventListener() {} },
  });
  return status;
}

function signInFixture(fetch, apiBase = "http://localhost:3000/api/") {
  const localStorage = storage();
  const location = {};
  const form = { setAttribute() {}, removeAttribute() {} };
  const attributes = new Map();
  let togglePassword;
  let initialize;
  const fields = {
    username: { value: " fixture " },
    password: { type: "password", value: " password with spaces " },
    err: {},
    signinSubmit: { disabled: false },
    signinTheme: { addEventListener() {} },
    loginForm: { addEventListener() {} },
    signinPasswordToggle: {
      firstElementChild: { textContent: "Show" },
      setAttribute: (name, value) => attributes.set(name, value),
      addEventListener: (_type, callback) => { togglePassword = callback; },
    },
  };
  const context = createContext({
    fetch, localStorage, sessionStorage: storage(),
    document: {
      body: { classList: { toggle() {}, contains: () => false } },
      getElementById: id => fields[id],
      addEventListener: (_type, callback) => { initialize = callback; },
    },
    window: { location, socVendor: { apiBase, renderIcons() {} } },
  });
  loginScript.runInContext(context);
  initialize();
  return {
    localStorage, location, fields, attributes, togglePassword,
    submit: () => context.login({ currentTarget: form, preventDefault() {} }),
  };
}

test("password visibility toggles the input and accessible state without submitting or changing the password", () => {
  const { fields, attributes, togglePassword } = signInFixture(() => assert.fail("Unexpected sign-in"));
  assert.equal(fields.password.type, "password");
  togglePassword();
  assert.equal(fields.password.type, "text");
  assert.equal(attributes.get("aria-pressed"), "true");
  assert.equal(fields.signinPasswordToggle.firstElementChild.textContent, "Hide");
  togglePassword();
  assert.equal(fields.password.type, "password");
  assert.equal(attributes.get("aria-pressed"), "false");
  assert.equal(fields.signinPasswordToggle.firstElementChild.textContent, "Show");
  assert.equal(fields.password.value, " password with spaces ");
});

test("sign-in waits for a successful server session before redirecting", async () => {
  let respond;
  const pending = new Promise(resolve => { respond = resolve; });
  const requests = [];
  const fixture = signInFixture((url, options) => { requests.push({ url, options }); return pending; });
  const first = fixture.submit();
  await fixture.submit();
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, "http://localhost:3000/api/auth/login");
  assert.equal(requests[0].options.method, "POST");
  assert.deepEqual(JSON.parse(requests[0].options.body), { username: "fixture", password: " password with spaces " });
  assert.equal(fixture.localStorage.getItem("cy_user"), null);
  const session = { success: true, token, username: "fixture", role: "Viewer" };
  respond({ ok: true, json: async () => session });
  await first;
  assert.deepEqual(JSON.parse(fixture.localStorage.getItem("cy_user")), session);
  assert.equal(fixture.location.href, "dashboard.html");
});

test("sign-in displays rejection and leaves the browser signed out", async () => {
  const fixture = signInFixture(async () => ({ ok: false, json: async () => ({ error: "Wrong username or password" }) }));
  await fixture.submit();
  assert.equal(fixture.fields.err.textContent, "Wrong username or password");
  assert.equal(fixture.fields.err.hidden, false);
  assert.equal(fixture.fields.signinSubmit.disabled, false);
  assert.equal(fixture.localStorage.getItem("cy_user"), null);
  assert.equal(fixture.location.href, undefined);
});

test("login and logout use the configured hosted API base", async () => {
  const apiBase = "https://api.ctms.example.org/ctms/api/";
  const login = signInFixture(async url => {
    assert.equal(url, apiBase + "auth/login");
    return { ok: true, json: async () => ({ success: true, token }) };
  }, apiBase);
  await login.submit();
  assert.equal(login.location.href, "dashboard.html");

  const signedIn = browser(async () => ({ status: 204 }), { apiBase });
  await signedIn.logout();
  assert.equal(signedIn.requests[0].url, apiBase + "auth/logout");
});

test("logout clears local data and closes the socket before confirmed revocation", async () => {
  const response = Promise.withResolvers();
  const fixture = browser(() => response.promise);
  const signingOut = fixture.logout();
  assert.equal(fixture.localStorage.getItem("cy_user"), null);
  assert.equal(fixture.localStorage.getItem("cy_theme"), "dark");
  assert.equal(fixture.disconnects(), 1);
  assert.deepEqual(fixture.destinations, []);

  await fixture.logout();
  assert.equal(fixture.requests.length, 1);
  const [{ url, options }] = fixture.requests;
  assert.equal(url, "http://localhost:3000/api/auth/logout");
  assert.equal(options.method, "POST");
  assert.equal(options.headers.Authorization, `Bearer ${token}`);
  assert.equal(options.redirect, "error");

  response.resolve({ status: 204 });
  await signingOut;
  assert.deepEqual(fixture.destinations, ["index.html"]);
  const notice = loginNotice(fixture.sessionStorage);
  assert.equal(notice.hidden, false);
  assert.equal(notice.dataset.result, "revoked");
  assert.match(notice.textContent, /server confirmed/);
  assert.equal(loginNotice(fixture.sessionStorage).hidden, true);
});

test("server errors and unexpected success responses are reported as local-only sign-out", async () => {
  for (const status of [200, 401, 429, 503]) {
    const fixture = browser(async () => ({ status }));
    await fixture.logout();
    assert.equal(fixture.localStorage.getItem("cy_user"), null);
    assert.deepEqual(fixture.destinations, ["index.html"]);
    const notice = loginNotice(fixture.sessionStorage);
    assert.equal(notice.hidden, false);
    assert.equal(notice.dataset.result, "local");
    assert.match(notice.textContent, /this browser only.*could not be confirmed/i);
  }
});

test("network failures and request timeouts still redirect to login", async () => {
  const offline = browser(async () => { throw new TypeError("Fixture network unavailable"); });
  await offline.logout();
  assert.deepEqual(offline.destinations, ["index.html"]);
  assert.equal(offline.localStorage.getItem("cy_user"), null);
  assert.equal(loginNotice(offline.sessionStorage).dataset.result, "local");

  const slow = browser((_url, { signal }) => new Promise((resolve, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  }));
  const signingOut = slow.logout();
  assert.equal(slow.localStorage.getItem("cy_user"), null);
  slow.controller.abort();
  await signingOut;
  assert.deepEqual(slow.destinations, ["index.html"]);
  assert.equal(loginNotice(slow.sessionStorage).dataset.result, "local");
});

test("malformed or missing local authentication skips the server call and the pending socket", async () => {
  for (const value of ["{", '{"token":42}', "null", null]) {
    const fixture = browser(() => assert.fail("Unexpected server logout"), { deferSocket: true });
    if (value === null) fixture.localStorage.removeItem("cy_user");
    else fixture.localStorage.setItem("cy_user", value);

    await fixture.logout();
    fixture.loadSocket();
    assert.equal(fixture.localStorage.getItem("cy_user"), null);
    assert.deepEqual(fixture.requests, []);
    assert.equal(fixture.socketStarts(), 0);
    assert.deepEqual(fixture.destinations, ["index.html"]);
    assert.equal(loginNotice(fixture.sessionStorage).dataset.result, "local");
  }
});

test("an in-flight protected request cannot replace the logout redirect and notice", async () => {
  const protectedResponse = Promise.withResolvers();
  const revocationResponse = Promise.withResolvers();
  const fixture = browser(url => url.endsWith("auth/logout") ? revocationResponse.promise : protectedResponse.promise);
  const protectedRequest = fixture.authFetch("http://localhost:3000/api/incidents");
  const signingOut = fixture.logout();

  protectedResponse.resolve({ status: 401 });
  await assert.rejects(protectedRequest, /Unauthorized/);
  assert.deepEqual(fixture.timers, []);
  assert.deepEqual(fixture.destinations, []);
  revocationResponse.resolve({ status: 204 });
  await signingOut;
  assert.deepEqual(fixture.destinations, ["index.html"]);
  assert.equal(loginNotice(fixture.sessionStorage).dataset.result, "revoked");
});
