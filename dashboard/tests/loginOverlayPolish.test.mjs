import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";

const loginCss = readFileSync(new URL("../src/styles/login.css", import.meta.url), "utf8");
const polishCss = readFileSync(new URL("../src/styles/dashboardPolish.css", import.meta.url), "utf8");

test("login screen raises micro typography and gives the form comfortable control sizing", () => {
  const refined = loginCss.slice(loginCss.lastIndexOf("/* ══ Readability & visual refinement"));
  assert.ok(refined.length > 1500, "login refinement layer should exist");
  for (const rule of [
    /\.uc-login-stage \{ width: min\(1080px, 100%\); gap: 15px; \}/,
    /\.uc-login-brandline strong \{ font-size: 14px;/,
    /\.uc-login-brandline small \{ font-size: 10px;/,
    /\.uc-login-kicker \{ gap: 8px; font-size: 11px;/,
    /\.uc-login-brandcopy h1 \{[^}]*font-size: 35px;/,
    /\.uc-login-brandcopy p \{[^}]*font-size: 13px;/,
    /\.uc-login-features strong \{[^}]*font-size: 13px;/,
    /\.uc-login-features small \{[^}]*font-size: 11\.5px;/,
    /\.uc-login-features em \{[^}]*font-size: 10px;/,
    /\.uc-login-brandfoot \{[^}]*font-size: 10\.5px;/,
    /\.uc-login-panel h2 \{[^}]*font-size: 30px;/,
    /\.uc-login-sub \{ margin-bottom: 27px; font-size: 13px;/,
    /\.uc-login-label \{[^}]*font-size: 12\.5px;/,
    /\.uc-login-field input \{[^}]*height: 49px;/,
    /\.uc-login-error \{[^}]*font-size: 12px;/,
    /\.uc-login-submit \{[^}]*height: 49px;[^}]*font-size: 14px;/,
    /\.uc-login-note \{[^}]*font-size: 11\.5px;/,
    /@media \(min-width: 881px\) and \(max-width: 1160px\)/,
    /@media \(max-width: 880px\)/,
    /@media \(max-width: 480px\)/,
  ]) {
    assert.match(refined, rule);
  }
  assert.doesNotMatch(refined, /font-size: [7-8]px;/);
});

test("command palette and help overlays use larger, readable panels with responsive variants", () => {
  const overlays = polishCss.slice(polishCss.indexOf("/* ══ Command palette (Ctrl/⌘ K) & keyboard help"));
  assert.ok(overlays.length > 1200, "overlay polish layer should exist");
  for (const rule of [
    /\.terminal-app \.terminal-palette \{[\s\S]*?width: min\(640px, 100%\);[\s\S]*?border-radius: 16px;/,
    /\.terminal-app \.terminal-palette-input \{[\s\S]*?height: 56px;[\s\S]*?font-size: 15\.5px;/,
    /\.terminal-app \.terminal-palette-item \{[\s\S]*?padding: 12px 14px;[\s\S]*?font-size: 13\.5px;/,
    /\.terminal-app \.terminal-palette-item small \{[\s\S]*?font-size: 11\.5px;/,
    /\.terminal-app \.terminal-palette-foot \{[\s\S]*?font-size: 11\.5px;/,
    /\.terminal-app \.terminal-help-panel \{ width: min\(720px, 100%\);/,
    /\.terminal-app \.terminal-help-head strong \{[\s\S]*?font-size: 18px;/,
    /\.terminal-app \.terminal-help-grid li \{[\s\S]*?font-size: 13px;/,
    /\.terminal-app \.terminal-help-grid kbd \{[\s\S]*?font-size: 11\.5px;/,
    /@media \(max-width: 620px\) \{[\s\S]*?\.terminal-app \.terminal-palette-input \{ height: 52px;/,
  ]) {
    assert.match(overlays, rule);
  }
  assert.match(overlays, /backdrop-filter: blur\(8px\)/);
  assert.match(overlays, /\.terminal-app \.terminal-palette-item\.is-active,[\s\S]*?color: var\(--terminal-text\);/);
});
