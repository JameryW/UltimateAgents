import assert from "node:assert/strict";
import { test } from "node:test";
import {
  AuthTimeoutError,
  FORCED_PASSWORD_ROUTE_HASH,
  authLoginErrorMessage,
  authStatusErrorMessage,
  fetchGatewayCapability,
  fetchAuthStatus,
  gatewayRefreshDelayMs,
  isAuthTimeoutError,
  loginWithCredentials,
  parseAuthStatus,
  parseGatewayCapabilityResponse,
  parseLoginResponse,
  revokeSession,
  sessionExpiryMs,
} from "../src/lib/authLogin.ts";

const SESSION_PAYLOAD = {
  authenticated: true,
  username: "operator",
  access_token: "ucs1.header.signature",
  token_type: "bearer",
  expires_in: 43200,
  expires_at: 1_800_000_000,
  gateway_access_token: "gateway-bearer",
  gateway_expires_in: 900,
  gateway_expires_at: 1_800_000_900,
};

function mockFetch(handler) {
  const calls = [];
  const impl = async (url, init = {}) => {
    calls.push({ url, init });
    return handler(url, init);
  };
  return { impl, calls };
}

function jsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() {
      return body;
    },
  };
}

test("auth status parser requires both boolean flags", () => {
  assert.deepEqual(parseAuthStatus({ auth_required: true, authenticated: false }), {
    authRequired: true,
    authenticated: false,
  });
  assert.deepEqual(parseAuthStatus({ auth_required: false, authenticated: true }), {
    authRequired: false,
    authenticated: true,
  });
  assert.equal(parseAuthStatus(null), null);
  assert.equal(parseAuthStatus({ auth_required: "yes", authenticated: true }), null);
  assert.equal(parseAuthStatus({ auth_required: true }), null);
});

test("login response parser maps the signed session and gateway capability", () => {
  assert.equal(FORCED_PASSWORD_ROUTE_HASH, "#/dashboard/enterprise");
  const outcome = parseLoginResponse(SESSION_PAYLOAD, 200);
  assert.equal(outcome.ok, true);
  assert.equal(outcome.session.accessToken, "ucs1.header.signature");
  assert.equal(outcome.session.gatewayAccessToken, "gateway-bearer");
  assert.equal(outcome.session.gatewayExpiresIn, 900);
  assert.equal(outcome.session.gatewayExpiresAt, 1_800_000_900);
  assert.equal(outcome.session.expiresIn, 43200);
  assert.equal(outcome.session.expiresAt, 1_800_000_000);
  assert.equal(outcome.session.username, "operator");
  assert.equal(outcome.session.mustChangePassword, undefined);

  const openGateway = parseLoginResponse({ ...SESSION_PAYLOAD, gateway_access_token: null }, 200);
  assert.equal(openGateway.ok, true);
  assert.equal(openGateway.session.gatewayAccessToken, "");
  const forcedRotation = parseLoginResponse(
    {
      ...SESSION_PAYLOAD,
      gateway_access_token: null,
      auth_mode: "rbac",
      must_change_password: true,
    },
    200,
  );
  assert.equal(forcedRotation.ok, true);
  assert.equal(forcedRotation.session.mustChangePassword, true);
  assert.equal(forcedRotation.session.temporaryPasswordExpiresAt, undefined);
  const withDeadline = parseLoginResponse(
    {
      ...SESSION_PAYLOAD,
      gateway_access_token: null,
      auth_mode: "rbac",
      must_change_password: true,
      temporary_password_expires_at: 1_800_000_900,
    },
    200,
  );
  assert.equal(withDeadline.ok, true);
  assert.equal(withDeadline.session.mustChangePassword, true);
  assert.equal(withDeadline.session.temporaryPasswordExpiresAt, 1_800_000_900);
  assert.equal(
    parseLoginResponse(
      { ...SESSION_PAYLOAD, temporary_password_expires_at: "later" },
      200,
    ).session.temporaryPasswordExpiresAt,
    undefined,
  );
  assert.equal(
    parseLoginResponse(
      { ...SESSION_PAYLOAD, must_change_password: "yes" },
      200,
    ).session.mustChangePassword,
    undefined,
    "only a literal boolean true requests forced rotation",
  );

  for (const broken of [
    { ...SESSION_PAYLOAD, access_token: "" },
    { ...SESSION_PAYLOAD, username: 5 },
    { ...SESSION_PAYLOAD, expires_in: 0 },
    { ...SESSION_PAYLOAD, gateway_access_token: 12 },
    { error: "nope" },
    null,
  ]) {
    const parsed = parseLoginResponse(broken, 200);
    assert.equal(parsed.ok, false);
    assert.equal(parsed.code, "malformed_response");
  }
});

test("gateway capability parser and refresh deadline are strict and bounded", async () => {
  const parsed = parseGatewayCapabilityResponse({
    gateway_access_token: "ugw1.payload.signature",
    expires_in: 900,
    expires_at: 1_800_000_900,
  });
  assert.equal(parsed?.token, "ugw1.payload.signature");
  assert.equal(parsed?.expiresAtMs, 1_800_000_900_000);
  assert.equal(parseGatewayCapabilityResponse({ gateway_access_token: "", expires_in: 900 }), null);
  assert.equal(parseGatewayCapabilityResponse({ gateway_access_token: "ugw1.x.y", expires_in: 0 }), null);
  assert.equal(parseGatewayCapabilityResponse(null), null);

  const now = 1_000_000_000_000;
  assert.equal(gatewayRefreshDelayMs(now + 300_000, now), 240_000);
  assert.equal(gatewayRefreshDelayMs(now + 30_000, now), 1_000);
  assert.equal(gatewayRefreshDelayMs(now - 1, now), null);
  assert.equal(gatewayRefreshDelayMs(null, now), null);

  const calls = [];
  const refreshed = await fetchGatewayCapability(
    async (url, init) => {
      calls.push({ url, init });
      return jsonResponse({
        gateway_access_token: "ugw1.fresh.signature",
        expires_in: 900,
        expires_at: 1_800_000_900,
      });
    },
    "ucs1.session.signature",
  );
  assert.equal(refreshed?.token, "ugw1.fresh.signature");
  assert.equal(calls[0].url, "/dashboard/api/auth/gateway-token");
  assert.equal(calls[0].init.method, "POST");
  assert.equal(calls[0].init.headers.Authorization, "Bearer ucs1.session.signature");
  assert.equal(calls[0].init.body, undefined);
  assert.equal(await fetchGatewayCapability(async () => jsonResponse({}, 401), "session"), null);
  assert.equal(await fetchGatewayCapability(async () => jsonResponse({}), ""), null);
});

test("explicit logout asks the API to revoke only the signed session and gateway capability", async () => {
  const calls = [];
  await revokeSession(
    async (url, init) => {
      calls.push({ url, init });
      return jsonResponse({ revoked: 2 });
    },
    "ucs1.session.signature",
    "ugw1.capability.signature",
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "/dashboard/api/auth/logout");
  assert.equal(calls[0].init.method, "POST");
  assert.equal(calls[0].init.headers.Authorization, "Bearer ucs1.session.signature");
  assert.equal(calls[0].init.cache, "no-store");
  assert.equal(calls[0].init.keepalive, true);
  assert.deepEqual(JSON.parse(calls[0].init.body), {
    gateway_access_token: "ugw1.capability.signature",
  });

  await revokeSession(
    async (url, init) => {
      calls.push({ url, init });
      return jsonResponse({});
    },
    "ucs1.session.signature",
    "legacy-static",
  );
  assert.deepEqual(JSON.parse(calls[1].init.body), {});
  await revokeSession(async () => { throw new TypeError("offline"); }, "ucs1.session", null);
  await revokeSession(async () => jsonResponse({}), "", "ugw1.unused.signature");
  assert.equal(calls.length, 2, "offline logout is best-effort and empty sessions skip the API");
});

test("login failures map to stable, non-enumerating operator messages", () => {
  const wrong = parseLoginResponse(
    { error: { code: "invalid_credentials", message: "Invalid username or password" } },
    401,
  );
  assert.equal(wrong.ok, false);
  assert.equal(wrong.code, "invalid_credentials");
  assert.match(wrong.message, /用户名或密码错误/);
  assert.doesNotMatch(wrong.message, /password$|username$/i);

  const notConfigured = parseLoginResponse(
    { error: { code: "auth_not_configured", message: "Dashboard login is not configured" } },
    503,
  );
  assert.equal(notConfigured.code, "auth_not_configured");
  assert.match(notConfigured.message, /尚未配置/);

  assert.equal(parseLoginResponse({ error: "busy" }, 503).code, "login_unavailable");
  assert.equal(parseLoginResponse({ error: { code: "slow_down" } }, 429).code, "too_many_attempts");
  assert.equal(parseLoginResponse({ error: { code: "invalid_request" } }, 400).code, "invalid_request");
  assert.equal(parseLoginResponse(undefined, 502).code, "login_unavailable");
});

test("loginWithCredentials posts trimmed username and untouched password", async () => {
  const { impl, calls } = mockFetch(async () => jsonResponse(SESSION_PAYLOAD));
  const outcome = await loginWithCredentials(impl, "  operator  ", " pass word ");
  assert.equal(outcome.ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "/dashboard/api/auth/login");
  assert.equal(calls[0].init.method, "POST");
  assert.equal(calls[0].init.headers["Content-Type"], "application/json");
  assert.equal(calls[0].init.headers.Accept, "application/json");
  assert.equal(calls[0].init.cache, "no-store");
  assert.deepEqual(JSON.parse(calls[0].init.body), {
    username: "operator",
    password: " pass word ",
  });
});

test("loginWithCredentials never calls fetch for empty fields", async () => {
  const { impl, calls } = mockFetch(async () => jsonResponse(SESSION_PAYLOAD));
  for (const [username, password] of [["", "pw"], ["   ", "pw"], ["admin", ""]]) {
    const outcome = await loginWithCredentials(impl, username, password);
    assert.equal(outcome.ok, false);
    assert.equal(outcome.code, "missing_fields");
  }
  assert.equal(calls.length, 0);
});

test("loginWithCredentials classifies rejected and unreachable requests", async () => {
  const rejected = await loginWithCredentials(
    mockFetch(async () => jsonResponse({ error: { code: "invalid_credentials" } }, 401)).impl,
    "operator",
    "wrong",
  );
  assert.equal(rejected.ok, false);
  assert.equal(rejected.code, "invalid_credentials");

  const offline = await loginWithCredentials(
    mockFetch(async () => {
      throw new TypeError("connection refused");
    }).impl,
    "operator",
    "pw",
  );
  assert.equal(offline.ok, false);
  assert.equal(offline.code, "network_error");
  assert.equal(offline.network, true);
  assert.match(offline.message, /无法连接/);

  const htmlError = await loginWithCredentials(
    mockFetch(async () => ({
      ok: false,
      status: 502,
      async json() {
        throw new SyntaxError("Unexpected token <");
      },
    })).impl,
    "operator",
    "pw",
  );
  assert.equal(htmlError.ok, false);
  assert.equal(htmlError.code, "login_unavailable");
});

test("fetchAuthStatus attaches the stored bearer only when present", async () => {
  const { impl, calls } = mockFetch(async () =>
    jsonResponse({ auth_required: true, authenticated: true }),
  );
  const withToken = await fetchAuthStatus(impl, "stored-session");
  assert.deepEqual(withToken, { authRequired: true, authenticated: true });
  assert.equal(calls[0].url, "/dashboard/api/auth/status");
  assert.equal(calls[0].init.headers.Authorization, "Bearer stored-session");
  assert.equal(calls[0].init.cache, "no-store");

  await fetchAuthStatus(impl, null);
  assert.equal("Authorization" in calls[1].init.headers, false);

  await assert.rejects(
    fetchAuthStatus(mockFetch(async () => jsonResponse({ detail: "bad" }, 500)).impl),
    /auth status HTTP 500/,
  );
  await assert.rejects(
    fetchAuthStatus(mockFetch(async () => jsonResponse({ auth_required: true })).impl),
    /invalid auth status/,
  );
});

test("split credential storage keeps REST and gateway capabilities apart", async () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const map = new Map();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    writable: true,
    value: {
      getItem(key) {
        return map.has(key) ? map.get(key) : null;
      },
      setItem(key, value) {
        map.set(key, String(value));
      },
      removeItem(key) {
        map.delete(key);
      },
      clear() {
        map.clear();
      },
    },
  });
  try {
    const storage = await import("../src/lib/authStorage.ts");
    storage.clearStoredSession();
    assert.equal(storage.getStoredToken(), null);
    assert.equal(storage.getGatewayToken(), null);

    storage.storeSession("ucs1.session.sig", "gateway-bearer");
    assert.equal(storage.getStoredToken(), "ucs1.session.sig");
    assert.equal(storage.getGatewayToken(), "gateway-bearer");
    assert.equal(map.get("uc_dashboard_token"), "ucs1.session.sig");
    assert.equal(map.get("uc_gateway_token"), "gateway-bearer");

    storage.clearStoredSession();
    assert.equal(storage.getStoredToken(), null);
    assert.equal(storage.getGatewayToken(), null);

    // Legacy browser sessions have only the single token key.
    map.set("uc_dashboard_token", "legacy-static-secret");
    assert.equal(storage.getGatewayToken(), "legacy-static-secret");
    assert.equal(storage.resolveGatewayToken("s", null), "s");
    // A present-but-empty gateway key marks an open gateway and must not
    // fall back to sending the REST session token to gRPC-Web.
    assert.equal(storage.resolveGatewayToken("s", ""), "");
    assert.equal(storage.resolveGatewayToken("s", "g"), "g");

    storage.storeSession("session-only", null);
    assert.equal(storage.getGatewayToken(), "");
    assert.equal(storage.getStoredToken(), "session-only");
  } finally {
    if (previous) Object.defineProperty(globalThis, "localStorage", previous);
    else delete globalThis.localStorage;
  }
});

test("status and login requests settle at the deadline even when fetch ignores AbortSignal", async () => {
  const signals = [];
  const hangingFetch = (_url, init = {}) => {
    signals.push(init.signal);
    return new Promise(() => {});
  };

  await assert.rejects(
    fetchAuthStatus(hangingFetch, "stored-session", undefined, 20),
    (error) => error instanceof AuthTimeoutError
      && error.name === "AuthTimeoutError"
      && error.code === "timeout"
      && error.operation === "status",
  );

  const started = Date.now();
  const login = await loginWithCredentials(hangingFetch, "operator", "pw", undefined, 25);
  assert.deepEqual(login, {
    ok: false,
    code: "timeout",
    network: true,
    message: "登录服务响应超时，请稍后重试",
  });
  assert.ok(Date.now() - started < 1000, "login must not wait on the hung fetch");
  assert.equal(signals.length, 2);
  assert.equal(signals.every((signal) => signal.aborted === true), true);
});

test("stalled response bodies also time out and error copy stays operator-safe", async () => {
  const stalledBodyFetch = async () => ({
    ok: true,
    status: 200,
    async json() {
      return new Promise(() => {});
    },
  });
  await assert.rejects(
    fetchAuthStatus(stalledBodyFetch, null, undefined, 20),
    (error) => isAuthTimeoutError(error) && error.operation === "status",
  );

  const statusTimeout = new AuthTimeoutError("status", 20);
  const loginTimeout = new AuthTimeoutError("login", 20);
  assert.equal(isAuthTimeoutError(statusTimeout), true);
  assert.equal(isAuthTimeoutError(new Error("other")), false);
  assert.match(authStatusErrorMessage(statusTimeout), /超时.*重试/);
  assert.match(authLoginErrorMessage(loginTimeout), /超时/);
  assert.match(authStatusErrorMessage(new Error("auth status HTTP 500")), /无法确认登录状态/);
  assert.doesNotMatch(authStatusErrorMessage(new Error("secret stack detail")), /secret|HTTP 500/);
});

test("session expiry normalizes backend seconds, millisecond deadlines and expires_in fallback", () => {
  assert.equal(sessionExpiryMs({ expiresAt: 1_800_000_000, expiresIn: 43_200 }), 1_800_000_000_000);
  assert.equal(sessionExpiryMs({ expiresAt: 1_800_000_000_000, expiresIn: 1 }), 1_800_000_000_000);
  assert.equal(sessionExpiryMs({ expiresAt: null, expiresIn: 60 }, 5_000), 65_000);
  assert.equal(sessionExpiryMs({ expiresAt: null, expiresIn: 0 }, 5_000), null);
  assert.equal(sessionExpiryMs({ expiresAt: Number.NaN, expiresIn: Number.POSITIVE_INFINITY }, 5_000), null);
});
