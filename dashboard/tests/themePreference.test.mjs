import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import {
  THEME_STORAGE_KEY,
  loadThemePreference,
  parseStoredTheme,
  saveThemePreference,
} from "../src/lib/themePreference.ts";

function memoryStorage(initial = null) {
  let value = initial;
  return {
    getItem(key) {
      return key === THEME_STORAGE_KEY ? value : null;
    },
    setItem(key, next) {
      if (key === THEME_STORAGE_KEY) value = next;
    },
  };
}

test("dashboard theme defaults to dark with no stored or valid choice", () => {
  assert.equal(THEME_STORAGE_KEY, "uc_dashboard_theme");
  assert.equal(parseStoredTheme(null), "dark");
  assert.equal(parseStoredTheme(undefined), "dark");
  assert.equal(parseStoredTheme("dark"), "dark");
  assert.equal(parseStoredTheme("sepia"), "dark");
  assert.equal(parseStoredTheme("light"), "light");
  assert.equal(loadThemePreference(memoryStorage(null)), "dark");
  assert.equal(loadThemePreference(memoryStorage("light")), "light");
  assert.equal(loadThemePreference(memoryStorage("dark")), "dark");
});

test("theme persistence survives blocked storage and saves explicit choices", () => {
  const broken = {
    getItem() { throw new Error("storage disabled"); },
    setItem() { throw new Error("storage disabled"); },
  };
  assert.equal(loadThemePreference(broken), "dark");
  assert.doesNotThrow(() => saveThemePreference("light", broken));
  assert.doesNotThrow(() => loadThemePreference(null));

  const storage = memoryStorage(null);
  saveThemePreference("light", storage);
  assert.equal(storage.getItem(THEME_STORAGE_KEY), "light");
  assert.equal(loadThemePreference(storage), "light");
  saveThemePreference("dark", storage);
  assert.equal(loadThemePreference(storage), "dark");
});

test("bootstrap and dashboard expose an explicit dark/light switch, not OS-driven default", () => {
  const read = (relative) => readFileSync(new URL(relative, import.meta.url), "utf8");
  const main = read("../src/main.tsx");
  const hook = read("../src/hooks/useTheme.ts");
  const view = read("../src/components/terminal/TerminalDashboard.tsx");
  const html = read("../index.html");
  const css = read("../src/styles/dashboardPolish.css");
  const baseCss = read("../src/index.css");

  assert.match(html, /<html[^>]*data-theme="dark"/);
  assert.match(main, /applyDocumentTheme\(loadThemePreference\(\)\)/);
  assert.doesNotMatch(main, /prefers-color-scheme/);
  assert.doesNotMatch(hook, /prefers-color-scheme/);
  assert.doesNotMatch(view, /terminal-theme-switch|terminal-theme-option|aria-pressed=\{theme ===/);
  assert.equal((view.match(/className="terminal-theme-button"/g) ?? []).length, 1, "dashboard should expose one merged theme toggle");
  assert.match(view, /aria-label=\{theme === "dark" \? "切换到亮色主题" : "切换到暗色主题"\}/);
  assert.match(view, /onClick=\{\(\) => chooseTheme\(theme === "dark" \? "light" : "dark"\)\}/);
  assert.match(view, /<span key=\{theme\} aria-hidden="true">\{theme === "dark" \? "☾" : "☀"\}<\/span>/);
  assert.doesNotMatch(view, /className="terminal-theme-toggle"/);
  assert.doesNotMatch(view, /<\/span>(?:暗色|亮色)<\/button>/, "dashboard theme toggle should be icon-only");
  assert.match(css, /\.terminal-app \.terminal-theme-button\s*\{/);
  assert.match(css, /@keyframes terminal-theme-icon-in/);
  assert.match(css, /\.terminal-app\[data-theme\] \.terminal-theme-button\s*\{/);
  assert.match(css, /@media \(max-width: 620px\)[\s\S]*?\.terminal-app \.terminal-theme-button\s*\{/);
  // Offline brand text stays amber in light mode instead of painting the
  // online gradient behind non-transparent text.
  assert.match(baseCss, /\.terminal-app\[data-theme="light"\] \.terminal-brand:not\(\.offline\) strong/);
});
