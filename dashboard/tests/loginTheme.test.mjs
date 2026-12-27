import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";

test("operator login defaults to dark and exposes an explicit dark/light switch", async () => {
  const vite = await createServer({ server: { middlewareMode: true }, appType: "custom" });
  try {
    const { LoginScreen } = await vite.ssrLoadModule("/src/components/auth/LoginScreen.tsx");
    const dark = renderToStaticMarkup(React.createElement(LoginScreen, { onLogin: async () => true }));
    assert.match(dark, /class="uc-login" data-theme="dark"/);
    assert.match(dark, /class="uc-login-theme-switch" role="group" aria-label="界面主题"/);
    assert.match(dark, /<button type="button" class="is-active" aria-pressed="true" aria-label="暗色主题" title="暗色主题"><span aria-hidden="true">☾<\/span><\/button>/);
    assert.match(dark, /<button type="button" class="" aria-pressed="false" aria-label="亮色主题" title="亮色主题"><span aria-hidden="true">☀<\/span><\/button>/);
    assert.doesNotMatch(dark, /<\/span>(?:暗色|亮色)<\/button>/, "theme buttons should be icon-only");

    let chosen = null;
    const light = renderToStaticMarkup(React.createElement(LoginScreen, {
      onLogin: async () => true,
      theme: "light",
      onSetTheme: (next) => { chosen = next; },
    }));
    assert.match(light, /class="uc-login" data-theme="light"/);
    assert.match(light, /aria-pressed="true"[^>]*title="亮色主题"/);
    assert.match(light, /aria-pressed="false"[^>]*title="暗色主题"/);
    assert.equal(chosen, null, "rendering does not change the preference");
  } finally {
    await vite.close();
  }
});

test("App passes the shared theme into login and the stylesheet defines a complete light palette", () => {
  const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
  const css = readFileSync(new URL("../src/styles/login.css", import.meta.url), "utf8");
  assert.match(app, /<LoginScreen onLogin=\{auth\.login\} loginError=\{auth\.loginError\} theme=\{theme\} onSetTheme=\{setTheme\} \/>/);
  const themeCss = css.slice(css.indexOf("/* ══ Shared dark / light theme switch + light sign-in palette"));
  assert.ok(themeCss.length > 2000, "login theme layer should exist");
  for (const rule of [
    /\.uc-login-theme-switch \{/,
    /\.uc-login-theme-switch button\.is-active \{/,
    /\.uc-login\[data-theme="light"\] \{[^}]*--uc-login-bg: #eef3f3;[^}]*--uc-login-text: #172a30;/,
    /\.uc-login\[data-theme="light"\] \.uc-login-brand \{[^}]*linear-gradient\(155deg, #f8fcfc, #edf5f5 64%\);/,
    /\.uc-login\[data-theme="light"\] \.uc-login-field input \{[^}]*background: #fff;[^}]*color: #142c32;/,
    /\.uc-login\[data-theme="light"\] \.uc-login-submit \{[^}]*background: linear-gradient\(180deg, #218b5c, #157048\);/,
    /\.uc-login\[data-theme="light"\] \.uc-login-error \{/,
    /\.uc-login \.uc-login-brandline > \.uc-login-theme-switch \{[^}]*display: inline-flex;[^}]*flex-direction: row;/,
    /@media \(max-width: 480px\) \{[\s\S]*?\.uc-login-theme-switch \{ height: 30px;/,
  ]) {
    assert.match(themeCss, rule);
  }
});
