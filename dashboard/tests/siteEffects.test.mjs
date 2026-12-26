import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const dashboardCss = readFileSync(new URL("../src/styles/dashboardPolish.css", import.meta.url), "utf8");
const loginCss = readFileSync(new URL("../src/styles/login.css", import.meta.url), "utf8");

test("operations shell gains multi-hue accents and ambient motion", () => {
  const effects = dashboardCss.slice(dashboardCss.indexOf("/* ══ Multi-hue accents + ambient motion"));
  assert.ok(effects.length > 1500, "dashboard effects layer should exist");
  for (const rule of [
    /--dash-teal: #83e98d;[\s\S]*?--dash-blue: #8fbcf4;[\s\S]*?--dash-violet: #c2a8ff;[\s\S]*?--dash-amber: #f2c47b;/,
    /\.terminal-app\[data-theme="light"\] \{[^}]*--dash-teal: #0d7a63;[^}]*--dash-blue: #1f5fa8;[^}]*--dash-violet: #6a46a8;/,
    /\.terminal-app\[data-theme\] \.terminal-main-panel::before \{[\s\S]*?radial-gradient\(ellipse at 94% 2%, var\(--dash-ambient-blue\)[\s\S]*?animation: dash-ambient-breathe 14s ease-in-out infinite alternate;/,
    /\.terminal-app\[data-theme\] \.terminal-brand:not\(\.offline\) strong \{[\s\S]*?background: linear-gradient\(100deg, var\(--dash-teal\) 0%, var\(--dash-cyan\) 24%, #eafff1 42%, var\(--dash-blue\) 65%, var\(--dash-teal\) 100%\);/,
    /\.terminal-app\[data-theme\] \.terminal-tabs button\.active::after \{[\s\S]*?linear-gradient\(90deg, transparent, var\(--dash-teal\), var\(--dash-cyan\), var\(--dash-blue\), transparent\)/,
    /\.terminal-app\[data-theme\] \.terminal-theme-option\.is-active \{[\s\S]*?background: linear-gradient\(135deg, color-mix\(in srgb, var\(--dash-teal\) 24%, transparent\), color-mix\(in srgb, var\(--dash-blue\) 14%, transparent\)\);/,
    /\.terminal-app\[data-theme\] \.cc-card \{ --dash-card-accent: var\(--cc-swarm\); \}/,
    /\.terminal-app\[data-theme\] \.cc-card\.lead,[\s\S]*?\.cc-card\.dispatch \{ --dash-card-accent: var\(--cc-dispatch\); \}/,
    /\.terminal-app\[data-theme\] \.cc-card:hover \{[\s\S]*?box-shadow: 0 14px 30px color-mix\(in srgb, var\(--dash-card-accent\) 17%, transparent\);[\s\S]*?transform: translateY\(-3px\);/,
    /\.terminal-app\[data-theme\] \.terminal-palette \{[\s\S]*?var\(--dash-violet\) 9%/,
    /\.terminal-app\[data-theme\] \.terminal-more-item\.is-active \{[\s\S]*?linear-gradient\(110deg, color-mix\(in srgb, var\(--dash-teal\) 11%, transparent\)/,
    /@keyframes dash-ambient-breathe \{[\s\S]*?opacity: \.55;[\s\S]*?opacity: 1;/,
  ]) {
    assert.match(effects, rule);
  }
  assert.match(effects, /@media \(prefers-reduced-motion: reduce\) \{[\s\S]*?\.terminal-app\[data-theme\] \.terminal-main-panel::before \{ animation: none; \}[\s\S]*?\.terminal-app\[data-theme\] \.cc-card:hover \{ transform: none; \}/);
});

test("login screen gains animated aurora, gradient headline and button sheen with reduced-motion fallbacks", () => {
  const effects = loginCss.slice(loginCss.indexOf("/* ══ Color & motion layer: drifting aurora glows"));
  assert.ok(effects.length > 1000, "login effects layer should exist");
  for (const rule of [
    /\.uc-login \.uc-login-glow-a \{ animation: uc-login-glow-drift 18s ease-in-out infinite alternate; \}/,
    /\.uc-login \.uc-login-glow-b \{ animation: uc-login-glow-drift 22s ease-in-out -6s infinite alternate-reverse; \}/,
    /\.uc-login \.uc-login-brandcopy h1 em \{[\s\S]*?background-size: 200% 100%;[\s\S]*?animation: uc-login-gradient-pan 10s ease-in-out infinite alternate;/,
    /\.uc-login\[data-theme="dark"\] \.uc-login-brandcopy h1 em \{[\s\S]*?#91e9e0, #8ed8f1 40%, #c3a9f3 72%, #f2c47b 112%/,
    /\.uc-login\[data-theme="light"\] \.uc-login-brandcopy h1 em \{[\s\S]*?#0f7069, #135f7e 40%, #6846a0 72%, #8e5a12 112%/,
    /\.uc-login \.uc-login-submit \{[\s\S]*?background-size: 180% 100%;/,
    /\.uc-login\[data-theme="light"\] \.uc-login-submit:not\(:disabled\) \{[\s\S]*?background-image: linear-gradient\(120deg, #0e8068, #0b6f8a 55%, #2459a6\);/,
    /\.uc-login \.uc-login-submit::after \{[\s\S]*?transform: translateX\(-120%\);[\s\S]*?transition: transform \.6s ease;/,
    /\.uc-login \.uc-login-submit:hover:not\(:disabled\)::after \{ transform: translateX\(120%\); \}/,
    /@keyframes uc-login-glow-drift/,
    /@keyframes uc-login-gradient-pan/,
    /@keyframes uc-login-mark-glow/,
    /@keyframes uc-login-dot-pulse/,
  ]) {
    assert.match(effects, rule);
  }
  const reduced = effects.slice(effects.lastIndexOf("@media (prefers-reduced-motion: reduce)"));
  for (const selector of [".uc-login .uc-login-glow-a", ".uc-login .uc-login-brandcopy h1 em", ".uc-login .uc-login-mark", ".uc-login .uc-login-access i"]) {
    assert.ok(reduced.includes(selector), `reduced-motion block should include ${selector}`);
  }
  assert.match(reduced, /\.uc-login \.uc-login-submit::after \{ display: none; \}/);
});
