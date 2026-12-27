import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "./vite-test-server.mjs";

let vite;
let search;

before(async () => {
  vite = await createServer({ server: { middlewareMode: true, hmr: false }, appType: "custom" });
  search = await vite.ssrLoadModule("/src/components/panels/SearchPanel.tsx");
});

after(async () => {
  await vite?.close();
});

test("language input splits commas/whitespace, lowercases and de-duplicates", () => {
  const { parseSearchLanguages } = search;
  assert.deepEqual(parseSearchLanguages(" Rust, python;c++  rust，TypeScript "), [
    "rust",
    "python",
    "c++",
    "typescript",
  ]);
  assert.deepEqual(parseSearchLanguages(" ,， ;  "), []);
  assert.deepEqual(parseSearchLanguages("PYTHON\npython\t Rust"), ["python", "rust"]);
});

test("search request fields send one token per language and omit empty optional filters", () => {
  const { buildSearchRequestFields } = search;
  assert.deepEqual(
    buildSearchRequestFields("fn search", 50, ["text", "ast"], " Rust, PYTHON "),
    {
      query: "fn search",
      maxResults: 50,
      modes: ["text", "ast"],
      languages: ["rust", "python"],
    },
  );
  const defaults = buildSearchRequestFields("class EngineApi", 20, [], " , ");
  assert.deepEqual(defaults, { query: "class EngineApi", maxResults: 20 });
  assert.equal("modes" in defaults, false);
  assert.equal("languages" in defaults, false);
});

test("terminal and card variants start with no stale results or no-result claim", () => {
  for (const variant of ["terminal", "default"]) {
    const html = renderToStaticMarkup(React.createElement(search.SearchPanel, {
      grpcState: "connected",
      variant,
    }));
    assert.match(html, /aria-label="Search query"/);
    assert.match(html, /Search across indexed repositories/);
    assert.doesNotMatch(html, /No results found for/);
    assert.doesNotMatch(html, /aria-label="Search results"/);
  }
});
