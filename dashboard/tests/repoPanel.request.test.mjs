import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { create } from "@bufbuild/protobuf";
import { createServer } from "./vite-test-server.mjs";

let vite;
let api;
let IndexRepoRequestSchema;
let RepoManagementPanel;

before(async () => {
  vite = await createServer({ server: { middlewareMode: true, hmr: false }, appType: "custom" });
  api = await vite.ssrLoadModule("/src/api/endpoints.ts");
  ({ IndexRepoRequestSchema } = await vite.ssrLoadModule("/src/grpc/engine_pb.ts"));
  ({ RepoManagementPanel } = await vite.ssrLoadModule("/src/components/panels/RepoManagementPanel.tsx"));
});

after(async () => {
  await vite?.close();
});

test("unknown or blank localPath is omitted from the index request", () => {
  const { buildIndexRepoRequest } = api;
  for (const localPath of [undefined, null, "", "   ", "\t\n"]) {
    const fields = buildIndexRepoRequest({
      repoId: "repo-a",
      localPath,
      remoteUrl: "https://example.invalid/repo.git",
      defaultBranch: "develop",
      forceFull: true,
    });
    assert.equal("localPath" in fields, false, `localPath should be absent for ${JSON.stringify(localPath)}`);
    const request = create(IndexRepoRequestSchema, fields);
    assert.equal(request.localPath, undefined);
    assert.equal(request.repoId, "repo-a");
    assert.equal(request.remoteUrl, "https://example.invalid/repo.git");
    assert.equal(request.defaultBranch, "develop");
    assert.equal(request.forceFull, true);
  }
});

test("a real localPath and request defaults are preserved", () => {
  const { buildIndexRepoRequest } = api;
  const fields = buildIndexRepoRequest({
    repoId: "repo-b",
    localPath: "C:\\work\\repo with space",
  });
  assert.deepEqual(fields, {
    repoId: "repo-b",
    remoteUrl: "",
    defaultBranch: "main",
    forceFull: false,
    localPath: "C:\\work\\repo with space",
  });
  const request = create(IndexRepoRequestSchema, fields);
  assert.equal(request.localPath, "C:\\work\\repo with space");
  assert.equal(request.defaultBranch, "main");
  assert.equal(request.remoteUrl, "");
});

test("RepoManagementPanel still renders its loading shell without a repo path", () => {
  const html = renderToStaticMarkup(React.createElement(RepoManagementPanel));
  assert.match(html, /Repositories/);
  assert.match(html, /Loading repositories/);
});
