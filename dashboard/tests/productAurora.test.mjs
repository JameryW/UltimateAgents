import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const home = readFileSync(new URL("../src/pages/HomePage.tsx", import.meta.url), "utf8");
const css = readFileSync(new URL("../src/styles/homeAurora.css", import.meta.url), "utf8");

test("home page mounts the aurora layer last and drives a throttled fine-pointer spotlight", () => {
  assert.match(home, /import "\.\.\/styles\/homeColor\.css";\nimport "\.\.\/styles\/homeAurora\.css";/);
  assert.match(home, /const homeRef = useRef<HTMLElement>\(null\);/);
  assert.match(home, /<main ref=\{homeRef\} className="home-page" data-language=\{language\} data-theme=\{theme\}>/);
  assert.match(home, /root\.querySelector<HTMLElement>\("\.home-hero"\)/);
  assert.match(home, /if \(!frame\) frame = window\.requestAnimationFrame\(flush\);/);
  assert.match(home, /root\.style\.setProperty\("--home-pointer-x", `\$\{nextX\}px`\);/);
  assert.match(home, /root\.style\.setProperty\("--home-pointer-y", `\$\{nextY\}px`\);/);
  assert.match(home, /root\.classList\.add\("has-home-pointer"\);/);
  assert.match(home, /reduceMotion\?\.matches \|\| event\.pointerType === "touch"/);
  assert.match(home, /root\.addEventListener\("pointermove", onPointerMove, \{ passive: true \}\);/);
  assert.match(home, /root\.addEventListener\("pointerleave", onPointerLeave, \{ passive: true \}\);/);
  assert.match(home, /root\.removeEventListener\("pointermove", onPointerMove\);/);
  assert.match(home, /if \(frame\) window\.cancelAnimationFrame\(frame\);/);
  assert.match(home, /root\.classList\.remove\("has-home-pointer"\);/);
});

test("aurora layer adds animated conic border rings, hero spotlight and breathing halos", () => {
  for (const rule of [
    /@property --home-border-angle \{\s*syntax: "<angle>";\s*inherits: false;\s*initial-value: 0deg;\s*\}/,
    /--home-border-ring-1: rgba\(13, 138, 112, \.62\);[\s\S]*?--home-border-ring-2: rgba\(37, 99, 166, \.55\);[\s\S]*?--home-border-ring-3: rgba\(106, 70, 168, \.55\);[\s\S]*?--home-border-ring-4: rgba\(240, 158, 78, \.66\);/,
    /--home-border-ring-1: rgba\(131, 233, 189, \.66\);[\s\S]*?--home-border-ring-2: rgba\(126, 231, 221, \.62\);[\s\S]*?--home-border-ring-3: rgba\(194, 168, 255, \.62\);[\s\S]*?--home-border-ring-4: rgba\(242, 196, 123, \.66\);/,
    /\.home-page\[data-theme\] \.home-runtime-card::after,\s*\.home-page\[data-theme\] \.home-final-cta::after \{[\s\S]*?background: conic-gradient\([\s\S]*?var\(--home-border-ring-4\),[\s\S]*?-webkit-mask: linear-gradient\(#000 0 0\) content-box, linear-gradient\(#000 0 0\);[\s\S]*?mask-composite: exclude;[\s\S]*?animation: home-border-orbit 10s linear infinite;/,
    /\.home-page \.home-hero \{\s*position: relative;\s*isolation: isolate;\s*\}/,
    /\.home-page \.home-hero > \* \{\s*position: relative;\s*z-index: 1;\s*\}/,
    /\.home-page \.home-hero::before \{[\s\S]*?radial-gradient\(360px circle at var\(--home-pointer-x, 72%\) var\(--home-pointer-y, 30%\), var\(--home-pointer-glow-a\), transparent 64%\)[\s\S]*?radial-gradient\(260px circle at var\(--home-pointer-x, 72%\)[\s\S]*?opacity: 0;[\s\S]*?transition: opacity \.4s ease;/,
    /\.home-page\.has-home-pointer \.home-hero::before \{ opacity: 1; \}/,
    /\.home-page\[data-theme\] \.home-brand-mark \{ animation: home-mark-halo 6s ease-in-out infinite alternate; \}/,
    /\.home-page\[data-theme\] \.home-theme-option\.is-active \{\s*animation: home-choice-halo 4\.8s ease-in-out infinite alternate;/,
    /@keyframes home-border-orbit \{\s*to \{ --home-border-angle: 360deg; \}\s*\}/,
    /@keyframes home-mark-halo \{[\s\S]*?0 0 26px var\(--home-mark-glow-b\), 0 0 0 3px var\(--home-mark-glow-ring\);/,
    /@keyframes home-choice-halo \{[\s\S]*?0 4px 22px var\(--home-choice-glow-b\);/,
  ]) {
    assert.match(css, rule);
  }
});

test("aurora effects fully respect prefers-reduced-motion", () => {
  const reduced = css.slice(css.lastIndexOf("@media (prefers-reduced-motion: reduce)"));
  assert.ok(reduced.length > 250);
  for (const selector of [
    ".home-page[data-theme] .home-runtime-card::after",
    ".home-page[data-theme] .home-final-cta::after",
    ".home-page[data-theme] .home-brand-mark",
    ".home-page[data-theme] .home-theme-option.is-active",
  ]) {
    assert.ok(reduced.includes(selector), `reduced-motion block should include ${selector}`);
  }
  assert.match(reduced, /animation: none !important;/);
  assert.match(reduced, /\.home-page \.home-hero::before \{ display: none; \}/);
  assert.match(reduced, /\.home-page \.home-hero::before \{ transition: none; \}/);
});
