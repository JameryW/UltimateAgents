/**
 * File Browser API — migrated from REST to gRPC-Web.
 *
 * All dashboard data now goes through gRPC-Web (EngineService).
 * This module provides thin wrappers for the File Browser panel.
 */

import { createClient } from "@connectrpc/connect";
import { EngineService } from "@/grpc/engine_pb";
import {
  ListReposRequestSchema,
  ListDirRequestSchema,
  GetFileRequestSchema,
  IndexRepoRequestSchema,
  RemoveIndexRequestSchema,
  GetIndexStateRequestSchema,
} from "@/grpc/engine_pb";
import { create } from "@bufbuild/protobuf";
import { getSharedTransport } from "@/hooks/useGrpcWeb";

import type { RepoInfo, DirEntry, FileContent } from "@/types/dashboard";

export const REPO_RPC_TIMEOUT_MS = 30_000;

export interface RepoRequestOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

export class RepoRequestTimeoutError extends Error {
  readonly what: string;
  readonly timeoutMs: number;

  constructor(what: string, timeoutMs: number) {
    const duration = timeoutMs < 1000 ? `${timeoutMs}ms` : `${Math.round(timeoutMs / 1000)}s`;
    super(`${what} timed out after ${duration}`);
    this.name = "RepoRequestTimeoutError";
    this.what = what;
    this.timeoutMs = timeoutMs;
  }
}

function abortReason(reason: unknown, what: string): Error {
  if (reason instanceof Error) return reason;
  return new DOMException(`${what} cancelled`, "AbortError");
}

/**
 * Bound a repository gRPC-Web call with a deadline and an optional parent
 * AbortSignal. The native Connect signal is what actually cancels the RPC;
 * the raced abort promise guarantees the UI cannot stay "Loading..." forever
 * even if a transport ignores the signal.
 */
export async function withRepoDeadline<T>(
  operation: (signal: AbortSignal) => Promise<T>,
  options: RepoRequestOptions = {},
  what = "repository request",
): Promise<T> {
  const timeoutMs = typeof options.timeoutMs === "number" && options.timeoutMs > 0
    ? options.timeoutMs
    : REPO_RPC_TIMEOUT_MS;
  const parent = options.signal;
  if (parent?.aborted) throw abortReason(parent.reason, what);

  const controller = new AbortController();
  let rejectOnAbort: ((reason: unknown) => void) | undefined;
  const aborted = new Promise<never>((_, reject) => {
    rejectOnAbort = reject;
  });
  const onParentAbort = () => {
    const reason = abortReason(parent?.reason, what);
    controller.abort(reason);
    rejectOnAbort?.(reason);
  };
  parent?.addEventListener("abort", onParentAbort, { once: true });
  const timer = setTimeout(() => {
    const error = new RepoRequestTimeoutError(what, timeoutMs);
    controller.abort(error);
    rejectOnAbort?.(error);
  }, timeoutMs);

  try {
    return await Promise.race([operation(controller.signal), aborted]);
  } finally {
    clearTimeout(timer);
    parent?.removeEventListener("abort", onParentAbort);
  }
}

export interface IndexRepoRequestFields {
  repoId: string;
  remoteUrl: string;
  defaultBranch: string;
  forceFull: boolean;
  localPath?: string;
}

/**
 * Build the optional-field-safe IndexRepo request. An unknown/blank local path
 * must be omitted: proto3 optional presence distinguishes "not supplied" from
 * `Some("")`, and the gateway persists the latter over the real repo path.
 */
export function buildIndexRepoRequest(args: {
  repoId: string;
  localPath?: string | null;
  remoteUrl?: string | null;
  defaultBranch?: string | null;
  forceFull?: boolean;
}): IndexRepoRequestFields {
  const fields: IndexRepoRequestFields = {
    repoId: args.repoId,
    remoteUrl: args.remoteUrl ?? "",
    defaultBranch: args.defaultBranch ?? "main",
    forceFull: args.forceFull ?? false,
  };
  if (typeof args.localPath === "string" && args.localPath.trim().length > 0) {
    fields.localPath = args.localPath;
  }
  return fields;
}

// ── File Browser API (gRPC-Web) ────────────────────────────

export async function getRepos(options: RepoRequestOptions = {}): Promise<{ repos: RepoInfo[] }> {
  const transport = getSharedTransport();
  const client = createClient(EngineService, transport);
  const req = create(ListReposRequestSchema, {});
  const resp = await withRepoDeadline(
    (signal) => client.listRepos(req, { signal }),
    options,
    "listRepos",
  );
  return {
    repos: resp.repos.map((r) => ({
      repo_id: r.repoId,
      local_path: r.localPath?.trim() ? r.localPath : "",
      remote_url: r.remoteUrl ?? undefined,
      default_branch: r.defaultBranch ?? undefined,
      exists: r.indexed,
      indexed: r.indexed,
      files_count: Number(r.filesCount ?? 0),
      symbols_count: Number(r.symbolsCount ?? 0),
      chunks_count: Number(r.chunksCount ?? 0),
      last_indexed_sha: r.lastIndexedSha ?? undefined,
    })),
  };
}

export async function indexRepo(
  repoId: string,
  localPath: string | null | undefined,
  remoteUrl?: string,
  defaultBranch = "main",
  forceFull = false,
  options: RepoRequestOptions = {},
): Promise<{ repo_id: string; files_indexed: number }> {
  const transport = getSharedTransport();
  const client = createClient(EngineService, transport);
  const fields = buildIndexRepoRequest({
    repoId,
    localPath,
    remoteUrl,
    defaultBranch,
    forceFull,
  });
  const req = create(IndexRepoRequestSchema, fields);
  const resp = await withRepoDeadline(
    (signal) => client.indexRepo(req, { signal }),
    options,
    "indexRepo",
  );
  return {
    repo_id: resp.repoId,
    files_indexed: Number(resp.filesIndexed),
  };
}

export async function removeIndex(repoId: string, options: RepoRequestOptions = {}): Promise<void> {
  const transport = getSharedTransport();
  const client = createClient(EngineService, transport);
  const req = create(RemoveIndexRequestSchema, { repoId });
  await withRepoDeadline(
    (signal) => client.removeIndex(req, { signal }),
    options,
    "removeIndex",
  );
}

export async function getIndexState(
  repoId: string,
  options: RepoRequestOptions = {},
): Promise<RepoInfo | null> {
  const transport = getSharedTransport();
  const client = createClient(EngineService, transport);
  const req = create(GetIndexStateRequestSchema, { repoId });
  const resp = await withRepoDeadline(
    (signal) => client.getIndexState(req, { signal }),
    options,
    "getIndexState",
  );
  if (!resp.indexed) return null;
  return {
    repo_id: resp.repoId,
    local_path: resp.localPath ?? "",
    exists: true,
    indexed: resp.indexed,
    files_count: Number(resp.filesCount),
    symbols_count: Number(resp.symbolsCount),
    chunks_count: Number(resp.chunksCount),
    last_indexed_sha: resp.lastIndexedSha ?? undefined,
  };
}

export async function getRepoTree(
  repoId: string,
  path = "",
  options: RepoRequestOptions = {},
): Promise<{ entries: DirEntry[] }> {
  const transport = getSharedTransport();
  const client = createClient(EngineService, transport);
  const req = create(ListDirRequestSchema, { repoId, path });
  const resp = await withRepoDeadline(
    (signal) => client.listDir(req, { signal }),
    options,
    "listDir",
  );
  return {
    entries: resp.entries.map((e) => ({
      name: e.name,
      path: e.path,
      type: e.entryType === "directory" ? "directory" : "file",
      size: Number(e.size),
    })),
  };
}

export async function getRepoFile(
  repoId: string,
  path: string,
  options: RepoRequestOptions = {},
): Promise<FileContent> {
  const transport = getSharedTransport();
  const client = createClient(EngineService, transport);
  const req = create(GetFileRequestSchema, { repoId, path });
  const resp = await withRepoDeadline(
    (signal) => client.getFile(req, { signal }),
    options,
    "getFile",
  );
  return {
    repo_id: resp.repoId,
    path: resp.path,
    binary: resp.binary,
    size: Number(resp.size),
    content: resp.content ?? undefined,
    language: resp.language ?? undefined,
    truncated: resp.truncated,
    lines: resp.lines,
  };
}
