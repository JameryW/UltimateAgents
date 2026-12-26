import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";

const css = readFileSync(new URL("../src/styles/dashboardPolish.css", import.meta.url), "utf8");

test("tablet and phone readability layer covers overview and shared chrome", () => {
  const tablet = css.slice(css.indexOf("@media (max-width: 1100px)"));
  assert.ok(tablet.length > 1000, "responsive layer should exist");
  for (const selector of [
    ".terminal-app .terminal-panel-head h1",
    ".terminal-app .cc-advisor",
    ".terminal-app .cc-card-title",
    ".terminal-app .cc-dispatch-row",
    ".terminal-app .terminal-mobile-nav button",
    ".terminal-app .cc-pill",
    ".terminal-app .terminal-command-bar input",
    ".terminal-app .terminal-notice",
  ]) {
    assert.ok(tablet.includes(selector), `missing responsive selector: ${selector}`);
  }
  assert.match(tablet, /\.terminal-app \.terminal-mobile-nav button \{ gap: 4px; font-size: 11px; font-weight: 500;/);
  assert.match(tablet, /\.terminal-app \.cc-card-title \{ font-size: 17px;/);
  assert.match(tablet, /\.terminal-app \.cc-pill \{[^}]*height: 24px;/);
  assert.match(css, /\.terminal-more-item \{/);
  assert.match(css, /\.terminal-more-grid \{[^}]*grid-template-columns: repeat\(2, minmax\(0, 1fr\)\);/);
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)[\s\S]*?\.terminal-more-sheet \{ animation: none; \}/);
  assert.match(css, /\.terminal-app input:not\(\[type="checkbox"\]\):not\(\[type="radio"\]\):focus-visible/);
});

test("tablet and phone readability layer covers all data views and touch controls", () => {
  const responsive = css.slice(css.lastIndexOf("/* ══ Responsive readability"));
  for (const selector of [
    ".terminal-app .terminal-task-layout form",
    ".terminal-app .terminal-task-history",
    ".terminal-app .terminal-workers-card",
    ".terminal-app .terminal-logs-layout > .terminal-logs-panel",
    ".terminal-app .terminal-search-layout > .terminal-search-panel",
    ".terminal-app .terminal-memory-panel",
    ".terminal-app .terminal-inference-layout > .terminal-inference-panel",
    ".terminal-app .terminal-data-view > .card-hover",
  ]) {
    assert.ok(responsive.includes(selector), `missing responsive data-view selector: ${selector}`);
  }
  assert.match(responsive, /@media \(max-width: 620px\)/);
  assert.match(responsive, /\.terminal-app \.terminal-mobile-actions button \{[^}]*min-height: 28px;[^}]*font-size: 11px;/);
  assert.match(responsive, /\.terminal-app \.terminal-memory-actions label \{ flex-basis: 100%; \}/);
  assert.match(responsive, /\.terminal-app \.terminal-task-layout > \.card-hover:has\(\.stale-badge\)/);
});

test("product overview overscroll canvas follows its own theme", () => {
  const homeCss = readFileSync(new URL("../src/styles/homeRedesign.css", import.meta.url), "utf8");
  assert.match(homeCss, /body:has\(\.home-page\[data-theme="dark"\]\)\s*\{\s*background:\s*#0b1117;/);
  assert.match(homeCss, /body:has\(\.home-page\[data-theme="light"\]\)\s*\{\s*background:\s*#f3f7f4;/);
});

test("tablet chrome keeps connection labels and command rail readable", () => {
  const tablet = css.slice(css.indexOf("@media (min-width: 621px) and (max-width: 1100px)"));
  assert.ok(tablet.length > 200, "tablet-only layer should exist");
  assert.match(tablet, /\.terminal-app \.terminal-topbar-status \{ gap: 7px; font-size: 11\.5px; \}/);
  assert.match(tablet, /\.terminal-app \.terminal-topbar-connections \.terminal-connection \{[^}]*font-size: 10\.5px;/);
  assert.match(tablet, /\.terminal-app \.terminal-command-rail > button strong \{[^}]*font-size: 12px;/);
  assert.match(tablet, /\.terminal-app \.terminal-rail-stat span \{ font-size: 11px; \}/);
});
