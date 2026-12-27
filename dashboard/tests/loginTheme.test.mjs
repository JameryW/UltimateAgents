import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "./vite-test-server.mjs";

test("operator login defaults to dark and exposes an explicit dark/light switch", async () => {
  const vite = await createServer({ server: { middlewareMode: true, hmr: false }, appType: "custom" });
  try {
    const { LoginScreen } = await vite.ssrLoadModule("/src/components/auth/LoginScreen.tsx");
    const dark = renderToStaticMarkup(React.createElement(LoginScreen, { onLogin: async () => true }));
    assert.match(dark, /class="uc-login" data-theme="dark"/);
    assert.doesNotMatch(dark, /uc-login-theme-switch/);
    assert.equal((dark.match(/uc-login-theme-toggle/g) ?? []).length, 1, "login should expose one merged theme toggle");
    assert.match(dark, /<button type="button" class="uc-login-theme-toggle" aria-label="切换到亮色主题" title="切换到亮色主题"><span aria-hidden="true">☾<\/span><\/button>/);
    assert.doesNotMatch(dark, /<\/span>(?:暗色|亮色)<\/button>/, "theme toggle should be icon-only");
    const loginSource = readFileSync(new URL("../src/components/auth/LoginScreen.tsx", import.meta.url), "utf8");
    assert.match(loginSource, /onClick=\{\(\) => onSetTheme\?\.\(theme === "dark" \? "light" : "dark"\)\}/);

    let chosen = null;
    const light = renderToStaticMarkup(React.createElement(LoginScreen, {
      onLogin: async () => true,
      theme: "light",
      onSetTheme: (next) => { chosen = next; },
    }));
    assert.match(light, /class="uc-login" data-theme="light"/);
    assert.match(light, /<button type="button" class="uc-login-theme-toggle" aria-label="切换到暗色主题" title="切换到暗色主题"><span aria-hidden="true">☀<\/span><\/button>/);
    assert.equal(chosen, null, "rendering does not change the preference");
  } finally {
    await vite.close();
  }
});

test("App passes the shared theme into login and the stylesheet defines a complete light palette", () => {
  const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
  const css = readFileSync(new URL("../src/styles/login.css", import.meta.url), "utf8");
  const loginMarkup = app.match(/<LoginScreen[\s\S]*?\/>/)?.[0] ?? "";
  assert.ok(loginMarkup, "App should render LoginScreen");
  for (const prop of [
    "onLogin={auth.login}",
    "loginError={auth.loginError}",
    "theme={theme}",
    "onSetTheme={setTheme}",
  ]) {
    assert.ok(loginMarkup.includes(prop), `App LoginScreen should receive ${prop}`);
  }
  const themeCss = css.slice(css.indexOf("/* ══ Shared dark / light theme toggle + light sign-in palette"));
  assert.ok(themeCss.length > 2000, "login theme layer should exist");
  for (const rule of [
    /\.uc-login-theme-toggle \{/,
    /\.uc-login-theme-toggle:hover \{/,
    /\.uc-login\[data-theme="light"\] \.uc-login-theme-toggle \{[\s\S]*?background: linear-gradient\(135deg, #0e8068, #176b9a\);/,
    /\.uc-login\[data-theme="light"\] \{[^}]*--uc-login-bg: #eef3f3;[^}]*--uc-login-text: #172a30;/,
    /\.uc-login\[data-theme="light"\] \.uc-login-brand \{[^}]*linear-gradient\(155deg, #f8fcfc, #edf5f5 64%\);/,
    /\.uc-login\[data-theme="light"\] \.uc-login-field input \{[^}]*background: #fff;[^}]*color: #142c32;/,
    /\.uc-login\[data-theme="light"\] \.uc-login-submit \{[^}]*background: linear-gradient\(180deg, #218b5c, #157048\);/,
    /\.uc-login\[data-theme="light"\] \.uc-login-error \{/,
    /\.uc-login-theme-toggle \{[\s\S]*?margin-left: auto;/,
    /@media \(max-width: 480px\) \{[\s\S]*?\.uc-login-theme-toggle \{ width: 28px; height: 28px;/,
  ]) {
    assert.match(themeCss, rule);
  }
});
