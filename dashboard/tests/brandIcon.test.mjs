import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
const fileUrl = (path) => new URL(`../public/${path}`, import.meta.url);

const LIGATURE_STROKES = [
  "M15 15v23.2c0 7.8 4.2 12 8.8 12 4.8 0 8.2-4.2 8.2-12V13.5l17.5 37",
  "M32 38.3h11.7",
];

test("the ascent ligature is shared by the React mark and the favicon", () => {
  const svg = read("../public/favicon.svg");
  const component = read("../src/components/ui/brand-mark.tsx");

  assert.match(svg, /viewBox="0 0 64 64"/);
  assert.doesNotMatch(svg, /<script|<image|href=|863bff/i);
  const strokes = [...svg.matchAll(/<path[^>]*\sd="([^"]+)"/g)].map((match) => match[1]);
  assert.deepEqual(strokes, LIGATURE_STROKES);
  for (const d of strokes) {
    assert.ok(component.includes(`d="${d}"`), `BrandMark should keep the favicon stroke: ${d}`);
  }
  assert.match(component, /aria-hidden=\{title \? undefined : true\}/);
  assert.match(component, /viewBox="0 0 64 64"/);
});

test("product home, sign-in and operations shell render the vector mark", () => {
  for (const [path, className] of [
    ["../src/pages/HomePage.tsx", "home-brand-mark"],
    ["../src/components/auth/LoginScreen.tsx", "uc-login-mark"],
    ["../src/components/terminal/TerminalDashboard.tsx", "terminal-brand-mark"],
  ]) {
    const source = read(path);
    assert.match(source, new RegExp(`<BrandMark className="${className}" />`));
    assert.doesNotMatch(source, new RegExp(`<span className="${className}"[^>]*>UA</span>`));
  }
});

test("browser entry points, app manifest and raster icons agree", () => {
  const html = read("../index.html");
  for (const href of ["/favicon.ico", "/favicon.svg", "/favicon-32x32.png", "/apple-touch-icon.png", "/site.webmanifest"]) {
    assert.ok(html.includes(href), `index.html should link ${href}`);
  }

  const manifest = JSON.parse(read("../public/site.webmanifest"));
  assert.equal(manifest.name, "UltimateAgents");
  assert.equal(manifest.display, "standalone");
  assert.deepEqual(
    manifest.icons.map((icon) => [icon.src, icon.sizes, icon.purpose]),
    [
      ["/icon-192.png", "192x192", "any"],
      ["/icon-512.png", "512x512", "any"],
      ["/icon-maskable-512.png", "512x512", "maskable"],
    ],
  );

  const pngSize = (name) => {
    const bytes = readFileSync(fileUrl(name));
    assert.equal(bytes.subarray(1, 4).toString("ascii"), "PNG");
    return [bytes.readUInt32BE(16), bytes.readUInt32BE(20)];
  };
  assert.deepEqual(pngSize("favicon-32x32.png"), [32, 32]);
  assert.deepEqual(pngSize("apple-touch-icon.png"), [180, 180]);
  assert.deepEqual(pngSize("icon-192.png"), [192, 192]);
  assert.deepEqual(pngSize("icon-512.png"), [512, 512]);
  assert.deepEqual(pngSize("icon-maskable-512.png"), [512, 512]);

  for (const icon of manifest.icons) {
    assert.ok(existsSync(fileUrl(icon.src.replace(/^\//, ""))), `${icon.src} should exist`);
  }
  const ico = readFileSync(fileUrl("favicon.ico"));
  assert.equal(ico.readUInt16LE(0), 0);
  assert.equal(ico.readUInt16LE(2), 1);
  assert.equal(ico.readUInt16LE(4), 3, "favicon.ico should embed 16, 32 and 48px frames");
});
