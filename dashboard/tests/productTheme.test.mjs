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
  assert.match(home, /zh: \{ group: "界面主题", darkTitle: "暗色主题", lightTitle: "亮色主题" \}/);
  assert.match(home, /en: \{ group: "Color theme", darkTitle: "Dark theme", lightTitle: "Light theme" \}/);
  assert.match(home, /<div className="home-theme-switch" role="group" aria-label=\{themeCopy\.group\}>/);
  assert.match(home, /className=\{`home-theme-option \$\{theme === "dark" \? "is-active" : ""\}`\}[\s\S]*?aria-pressed=\{theme === "dark"\}[\s\S]*?aria-label=\{themeCopy\.darkTitle\}[\s\S]*?title=\{themeCopy\.darkTitle\}[\s\S]*?onClick=\{\(\) => setTheme\("dark"\)\}[\s\S]*?<span aria-hidden="true">☾<\/span>\s*<\/button>/);
  assert.match(home, /className=\{`home-theme-option \$\{theme === "light" \? "is-active" : ""\}`\}[\s\S]*?aria-pressed=\{theme === "light"\}[\s\S]*?aria-label=\{themeCopy\.lightTitle\}[\s\S]*?title=\{themeCopy\.lightTitle\}[\s\S]*?onClick=\{\(\) => setTheme\("light"\)\}[\s\S]*?<span aria-hidden="true">☀<\/span>\s*<\/button>/);
  // Icon-only buttons: no visible 暗色/亮色 text nodes, labels stay accessible.
  assert.doesNotMatch(home, /\{themeCopy\.dark\}|\{themeCopy\.light\}|<\/span>\s*暗色\s*<\/button>|<\/span>\s*亮色\s*<\/button>|<\/span>\{themeCopy\./);
  // Original dark theme remains the first/default state; useTheme defaults to dark.
  assert.match(css, /\.home-page \.home-theme-switch \{/);
  assert.match(css, /\.home-page \.home-theme-option \{[\s\S]*?width: 30px;[\s\S]*?height: 30px;[\s\S]*?border-radius: 999px;/);
  assert.match(css, /\.home-page \.home-theme-option\.is-active \{ border-color: transparent; color: #07120f; background: var\(--home-mint\); \}/);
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
  assert.match(css, /\.home-page \.home-theme-switch \{ grid-area: theme; justify-self: end; \}/);
  assert.match(css, /@media \(max-width: 370px\) \{/);
  assert.match(css, /@media \(max-width: 340px\) \{[\s\S]*?\.home-page \.home-brand > span:last-child \{ display: none; \}/);
});
