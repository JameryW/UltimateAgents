import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const home = readFileSync(new URL("../src/pages/HomePage.tsx", import.meta.url), "utf8");
const css = readFileSync(new URL("../src/styles/homeTheme.css", import.meta.url), "utf8");

test("product overview exposes a localized dark/light switch wired to the shared theme preference", () => {
  assert.match(home, /import \{ useTheme \} from "@\/hooks\/useTheme";/);
  assert.match(home, /import "\.\.\/styles\/homeTheme\.css";/);
  assert.match(home, /const \{ theme, setTheme \} = useTheme\(\);/);
  assert.match(home, /<main ref=\{homeRef\} className="home-page" data-language=\{language\} data-theme=\{theme\}>/);
  assert.match(home, /zh: \{ toDark: "切换到暗色主题", toLight: "切换到亮色主题" \}/);
  assert.match(home, /en: \{ toDark: "Switch to dark theme", toLight: "Switch to light theme" \}/);
  assert.doesNotMatch(home, /home-theme-switch|home-theme-option/);
  assert.equal((home.match(/className="home-theme-toggle"/g) ?? []).length, 1);
  assert.match(home, /<button\s+type="button"\s+className="home-theme-toggle"\s+aria-label=\{theme === "dark" \? themeCopy\.toLight : themeCopy\.toDark\}\s+title=\{theme === "dark" \? themeCopy\.toLight : themeCopy\.toDark\}\s+onClick=\{\(\) => setTheme\(theme === "dark" \? "light" : "dark"\)\}\s*>\s*<span key=\{theme\} aria-hidden="true">\{theme === "dark" \? "☾" : "☀"\}<\/span>\s*<\/button>/);
  // Single icon-only merged toggle: no visible text, action label stays accessible.
  assert.doesNotMatch(home, /\{themeCopy\.dark\}|\{themeCopy\.light\}|<\/span>\s*暗色\s*<\/button>|<\/span>\s*亮色\s*<\/button>|<\/span>\{themeCopy\./);
  // Original dark theme remains the first/default state; useTheme defaults to dark.
  assert.match(css, /\.home-page \.home-theme-toggle \{[\s\S]*?width: 32px;[\s\S]*?height: 32px;[\s\S]*?border-radius: 999px;[\s\S]*?background: linear-gradient\(135deg, #a4f9db, #7ee7dd\);[\s\S]*?color: #07120f;/);
  assert.match(css, /\.home-page \.home-theme-toggle:hover \{[\s\S]*?transform: translateY\(-1px\) rotate\(-6deg\);/);
  assert.match(css, /@keyframes home-theme-icon-in/);
  assert.match(css, /\.home-page \.home-language-option \{ white-space: nowrap; \}/);
  assert.match(css, /\.home-page \.home-brand \{ flex: none; \}/);
  assert.match(css, /\.home-page \.home-brand small \{ white-space: nowrap; \}/);
  // Compact icon buttons free enough room that English nav keeps its normal gap.
  assert.doesNotMatch(css, /html\[lang="en"\] \.home-page \.home-nav-links \{ gap: 12px; \}/);
});

test("light product palette is an original light treatment with all major sections covered", () => {
  const light = css.slice(css.indexOf("/* ══ Light theme"));
  assert.ok(light.length > 9000, "light theme layer should cover the product surface");
  for (const rule of [
    /\.home-page\[data-theme="light"\] \{[^}]*--home-mint: #0d7660;[^}]*--home-ink: #10262a;[^}]*#f3f7f4;/,
    /\.home-page\[data-theme="light"\] \.home-topbar \{[^}]*background: color-mix\(in srgb, #f7fbf8 88%, transparent\);/,
    /\.home-page\[data-theme="light"\] \.home-button-primary \{[^}]*background: linear-gradient\(135deg, #148b71, #0b6b57\);/,
    /\.home-page\[data-theme="light"\] \.home-runtime-card \{[^}]*border-color: rgba\(13, 118, 96, \.23\);/,
    /\.home-page\[data-theme="light"\] \.home-metrics \{[^}]*box-shadow: inset 0 1px 0 #fff, 0 10px 28px rgba\(24, 78, 66, \.06\);/,
    /\.home-page\[data-theme="light"\] \.home-capability-card,[\s\S]*?background: linear-gradient\(160deg, rgba\(255, 255, 255, \.94\), rgba\(239, 247, 243, \.86\)\);/,
    /\.home-page\[data-theme="light"\] \.home-capability-realtime \{[^}]*rgba\(232, 249, 244, \.97\)/,
    /\.home-page\[data-theme="light"\] \.home-system-map \{[^}]*rgba\(32, 158, 135, \.08\)/,
    /\.home-page\[data-theme="light"\] \.home-workflow-track \{[^}]*rgba\(235, 246, 241, \.78\)/,
    /\.home-page\[data-theme="light"\] \.home-replay-stage \{[^}]*rgba\(255, 255, 255, \.82\)/,
    /\.home-page\[data-theme="light"\] \.home-scenario-card \{[^}]*rgba\(239, 247, 243, \.84\)/,
    /\.home-page\[data-theme="light"\] \.home-final-cta \{[^}]*rgba\(231, 248, 241, \.97\)/,
    /\.home-page\[data-theme="light"\] \.home-footer \{ color: #526f76; \}/,
  ]) {
    assert.match(light, rule);
  }
  // The screenshot tour stays a dark device surface inside both themes.
  assert.match(light, /\.home-page\[data-theme="light"\] \.pt-tour \{ filter: drop-shadow/);
  assert.doesNotMatch(light, /\.pt-stage-card\s*\{/);
});

test("compact product header uses brand+switches row and scrollable links row without losing controls", () => {
  assert.match(css, /@media \(max-width: 700px\) \{[\s\S]*?\.home-page \.home-topbar \.home-nav \{[\s\S]*?display: grid;[\s\S]*?"brand \. lang theme"[\s\S]*?"links links links links";/);
  assert.match(css, /\.home-page \.home-nav-right \{ display: contents; \}/);
  assert.match(css, /\.home-page \.home-language-switch \{ grid-area: lang; justify-self: end; \}/);
  assert.match(css, /\.home-page \.home-theme-toggle \{ grid-area: theme; justify-self: end; \}/);
  assert.match(css, /@media \(max-width: 370px\) \{/);
  assert.match(css, /@media \(max-width: 340px\) \{[\s\S]*?\.home-page \.home-brand > span:last-child \{ display: none; \}/);
});
