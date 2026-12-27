import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "./vite-test-server.mjs";

let vite;
let memory;

before(async () => {
  vite = await createServer({ server: { middlewareMode: true, hmr: false }, appType: "custom" });
  memory = await vite.ssrLoadModule("/src/components/panels/MemoryPanel.tsx");
});

after(async () => {
  await vite?.close();
});

const entry = (overrides = {}) => ({
  id: "id-1",
  contentType: "text",
  content: "body",
  sourceAgent: "dashboard",
  importance: 0.8,
  tags: [],
  createdAt: 1700000000n,
  updatedAt: 1700000000n,
  keyScope: "project",
  keyTaskId: "",
  keyProjectId: "p1",
  key: "convention",
  language: undefined,
  filePath: undefined,
  uri: undefined,
  description: undefined,
  ...overrides,
});

test("a delete target is derived from the displayed entry, not the editable form", () => {
  const { memoryEntryTarget } = memory;
  assert.deepEqual(memoryEntryTarget(entry()), {
    keyScope: "project",
    taskId: "",
    projectId: "p1",
    key: "convention",
  });
  assert.deepEqual(memoryEntryTarget(entry({
    keyScope: "task",
    keyTaskId: "task-7",
    keyProjectId: "",
    key: "decision",
  })), {
    keyScope: "task",
    taskId: "task-7",
    projectId: "",
    key: "decision",
  });
  assert.deepEqual(memoryEntryTarget(entry({
    keyScope: "global",
    keyTaskId: "",
    keyProjectId: "",
    key: "style",
  })), {
    keyScope: "global",
    taskId: "",
    projectId: "",
    key: "style",
  });
  assert.equal(memoryEntryTarget(null), null);
  assert.equal(memoryEntryTarget(entry({ key: "" })), null);
});

test("scope labels and filters identify the actual key scope", () => {
  const {
    filterMemorySearchResults,
    memoryEntryMatchesScope,
    memoryScopeLabel,
  } = memory;
  const task1 = entry({ keyScope: "task", keyTaskId: "t1", keyProjectId: "", key: "a" });
  const task1Second = entry({ keyScope: "task", keyTaskId: "t1", keyProjectId: "", key: "a2" });
  const task2 = entry({ keyScope: "task", keyTaskId: "t2", keyProjectId: "", key: "b" });
  const project = entry({ keyScope: "project", keyProjectId: "p1", key: "c" });
  const global = entry({ keyScope: "global", keyTaskId: "", keyProjectId: "", key: "d" });

  assert.equal(memoryScopeLabel(task1), "task:t1/a");
  assert.equal(memoryScopeLabel(project), "project:p1/c");
  assert.equal(memoryScopeLabel(global), "global/d");
  assert.equal(memoryScopeLabel(undefined), "未知作用域");

  assert.equal(memoryEntryMatchesScope(task1, "task", " t1 "), true);
  assert.equal(memoryEntryMatchesScope(task2, "task", "t1"), false);
  assert.equal(memoryEntryMatchesScope(task1, "project", "p1"), false);
  assert.equal(memoryEntryMatchesScope(global, "project", "p1"), false);
  assert.equal(memoryEntryMatchesScope(global, "global", ""), true);

  const raw = [
    { entry: task2, score: 0.99 },
    { entry: { ...task1 }, score: 0.9 },
    { entry: project, score: 0.98 },
    { entry: global, score: 0.97 },
    { score: 0.96 },
    { entry: { ...task1Second }, score: 0.8 },
  ];
  const taskFiltered = filterMemorySearchResults(raw, "task", "t1");
  assert.deepEqual(taskFiltered.map((r) => r.entry?.key), ["a", "a2"]);
  assert.ok(taskFiltered.every((r) => r.entry?.keyScope === "task" && r.entry?.keyTaskId === "t1"));
  assert.deepEqual(
    filterMemorySearchResults(raw, "project", "p1").map((r) => r.entry?.key),
    ["c"],
  );
  assert.deepEqual(
    filterMemorySearchResults(raw, "global", "").map((r) => r.entry?.key),
    ["d"],
  );

  const manyTaskHits = Array.from({ length: 10 }, (_, index) => ({
    entry: { ...task1, key: `hit-${index}` },
    score: 1 - index / 100,
  }));
  assert.equal(filterMemorySearchResults(manyTaskHits, "task", "t1").length, memory.MEMORY_VISIBLE_RESULTS);
});

test("task search sends the backend task filter and buckets never cross scopes", () => {
  const { buildMemorySearchFields, MEMORY_VISIBLE_RESULTS } = memory;
  assert.deepEqual(buildMemorySearchFields("task", " t1 ", "needle"), {
    query: "needle",
    scopeType: "task",
    projectId: "",
    taskId: "t1",
    maxResults: MEMORY_VISIBLE_RESULTS,
    minScore: 0,
  });
  assert.deepEqual(buildMemorySearchFields("project", " p1 ", "needle"), {
    query: "needle",
    scopeType: "project",
    projectId: "p1",
    taskId: "",
    maxResults: MEMORY_VISIBLE_RESULTS,
    minScore: 0,
  });
  assert.deepEqual(buildMemorySearchFields("global", "", "needle"), {
    query: "needle",
    scopeType: "global",
    projectId: "",
    taskId: "",
    maxResults: MEMORY_VISIBLE_RESULTS,
    minScore: 0,
  });
});

test("content-type builders send the existing proto fields for reference/code/diff", () => {
  const { buildMemoryContentFields } = memory;
  const reference = buildMemoryContentFields({
    contentType: "reference",
    content: "ignored body",
    referenceUri: " https://docs.example/guide ",
    referenceDescription: " Release guide ",
    language: "",
    filePath: "",
  });
  assert.deepEqual(reference, {
    ok: true,
    fields: { content: "", uri: "https://docs.example/guide", description: "Release guide" },
  });
  assert.equal(reference.ok && "content" in reference.fields && reference.fields.content, "");

  assert.deepEqual(buildMemoryContentFields({
    contentType: "reference",
    content: "ignored",
    referenceUri: "   ",
    referenceDescription: "missing uri",
    language: "",
    filePath: "",
  }), { ok: false, error: "请填写引用 URI" });

  const code = buildMemoryContentFields({
    contentType: "code",
    content: "fn main() {}",
    referenceUri: "",
    referenceDescription: "",
    language: " rust ",
    filePath: "",
  });
  assert.deepEqual(code, { ok: true, fields: { content: "fn main() {}", language: "rust" } });

  const diff = buildMemoryContentFields({
    contentType: "diff",
    content: "+let x = 1;",
    referenceUri: "",
    referenceDescription: "",
    language: "ignored",
    filePath: " src/a.ts ",
  });
  assert.deepEqual(diff, { ok: true, fields: { content: "+let x = 1;", filePath: "src/a.ts" } });

  assert.deepEqual(buildMemoryContentFields({
    contentType: "text",
    content: "   ",
    referenceUri: "",
    referenceDescription: "",
    language: "",
    filePath: "",
  }), { ok: false, error: "请填写记忆内容" });
});

test("copy text uses reference description/URI when content is empty and SSR remains usable", () => {
  const { memoryEntryCopyText, MemoryPanel } = memory;
  assert.equal(memoryEntryCopyText(entry({ contentType: "reference", content: "", description: "Docs", uri: "https://x" })), "Docs\nhttps://x");
  const html = renderToStaticMarkup(React.createElement(MemoryPanel, { grpcState: "connected" }));
  assert.match(html, /分层记忆/);
  assert.match(html, /aria-label="记忆内容"/);
  assert.match(html, /aria-label="记忆 Key"/);
  assert.doesNotMatch(html, /No results found/);
});
