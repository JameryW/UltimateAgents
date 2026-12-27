import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const home = readFileSync(new URL("../src/pages/HomePage.tsx", import.meta.url), "utf8");
const css = readFileSync(new URL("../src/styles/homeEffects.css", import.meta.url), "utf8");

test("product effects layer loads after the theme layer and defines a multi-hue palette", () => {
  assert.match(home, /import "\.\.\/styles\/homeTheme\.css";\r?\nimport "\.\.\/styles\/homeEffects\.css";/);
  for (const token of [
    "--home-accent-teal: #83e9bd;",
    "--home-accent-blue: #8fbcf4;",
    "--home-accent-violet: #c2a8ff;",
    "--home-accent-amber: #f2c47b;",
    "--home-accent-rose: #f1a4ae;",
    "--home-heading-gradient: linear-gradient(100deg, #8bf0cc 0%, #7ee7dd 38%, #b7a6ff 100%);",
    "--home-scenario-1: #83e9bd;",
    "--home-scenario-2: #8fbcf4;",
    "--home-scenario-3: #f2c47b;",
    "--home-scenario-4: #c2a8ff;",
  ]) {
    assert.ok(css.includes(token), `missing dark palette token ${token}`);
  }
  for (const token of [
    "--home-accent-teal: #0d7a63;",
    "--home-accent-blue: #1f5fa8;",
    "--home-accent-violet: #6a46a8;",
    "--home-accent-amber: #946012;",
    "--home-accent-rose: #a33e50;",
    "--home-heading-gradient: linear-gradient(100deg, #0b7a63 0%, #0f6f8d 42%, #6a46b8 100%);",
    "--home-scenario-1: #0d8a70;",
    "--home-scenario-2: #2563a6;",
    "--home-scenario-3: #9a5f0e;",
    "--home-scenario-4: #6a46a8;",
  ]) {
    assert.ok(css.includes(token), `missing light palette token ${token}`);
  }
});

test("product effects layer adds gradient accents, ambient washes and card/button motion", () => {
  for (const rule of [
    /\.home-page\[data-theme\] \.home-hero h1 em,[\s\S]*?background: var\(--home-heading-gradient\);[\s\S]*?-webkit-background-clip: text;[\s\S]*?animation: home-gradient-pan 9s ease-in-out infinite alternate;/,
    /\.home-page\[data-theme\] \.home-section-kicker::before \{[\s\S]*?background: var\(--home-heading-gradient\);/,
    /\.home-page\[data-theme\] \.home-grid-glow \{[\s\S]*?animation: home-orb-breathe 10s ease-in-out infinite alternate;/,
    /\.home-page\[data-theme\] \.home-section::before \{[\s\S]*?filter: blur\(72px\);[\s\S]*?animation: home-blob-float 13s ease-in-out infinite alternate;/,
    /\.home-page\[data-theme\] #home-showcase::before \{[\s\S]*?var\(--home-ambient-blue\)/,
    /\.home-page\[data-theme\] #home-capabilities::before \{[\s\S]*?var\(--home-ambient-violet\)/,
    /\.home-page\[data-theme\] #home-scenarios::before \{[\s\S]*?var\(--home-ambient-rose\)/,
    /\.home-page\[data-theme\] \.home-metrics div:nth-child\(2\) strong \{ color: var\(--home-accent-blue\); \}/,
    /\.home-page\[data-theme\] \.home-metrics div:nth-child\(4\) strong \{ color: var\(--home-accent-amber\); \}/,
    /\.home-page\[data-theme\] \.home-button-primary \{[\s\S]*?background: var\(--home-cta-gradient\);[\s\S]*?background-size: 180% 100%;/,
    /\.home-page\[data-theme\] \.home-button::after \{[\s\S]*?transform: translateX\(-120%\);[\s\S]*?transition: transform \.55s ease;/,
    /\.home-page\[data-theme\] \.home-button:hover::after \{ transform: translateX\(120%\); \}/,
    /\.home-page\[data-theme\] \.home-runtime-card::before \{[\s\S]*?animation: home-line-flow 5s linear infinite;/,
    /\.home-page\[data-theme="light"\] \.home-capability-card:not\(\.home-capability-realtime\),[\s\S]*?color-mix\(in srgb, currentColor 11%, transparent\)/,
    /\.home-page\[data-theme="light"\] \.home-capability-card:not\(\.home-capability-realtime\):hover,[\s\S]*?transform: translateY\(-4px\) scale\(1\.006\);/,
    /\.home-page\[data-theme="light"\] \.home-scenario-card \{[\s\S]*?var\(--scenario-accent\) 10%/,
    /\.home-page\[data-theme="light"\] \.home-scenario-card strong \{ color: var\(--scenario-accent\); \}/,
    /\.home-page\[data-theme\] \.home-workflow-marker span \{ animation: home-marker-pulse 3\.6s ease-in-out infinite; \}/,
    /\.home-page\[data-theme="light"\] \.home-final-cta \{[\s\S]*?background-size: 160% 160%;[\s\S]*?animation: home-cta-drift 14s ease-in-out infinite alternate;/,
    /@supports \(animation-timeline: view\(\)\) \{[\s\S]*?\.home-page\[data-theme\] \.home-system-map,[\s\S]*?animation: home-panel-reveal 1ms linear both;/,
  ]) {
    assert.match(css, rule);
  }
  for (const keyframe of ["home-gradient-pan", "home-orb-breathe", "home-blob-float", "home-line-flow", "home-dot-pulse", "home-live-pulse", "home-marker-pulse", "home-cta-drift", "home-panel-reveal"]) {
    assert.ok(css.includes(`@keyframes ${keyframe}`), `missing keyframes ${keyframe}`);
  }
});

test("all new product motion respects prefers-reduced-motion", () => {
  const reduced = css.slice(css.lastIndexOf("@media (prefers-reduced-motion: reduce)"));
  assert.ok(reduced.length > 400);
  for (const selector of [
    ".home-page[data-theme] .home-hero h1 em",
    ".home-page[data-theme] .home-grid-glow",
    ".home-page[data-theme] .home-section::before",
    ".home-page[data-theme] .home-runtime-card::before",
    ".home-page[data-theme] .home-workflow-marker span",
    ".home-page[data-theme] .home-final-cta",
    ".home-page[data-theme] .home-system-map",
    ".home-page[data-theme] .home-replay-shell",
  ]) {
    assert.ok(reduced.includes(selector), `reduced-motion block should include ${selector}`);
  }
  assert.match(reduced, /animation: none !important;/);
  assert.match(reduced, /\.home-page\[data-theme\] \.home-button::after \{ display: none; \}/);
  assert.match(reduced, /\.home-page\[data-theme\] \.home-button-primary:hover,[\s\S]*?transform: none;/);
});
