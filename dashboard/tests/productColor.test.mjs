import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const home = readFileSync(new URL("../src/pages/HomePage.tsx", import.meta.url), "utf8");
const css = readFileSync(new URL("../src/styles/homeColor.css", import.meta.url), "utf8");

test("product color depth layer loads last and defines warm/cool atmospheric tokens", () => {
  assert.match(home, /import "\.\.\/styles\/homeTheme\.css";\r?\nimport "\.\.\/styles\/homeEffects\.css";\r?\nimport "\.\.\/styles\/homeColor\.css";/);
  for (const rule of [
    /--home-ambient-warm: rgba\(255, 151, 137, \.08\);/,
    /--home-ambient-lemon: rgba\(250, 202, 104, \.08\);/,
    /\.home-page\[data-theme="light"\] \{[\s\S]*?--home-ambient-warm: rgba\(255, 146, 130, \.13\);[\s\S]*?--home-ambient-lemon: rgba\(250, 198, 96, \.16\);[\s\S]*?--home-scenario-1: #0b755f;[\s\S]*?--home-scenario-2: #1d528f;[\s\S]*?--home-scenario-3: #85520b;[\s\S]*?--home-scenario-4: #5d3b98;/,
  ]) {
    assert.match(css, rule);
  }
});

test("product canvas, cards, system map, workflow and CTA gain richer layered color", () => {
  for (const rule of [
    /\.home-page\[data-theme="light"\] \{[\s\S]*?rgba\(72, 207, 177, \.30\)[\s\S]*?rgba\(109, 132, 244, \.22\)[\s\S]*?rgba\(255, 180, 112, \.20\)[\s\S]*?rgba\(244, 134, 171, \.14\)[\s\S]*?rgba\(116, 186, 255, \.20\)[\s\S]*?linear-gradient\(180deg, #f6faf7 0%, #f2f7f5 32%, #f7f4f1 68%, #f1f6f8 100%\)/,
    /\.home-page\[data-theme="dark"\] \{[\s\S]*?rgba\(56, 214, 183, \.16\)[\s\S]*?rgba\(121, 110, 255, \.16\)[\s\S]*?rgba\(255, 160, 98, \.09\)[\s\S]*?#0b1117;/,
    /\.home-page\[data-theme="light"\] \.home-topbar \{[\s\S]*?linear-gradient\(90deg, rgba\(228, 248, 242, \.9\), rgba\(247, 250, 250, \.9\) 32%, rgba\(243, 241, 252, \.92\) 68%, rgba\(250, 244, 239, \.9\)\);/,
    /\.home-page\[data-theme="light"\] \.home-runtime-card \{[\s\S]*?rgba\(45, 196, 169, \.21\)[\s\S]*?rgba\(122, 124, 245, \.20\)[\s\S]*?rgba\(255, 174, 107, \.17\)/,
    /\.home-page\[data-theme="dark"\] \.home-runtime-card \{[\s\S]*?rgba\(76, 226, 196, \.16\)[\s\S]*?rgba\(137, 119, 255, \.13\)[\s\S]*?rgba\(255, 164, 102, \.07\)/,
    /\.home-page\[data-theme="light"\] \.home-metrics div:nth-child\(1\) \{[\s\S]*?rgba\(24, 164, 136, \.14\)/,
    /\.home-page\[data-theme="light"\] \.home-metrics div:nth-child\(4\) \{[\s\S]*?rgba\(240, 166, 78, \.16\)/,
    /\.home-page\[data-theme="light"\] \.home-capability-card:not\(\.home-capability-realtime\),[\s\S]*?color-mix\(in srgb, currentColor 17%, transparent\)[\s\S]*?0 10px 26px color-mix\(in srgb, currentColor 8%, transparent\);/,
    /\.home-page\[data-theme="light"\] \.home-capability-realtime \{[\s\S]*?rgba\(22, 167, 160, \.20\)[\s\S]*?rgba\(104, 120, 238, \.14\)[\s\S]*?rgba\(255, 170, 100, \.13\)/,
    /\.home-page\[data-theme="light"\] \.home-scenario-card \{[\s\S]*?border-top-color: color-mix\(in srgb, var\(--scenario-accent\) 72%, transparent\);[\s\S]*?inset 0 3px 0 color-mix\(in srgb, var\(--scenario-accent\) 66%, transparent\)/,
    /\.home-page\[data-theme="light"\] \.home-scenario-card:hover \{[\s\S]*?inset 0 3px 0 color-mix\(in srgb, var\(--scenario-accent\) 78%, transparent\)/,
    /\.home-page\[data-theme="light"\] \.home-system-map \{[\s\S]*?rgba\(32, 158, 135, \.13\)[\s\S]*?rgba\(128, 111, 232, \.13\)[\s\S]*?rgba\(255, 176, 104, \.11\)/,
    /\.home-page\[data-theme="light"\] \.home-system-layer-tags code \{[\s\S]*?color: color-mix\(in srgb, currentColor 80%, #10262a\);/,
    /\.home-page\[data-theme\] \.home-workflow-item:nth-child\(5\) \{ --workflow-accent: var\(--home-accent-rose\); \}/,
    /\.home-page\[data-theme="light"\] \.home-workflow-marker span \{[\s\S]*?color: var\(--workflow-accent, var\(--home-accent-teal\)\);/,
    /\.home-page\[data-theme="dark"\] \.home-workflow-marker i \{[\s\S]*?color-mix\(in srgb, var\(--workflow-accent, var\(--home-accent-teal\)\) 55%, transparent\)/,
    /\.home-page\[data-theme="light"\] \.home-replay-run-active \{[\s\S]*?linear-gradient\(120deg, rgba\(20, 150, 130, \.11\), rgba\(100, 126, 238, \.09\) 60%, rgba\(255, 175, 100, \.11\)\);[\s\S]*?inset 3px 0 0 #0d8a70/,
    /\.home-page\[data-theme="light"\] \.home-final-cta \{[\s\S]*?rgba\(27, 175, 150, \.24\)[\s\S]*?rgba\(126, 112, 238, \.20\)[\s\S]*?rgba\(255, 170, 96, \.18\)[\s\S]*?background-size: 160% 160%;/,
    /\.home-page\[data-theme="dark"\] \.home-final-cta \{[\s\S]*?rgba\(76, 226, 192, \.19\)[\s\S]*?rgba\(143, 119, 255, \.18\)[\s\S]*?rgba\(255, 168, 98, \.10\)/,
    /\.home-page\[data-theme\] \.home-section::after \{[\s\S]*?filter: blur\(78px\);[\s\S]*?animation: home-blob-float 16s ease-in-out infinite alternate-reverse;/,
    /#home-showcase::after \{[\s\S]*?var\(--home-ambient-warm\)/,
    /#home-capabilities::after \{[\s\S]*?var\(--home-ambient-lemon\)/,
  ]) {
    assert.match(css, rule);
  }
});

test("color depth layer leaves reduced-motion contract intact", () => {
  assert.match(css, /@media \(prefers-reduced-motion: reduce\) \{\s*\.home-page\[data-theme\] \.home-section::after \{ animation: none !important; \}\s*\}/);
});
