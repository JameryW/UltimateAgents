import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "./vite-test-server.mjs";

function installMemoryStorage() {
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
  return {
    map,
    restore() {
      if (previous) Object.defineProperty(globalThis, "localStorage", previous);
      else delete globalThis.localStorage;
    },
  };
}

function sessionToken(payload) {
  const body = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  return `ucs1.${body}.signature-not-checked-client-side`;
}

test("stored session metadata drives expiry cleanup for REST and Gateway bearers", async () => {
  const memory = installMemoryStorage();
  try {
    const storage = await import("../src/lib/authStorage.ts");
    const nowSeconds = Math.floor(Date.now() / 1000);
    const validToken = sessionToken({ v: 1, sub: "operator", iat: nowSeconds, exp: nowSeconds + 600 });
    assert.deepEqual(storage.readStoredSessionMetadata(validToken), {
      expiresAtMs: (nowSeconds + 600) * 1000,
      username: "operator",
    });
    assert.equal(storage.readStoredSessionMetadata("ucs1.not-base64.sig"), null);
    assert.equal(storage.readStoredSessionMetadata("opaque"), null);

    storage.storeSession(validToken, "gateway-bearer");
    assert.equal(storage.getStoredToken(), validToken);
    assert.equal(storage.getGatewayToken(), "gateway-bearer");
    assert.equal(storage.getStoredSessionExpiry(), (nowSeconds + 600) * 1000);
    assert.equal(memory.map.get(storage.SESSION_EXPIRES_AT_STORAGE_KEY), String((nowSeconds + 600) * 1000));

    storage.clearStoredSession();
    assert.equal(storage.getStoredToken(), null);
    assert.equal(storage.getGatewayToken(), null);
    assert.equal(memory.map.has(storage.SESSION_EXPIRES_AT_STORAGE_KEY), false);

    const expiredToken = sessionToken({ v: 1, sub: "operator", iat: nowSeconds - 601, exp: nowSeconds - 1 });
    storage.storeSession(expiredToken, "stale-gateway-bearer", (nowSeconds - 1) * 1000);
    assert.equal(storage.getStoredToken(), null);
    assert.equal(storage.getGatewayToken(), null, "expired session must not leak the static Gateway bearer");
    assert.equal(memory.map.size, 0, "expiry cleanup removes dashboard, gateway and deadline keys");
  } finally {
    memory.restore();
  }
});

test("explicit deadline also expires legacy opaque sessions and keeps open-gateway semantics", async () => {
  const memory = installMemoryStorage();
  try {
    const storage = await import("../src/lib/authStorage.ts");
    const future = Date.now() + 60_000;
    storage.storeSession("opaque-session", "", future);
    assert.equal(storage.getStoredToken(), "opaque-session");
    assert.equal(storage.getGatewayToken(), "", "present-but-empty Gateway key still means an open Gateway");
    assert.equal(storage.getStoredSessionExpiry(), future);

    memory.map.set(storage.SESSION_EXPIRES_AT_STORAGE_KEY, String(Date.now() - 1));
    assert.equal(storage.getStoredToken(), null);
    assert.equal(storage.getGatewayToken(), null);
    assert.equal(memory.map.size, 0);
  } finally {
    memory.restore();
  }
});

test("Gateway capability deadline is enforced and refresh replaces only the gateway token", async () => {
  const memory = installMemoryStorage();
  try {
    const storage = await import("../src/lib/authStorage.ts");
    const nowSeconds = Math.floor(Date.now() / 1000);
    const session = sessionToken({ v: 1, sub: "operator", iat: nowSeconds, exp: nowSeconds + 3600 });
    const gatewayDeadline = Date.now() + 30_000;
    storage.storeSession(session, "ugw1.old.signature", (nowSeconds + 3600) * 1000, gatewayDeadline);
    assert.equal(storage.getGatewayToken(), "ugw1.old.signature");
    assert.equal(storage.getStoredGatewayExpiry(), gatewayDeadline);
    assert.equal(memory.map.get(storage.GATEWAY_EXPIRES_AT_STORAGE_KEY), String(gatewayDeadline));

    memory.map.set(storage.GATEWAY_EXPIRES_AT_STORAGE_KEY, String(Date.now() - 1));
    assert.equal(storage.getGatewayToken(), null, "expired gateway capability is not usable");
    assert.equal(storage.getStoredToken(), session, "the REST session remains valid");

    const refreshedDeadline = Date.now() + 900_000;
    storage.storeGatewayCapability("ugw1.fresh.signature", refreshedDeadline);
    assert.equal(storage.getGatewayToken(), "ugw1.fresh.signature");
    assert.equal(storage.getStoredGatewayExpiry(), refreshedDeadline);
    assert.equal(storage.getStoredToken(), session);

    storage.clearStoredSession();
    assert.equal(memory.map.size, 0, "logout clears the gateway deadline too");
  } finally {
    memory.restore();
  }
});

test("useAuth initial SSR state is fail-closed and exposes status/expiry metadata", async () => {
  const vite = await createServer({ server: { middlewareMode: true, hmr: false }, appType: "custom" });
  try {
    const { useAuth } = await vite.ssrLoadModule("/src/hooks/useAuth.ts");
    function Probe() {
      const auth = useAuth();
      return React.createElement("output", null, JSON.stringify({
        isAuthenticated: auth.isAuthenticated,
        isChecking: auth.isChecking,
        connectionError: auth.connectionError,
        statusError: auth.statusError,
        loginError: auth.loginError,
        expiresAt: auth.expiresAt,
        expiresIn: auth.expiresIn,
        hasRetryStatus: typeof auth.retryStatus === "function",
      }));
    }
    const markup = renderToStaticMarkup(React.createElement(Probe));
    const text = markup
      .replace(/^<output>|<\/output>$/g, "")
      .replace(/&quot;/g, '"')
      .replace(/&amp;/g, "&")
      .replace(/&#x27;/g, "'")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">");
    const data = JSON.parse(text);
    assert.deepEqual(data, {
      isAuthenticated: false,
      isChecking: true,
      connectionError: false,
      statusError: null,
      loginError: null,
      expiresAt: null,
      expiresIn: null,
      hasRetryStatus: true,
    });

    const source = readFileSync(new URL("../src/hooks/useAuth.ts", import.meta.url), "utf8");
    assert.match(source, /connectionError:\s*false/);
    assert.doesNotMatch(source, /setConnectionError\(true\)/);
    assert.match(source, /statusError/);
    assert.match(source, /retryStatus/);
    assert.match(source, /AUTH_STATUS_TIMEOUT_MS/);
    assert.match(source, /AUTH_LOGIN_TIMEOUT_MS/);
    assert.match(source, /sessionExpiryMs\(outcome\.session\)/);
    assert.match(source, /storeSession\([\s\S]*?gatewayExpiryMs/);
    assert.match(source, /fetchGatewayCapability/);
    assert.match(source, /gatewayRefreshDelayMs/);
    assert.match(source, /storeGatewayCapability/);
    assert.match(source, /revokeSession/);
    assert.match(source, /AUTH_SESSION_UPDATED_EVENT/);
    assert.match(source, /setExpiresAt\(getStoredSessionExpiry\(stored\)\)/);
    assert.match(source, /window\.setTimeout\([\s\S]*?endSession\(AUTH_SESSION_EXPIRED_MESSAGE\)/);
    assert.match(source, /clearStoredSession\(\)/);
  } finally {
    await vite.close();
  }
});

test("LoginScreen shows status errors with a retry control and keeps the form usable", async () => {
  const vite = await createServer({ server: { middlewareMode: true, hmr: false }, appType: "custom" });
  try {
    const { LoginScreen } = await vite.ssrLoadModule("/src/components/auth/LoginScreen.tsx");
    const html = renderToStaticMarkup(React.createElement(LoginScreen, {
      onLogin: async () => true,
      loginError: "用户名或密码错误，请检查后重试",
      statusError: "检查登录状态超时，请重试",
      onRetryStatus: () => {},
    }));
    assert.match(html, /class="uc-login-error" id="[^"]+" role="alert" aria-live="assertive"/);
    assert.match(html, /<p>检查登录状态超时，请重试<\/p>/);
    assert.doesNotMatch(html, /用户名或密码错误/, "the current status failure takes precedence");
    assert.match(html, /<button type="button" class="uc-login-error-retry"[^>]*>重试<\/button>/);
    assert.match(html, /type="submit" class="uc-login-submit"/);

    const withoutRetry = renderToStaticMarkup(React.createElement(LoginScreen, {
      onLogin: async () => true,
      loginError: "无法连接 Dashboard 登录服务，请确认后端已启动",
    }));
    assert.match(withoutRetry, /无法连接 Dashboard 登录服务/);
    assert.doesNotMatch(withoutRetry, /uc-login-error-retry/);
  } finally {
    await vite.close();
  }
});

test("CommandPalette exposes combobox/listbox option semantics and source guards", async () => {
  const vite = await createServer({ server: { middlewareMode: true, hmr: false }, appType: "custom" });
  try {
    const { CommandPalette, isComposingKeyboardEvent } = await vite.ssrLoadModule(
      "/src/components/terminal/CommandPalette.tsx",
    );
    const commands = [
      { id: "first", label: "视图 · 概览", hint: "1 · cluster", run: () => {} },
      { id: "second", label: "运行 · status", hint: "集群摘要", run: () => {} },
    ];
    const html = renderToStaticMarkup(React.createElement(CommandPalette, {
      open: true,
      commands,
      onClose: () => {},
    }));
    assert.match(html, /role="dialog" aria-modal="true" aria-label="Command palette"/);
    assert.match(html, /role="combobox" aria-autocomplete="list" aria-expanded="true" aria-controls="([^"]+)" aria-activedescendant="([^"]+)-option-0"/);
    const controls = html.match(/aria-controls="([^"]+)"/)?.[1];
    const active = html.match(/aria-activedescendant="([^"]+)"/)?.[1];
    const optionBase = controls?.replace(/-listbox$/, "");
    assert.ok(controls && active === `${optionBase}-option-0`, "activedescendant must belong to the controlled listbox");
    assert.match(html, new RegExp(`<ul id="${controls}"[^>]*role="listbox"`));
    assert.equal((html.match(/role="option"/g) ?? []).length, 2);
    assert.equal((html.match(/aria-selected="true"/g) ?? []).length, 1);
    assert.equal((html.match(/aria-selected="false"/g) ?? []).length, 1);
    assert.match(html, /tabindex="-1"[^>]*class="terminal-palette-item is-active"/);

    assert.equal(isComposingKeyboardEvent({ isComposing: true, keyCode: 13 }), true);
    assert.equal(isComposingKeyboardEvent({ isComposing: false, keyCode: 229 }), true);
    assert.equal(isComposingKeyboardEvent({ isComposing: false, keyCode: 13 }), false);

    const source = readFileSync(new URL("../src/components/terminal/CommandPalette.tsx", import.meta.url), "utf8");
    assert.match(source, /if \(isComposingKeyboardEvent\(event\)\) return;/);
    assert.match(source, /if \(event\.key === "Tab"\)/);
    assert.match(source, /event\.shiftKey && active === first/);
    assert.match(source, /!event\.shiftKey && active === last/);
    assert.match(source, /if \(opener\?\.isConnected\) opener\.focus\(\);/);
    assert.match(source, /role="combobox"/);
    assert.match(source, /role="listbox"/);
    assert.match(source, /role="option"/);
    assert.match(source, /aria-activedescendant=/);
  } finally {
    await vite.close();
  }
});

test("useGrpcWeb resets the reconnect budget when a stream opens, not only on events", () => {
  const source = readFileSync(new URL("../src/hooks/useGrpcWeb.ts", import.meta.url), "utf8");
  const headerStart = source.indexOf("onHeader: () =>");
  assert.ok(headerStart > 0);
  const headerBlock = source.slice(headerStart, source.indexOf("},", headerStart));
  assert.match(headerBlock, /retryCountRef\.current = 0;/);
  assert.ok(
    headerBlock.indexOf("retryCountRef.current = 0;") < headerBlock.indexOf('setConnectionState("connected")'),
    "the reset runs as part of marking the stream connected",
  );
  const eventLoopStart = source.indexOf("for await (const event of stream)");
  assert.ok(headerStart < eventLoopStart);
});
