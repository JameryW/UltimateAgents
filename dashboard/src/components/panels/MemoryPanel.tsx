import { useCallback, useRef, useState } from "react";
import { createClient } from "@connectrpc/connect";
import { create } from "@bufbuild/protobuf";
import {
  DeleteMemoryRequestSchema,
  EngineService,
  ReadMemoryRequestSchema,
  SearchMemoryRequestSchema,
  WriteMemoryRequestSchema,
  type MemoryEntryProto,
  type MemorySearchResultProto,
} from "@/grpc/engine_pb";
import { getSharedTransport, unaryWithTimeout, type GrpcConnectionState } from "@/hooks/useGrpcWeb";

/* eslint-disable react-refresh/only-export-components -- exported pure memory helpers are unit-tested */

type MemoryScope = "project" | "task" | "global";

const SCOPES: Array<{ id: MemoryScope; label: string }> = [
  { id: "project", label: "项目" },
  { id: "task", label: "任务" },
  { id: "global", label: "全局" },
];

const CONTENT_TYPES = ["text", "structured", "code", "diff", "reference"];

export const MEMORY_VISIBLE_RESULTS = 8;

export interface MemoryDeleteTarget {
  keyScope: string;
  taskId: string;
  projectId: string;
  key: string;
}

/** Snapshot the identity carried by the entry currently on screen. */
export function memoryEntryTarget(entry: MemoryEntryProto | null | undefined): MemoryDeleteTarget | null {
  if (!entry || !entry.key || !entry.keyScope) return null;
  return {
    keyScope: entry.keyScope,
    taskId: entry.keyScope === "task" ? entry.keyTaskId : "",
    projectId: entry.keyScope === "project" ? entry.keyProjectId : "",
    key: entry.key,
  };
}

export function memoryScopeLabel(entry: MemoryEntryProto | null | undefined): string {
  if (!entry) return "未知作用域";
  const suffix = entry.key ? `/${entry.key}` : "";
  switch (entry.keyScope) {
    case "task":
      return `task:${entry.keyTaskId || "?"}${suffix}`;
    case "project":
      return `project:${entry.keyProjectId || "?"}${suffix}`;
    case "global":
      return `global${suffix}`;
    default:
      return `${entry.keyScope || "未知作用域"}${suffix}`;
  }
}

export function memoryEntryMatchesScope(
  entry: MemoryEntryProto,
  scope: MemoryScope,
  scopeId: string,
): boolean {
  const id = scopeId.trim();
  if (scope === "global") return entry.keyScope === "global";
  if (!id) return false;
  if (scope === "task") return entry.keyScope === "task" && entry.keyTaskId === id;
  return entry.keyScope === "project" && entry.keyProjectId === id;
}

export interface MemorySearchFields {
  query: string;
  scopeType: string;
  projectId: string;
  taskId: string;
  maxResults: number;
  minScore: number;
}

export function buildMemorySearchFields(
  scope: MemoryScope,
  scopeId: string,
  query: string,
): MemorySearchFields {
  return {
    query,
    scopeType: scope,
    projectId: scope === "project" ? scopeId.trim() : "",
    taskId: scope === "task" ? scopeId.trim() : "",
    maxResults: MEMORY_VISIBLE_RESULTS,
    minScore: 0,
  };
}

export function filterMemorySearchResults(
  results: readonly MemorySearchResultProto[],
  scope: MemoryScope,
  scopeId: string,
): MemorySearchResultProto[] {
  return results
    .filter((result) => result.entry != null && memoryEntryMatchesScope(result.entry, scope, scopeId))
    .slice(0, MEMORY_VISIBLE_RESULTS);
}

export interface MemoryContentDraft {
  contentType: string;
  content: string;
  referenceUri: string;
  referenceDescription: string;
  language: string;
  filePath: string;
}

export interface MemoryContentFields {
  content: string;
  uri?: string;
  description?: string;
  language?: string;
  filePath?: string;
}

/** Map the editor fields onto the type-specific fields of WriteMemoryRequest. */
export function buildMemoryContentFields(
  draft: MemoryContentDraft,
): { ok: true; fields: MemoryContentFields } | { ok: false; error: string } {
  if (draft.contentType === "reference") {
    const uri = draft.referenceUri.trim();
    if (!uri) return { ok: false, error: "请填写引用 URI" };
    const description = draft.referenceDescription.trim();
    return {
      ok: true,
      fields: {
        // The gateway ignores `content` for references and stores these two.
        content: "",
        uri,
        ...(description ? { description } : {}),
      },
    };
  }
  if (!draft.content.trim()) return { ok: false, error: "请填写记忆内容" };
  const fields: MemoryContentFields = { content: draft.content };
  if (draft.contentType === "code") {
    const language = draft.language.trim();
    if (language) fields.language = language;
  }
  if (draft.contentType === "diff") {
    const filePath = draft.filePath.trim();
    if (filePath) fields.filePath = filePath;
  }
  return { ok: true, fields };
}

export function memoryEntryCopyText(entry: MemoryEntryProto): string {
  if (entry.content) return entry.content;
  if (entry.contentType === "reference") {
    return [entry.description, entry.uri].filter(Boolean).join("\n");
  }
  return "";
}

function formatTime(value: bigint | undefined): string {
  if (!value) return "—";
  const ms = Number(value) > 1e12 ? Number(value) : Number(value) * 1000;
  return new Date(ms).toLocaleString();
}

function scopeIds(scope: MemoryScope, scopeId: string): { taskId: string; projectId: string } {
  return {
    taskId: scope === "task" ? scopeId.trim() : "",
    projectId: scope === "project" ? scopeId.trim() : "",
  };
}

/**
 * Memory surface backed by the gateway's EngineService ReadMemory / WriteMemory /
 * SearchMemory RPCs (the same contract the Python worker uses). Supports the
 * project / task / global key scopes and the five memory content types.
 */
export function MemoryPanel({
  grpcState,
  stale = false,
  variant = "terminal",
}: {
  grpcState: GrpcConnectionState;
  stale?: boolean;
  variant?: "default" | "terminal";
}) {
  const [scope, setScope] = useState<MemoryScope>("project");
  const [scopeId, setScopeId] = useState("");
  const [keyName, setKeyName] = useState("convention");
  const [contentType, setContentType] = useState("text");
  const [content, setContent] = useState("");
  const [referenceUri, setReferenceUri] = useState("");
  const [referenceDescription, setReferenceDescription] = useState("");
  const [language, setLanguage] = useState("");
  const [filePath, setFilePath] = useState("");
  const [importance, setImportance] = useState("0.8");
  const [tags, setTags] = useState("");
  const [busy, setBusy] = useState<"read" | "write" | "search" | null>(null);
  const [entry, setEntry] = useState<MemoryEntryProto | null>(null);
  const [results, setResults] = useState<MemorySearchResultProto[]>([]);
  const [message, setMessage] = useState<{ tone: "ok" | "warn"; text: string } | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const lookupRevisionRef = useRef(0);

  const terminal = variant === "terminal";
  const disconnected = grpcState !== "connected" || stale;

  /** Any target-field edit invalidates the displayed snapshot and pending lookups. */
  const clearLookupView = useCallback(() => {
    lookupRevisionRef.current += 1;
    setEntry(null);
    setResults([]);
    setConfirmDelete(false);
    setMessage(null);
    setBusy(null);
  }, []);

  const run = useCallback(
    async (kind: "read" | "write" | "search") => {
      if (disconnected) {
        setMessage({ tone: "warn", text: "gRPC 未连接，无法访问记忆服务" });
        return;
      }
      if (kind !== "search" && !keyName.trim()) {
        setMessage({ tone: "warn", text: "请填写记忆 Key" });
        return;
      }
      if (scope !== "global" && !scopeId.trim()) {
        setMessage({ tone: "warn", text: scope === "task" ? "请填写 task id" : "请填写 project id" });
        return;
      }
      const ids = scopeIds(scope, scopeId);
      let writeFields: MemoryContentFields | null = null;
      if (kind === "write") {
        const built = buildMemoryContentFields({
          contentType,
          content,
          referenceUri,
          referenceDescription,
          language,
          filePath,
        });
        if (!built.ok) {
          setMessage({ tone: "warn", text: built.error });
          return;
        }
        writeFields = built.fields;
      }
      let query = "";
      if (kind === "search") {
        const body = contentType === "reference"
          ? (referenceDescription.trim() || referenceUri.trim())
          : content.trim();
        query = keyName.trim() || body;
        if (!query) {
          setMessage({ tone: "warn", text: "请填写搜索关键词" });
          return;
        }
      }
      const requestId = ++lookupRevisionRef.current;
      setBusy(kind);
      setMessage(null);
      setConfirmDelete(false);
      try {
        const client = createClient(EngineService, getSharedTransport());
        if (kind === "write") {
          if (!writeFields) return;
          const req = create(WriteMemoryRequestSchema, {
            keyScope: scope,
            ...ids,
            key: keyName.trim(),
            contentType,
            ...writeFields,
            sourceAgent: "dashboard",
            importance: Number.isFinite(Number(importance)) ? Math.min(Math.max(Number(importance), 0), 1) : 0.5,
            tags: tags.split(/[,，\s]+/).filter(Boolean),
          });
          const resp = await unaryWithTimeout((signal) => client.writeMemory(req, { signal }), "writeMemory");
          if (requestId !== lookupRevisionRef.current) return;
          setEntry(resp.entry ?? null);
          setResults([]);
          setMessage({
            tone: "ok",
            text: `已写入 ${resp.entry ? memoryScopeLabel(resp.entry) : `${scope}/${keyName.trim()}`}`,
          });
          return;
        }
        if (kind === "read") {
          const req = create(ReadMemoryRequestSchema, {
            keyScope: scope,
            ...ids,
            key: keyName.trim(),
            includeSemantic: false,
          });
          const resp = await unaryWithTimeout((signal) => client.readMemory(req, { signal }), "readMemory");
          if (requestId !== lookupRevisionRef.current) return;
          setEntry(resp.entry ?? null);
          setResults([]);
          setMessage(
            resp.entry
              ? { tone: "ok", text: `读取 ${scope}/${keyName.trim()}` }
              : { tone: "warn", text: `未找到 ${scope}/${keyName.trim()}` },
          );
          return;
        }
        const req = create(SearchMemoryRequestSchema, {
          ...buildMemorySearchFields(scope, scopeId, query),
        });
        const resp = await unaryWithTimeout((signal) => client.searchMemory(req, { signal }), "searchMemory");
        if (requestId !== lookupRevisionRef.current) return;
        const matched = filterMemorySearchResults(resp.results ?? [], scope, scopeId);
        setResults(matched);
        setEntry(null);
        setMessage({ tone: "ok", text: `语义搜索「${query}」· ${matched.length} 条` });
      } catch (error) {
        if (requestId !== lookupRevisionRef.current) return;
        setMessage({ tone: "warn", text: `请求失败：${String(error).slice(0, 140)}` });
      } finally {
        if (requestId === lookupRevisionRef.current) setBusy(null);
      }
    },
    [
      content,
      contentType,
      disconnected,
      filePath,
      importance,
      keyName,
      language,
      referenceDescription,
      referenceUri,
      scope,
      scopeId,
      tags,
    ],
  );

  const removeEntry = useCallback(async () => {
    if (!entry) {
      setConfirmDelete(false);
      return;
    }
    const target = memoryEntryTarget(entry);
    if (!target) {
      setMessage({ tone: "warn", text: "记忆条目缺少可用的 Key 信息，无法删除" });
      setConfirmDelete(false);
      return;
    }
    if (disconnected) {
      setMessage({ tone: "warn", text: "gRPC 未连接，无法删除记忆" });
      return;
    }
    const requestId = ++lookupRevisionRef.current;
    setBusy("read");
    setMessage(null);
    try {
      const client = createClient(EngineService, getSharedTransport());
      // Delete exactly what is displayed, never whatever the form happens to say.
      const req = create(DeleteMemoryRequestSchema, target);
      await unaryWithTimeout((signal) => client.deleteMemory(req, { signal }), "deleteMemory");
      if (requestId !== lookupRevisionRef.current) return;
      setEntry(null);
      setResults([]);
      setConfirmDelete(false);
      setMessage({ tone: "ok", text: `已删除 ${memoryScopeLabel(entry)}` });
    } catch (error) {
      if (requestId !== lookupRevisionRef.current) return;
      setMessage({ tone: "warn", text: `删除失败：${String(error).slice(0, 140)}` });
    } finally {
      if (requestId === lookupRevisionRef.current) {
        setBusy(null);
        setConfirmDelete(false);
      }
    }
  }, [disconnected, entry]);

  const copyEntry = useCallback(async () => {
    if (!entry) return;
    try {
      await navigator.clipboard.writeText(memoryEntryCopyText(entry));
      setMessage({ tone: "ok", text: "已复制记忆内容" });
    } catch {
      setMessage({ tone: "warn", text: "当前环境不允许写剪贴板" });
    }
  }, [entry]);

  const displayedTarget = memoryEntryTarget(entry);

  return (
    <div className={terminal ? "terminal-memory-panel" : "space-y-3"}>
      <div className="terminal-memory-head">
        <strong>分层记忆</strong>
        <small>
          {disconnected ? "gRPC 未连接" : `engine · ${grpcState}`} · Read / Write / SearchMemory
        </small>
      </div>

      <div className="terminal-memory-chips" role="group" aria-label="记忆作用域">
        {SCOPES.map((item) => (
          <button
            key={item.id}
            type="button"
            className={scope === item.id ? "is-active" : undefined}
            aria-pressed={scope === item.id}
            onClick={() => {
              setScope(item.id);
              clearLookupView();
            }}
          >
            {item.label}
          </button>
        ))}
      </div>

      <div className="terminal-memory-grid">
        <label>
          <span>{scope === "task" ? "task id" : scope === "project" ? "project id" : "全局作用域"}</span>
          <input
            value={scopeId}
            onChange={(event) => {
              setScopeId(event.target.value);
              clearLookupView();
            }}
            placeholder={scope === "task" ? "任务 UUID" : scope === "project" ? "Fixture" : "无需填写"}
            disabled={scope === "global"}
            aria-label="记忆作用域 ID"
          />
        </label>
        <label>
          <span>Key</span>
          <input
            value={keyName}
            onChange={(event) => {
              setKeyName(event.target.value);
              clearLookupView();
            }}
            placeholder="convention"
            aria-label="记忆 Key"
          />
        </label>
        <label>
          <span>类型</span>
          <select
            value={contentType}
            onChange={(event) => {
              setContentType(event.target.value);
              setConfirmDelete(false);
            }}
            aria-label="记忆类型"
          >
            {CONTENT_TYPES.map((type) => (
              <option key={type} value={type}>
                {type}
              </option>
            ))}
          </select>
        </label>
        <label>
          <span>重要度</span>
          <input
            type="number"
            min={0}
            max={1}
            step={0.1}
            value={importance}
            onChange={(event) => setImportance(event.target.value)}
            aria-label="记忆重要度"
          />
        </label>
      </div>

      {contentType === "reference" ? (
        <>
          <label className="terminal-memory-content">
            <span>引用 URI</span>
            <input
              value={referenceUri}
              onChange={(event) => setReferenceUri(event.target.value)}
              placeholder="https://… 或 repo://docs/…"
              aria-label="引用 URI"
            />
          </label>
          <label className="terminal-memory-content">
            <span>引用描述</span>
            <textarea
              value={referenceDescription}
              onChange={(event) => setReferenceDescription(event.target.value)}
              rows={2}
              placeholder="说明这个引用指向什么；读取/搜索时留空即可"
              aria-label="引用描述"
            />
          </label>
        </>
      ) : (
        <>
          {contentType === "code" && (
            <label className="terminal-memory-content">
              <span>代码语言</span>
              <input
                value={language}
                onChange={(event) => setLanguage(event.target.value)}
                placeholder="e.g. rust, typescript"
                aria-label="代码语言"
              />
            </label>
          )}
          {contentType === "diff" && (
            <label className="terminal-memory-content">
              <span>差异文件路径</span>
              <input
                value={filePath}
                onChange={(event) => setFilePath(event.target.value)}
                placeholder="src/example.ts"
                aria-label="差异文件路径"
              />
            </label>
          )}
          <label className="terminal-memory-content">
            <span>内容</span>
            <textarea
              value={content}
              onChange={(event) => setContent(event.target.value)}
              rows={4}
              placeholder="写入的记忆正文；读取/搜索时留空即可"
              aria-label="记忆内容"
            />
          </label>
        </>
      )}

      <div className="terminal-memory-actions">
        <label>
          <span>标签</span>
          <input
            value={tags}
            onChange={(event) => setTags(event.target.value)}
            placeholder="verify, decision"
            aria-label="记忆标签"
          />
        </label>
        <button type="button" onClick={() => void run("write")} disabled={busy !== null}>
          {busy === "write" ? "写入中…" : "写入"}
        </button>
        <button type="button" onClick={() => void run("read")} disabled={busy !== null}>
          {busy === "read" ? "读取中…" : "读取"}
        </button>
        <button type="button" onClick={() => void run("search")} disabled={busy !== null}>
          {busy === "search" ? "搜索中…" : "语义搜索"}
        </button>
      </div>

      {message && <div className={`terminal-memory-notice ${message.tone}`}>{message.text}</div>}

      {entry && (
        <article className="terminal-memory-entry" aria-label="记忆条目" data-testid="memory-entry">
          <header>
            <b>{entry.contentType || "text"}</b>
            <span data-testid="memory-entry-scope">{memoryScopeLabel(entry)}</span>
            <span>重要度 {entry.importance.toFixed(2)}</span>
            <span>{formatTime(entry.updatedAt || entry.createdAt)}</span>
            {entry.tags.length > 0 && <em>{entry.tags.join(" · ")}</em>}
          </header>
          {entry.contentType === "reference" && (entry.uri || entry.description) && (
            <dl className="terminal-memory-entry-fields" data-testid="memory-entry-reference">
              {entry.uri && (
                <>
                  <dt>URI</dt>
                  <dd>{entry.uri}</dd>
                </>
              )}
              {entry.description && (
                <>
                  <dt>描述</dt>
                  <dd>{entry.description}</dd>
                </>
              )}
            </dl>
          )}
          {entry.language && (
            <small data-testid="memory-entry-language">语言: {entry.language}</small>
          )}
          {entry.filePath && (
            <small data-testid="memory-entry-file-path">文件: {entry.filePath}</small>
          )}
          {entry.content ? (
            <pre>{entry.content}</pre>
          ) : entry.contentType === "reference" && (entry.uri || entry.description) ? null : (
            <p>（空）</p>
          )}
          <div className="terminal-memory-entry-actions">
            <button type="button" onClick={() => void copyEntry()}>复制内容</button>
            {displayedTarget && confirmDelete ? (
              <>
                <button type="button" className="is-danger" onClick={() => void removeEntry()} disabled={busy !== null}>
                  {busy === "read" ? "删除中…" : "确认删除"}
                </button>
                <button type="button" onClick={() => setConfirmDelete(false)}>取消</button>
              </>
            ) : displayedTarget ? (
              <button type="button" className="is-danger" onClick={() => setConfirmDelete(true)}>删除</button>
            ) : null}
            {entry.sourceAgent && <small>source: {entry.sourceAgent}</small>}
          </div>
        </article>
      )}

      {results.length > 0 && (
        <ul className="terminal-memory-results" aria-label="记忆搜索结果">
          {results.map((result, index) => {
            const resultEntry = result.entry;
            const hasReferenceFields = resultEntry?.contentType === "reference"
              && Boolean(resultEntry.uri || resultEntry.description);
            return (
              <li key={`${resultEntry?.id ?? index}-${index}`}>
                <header>
                  <b>{resultEntry?.contentType || "text"}</b>
                  <span data-testid="memory-result-scope">{memoryScopeLabel(resultEntry)}</span>
                  <span>score {result.score.toFixed(3)}</span>
                  {resultEntry?.tags.length ? <em>{resultEntry.tags.join(" · ")}</em> : null}
                </header>
                {hasReferenceFields && resultEntry && (
                  <dl className="terminal-memory-entry-fields" data-testid="memory-result-reference">
                    {resultEntry.uri && (
                      <>
                        <dt>URI</dt>
                        <dd>{resultEntry.uri}</dd>
                      </>
                    )}
                    {resultEntry.description && (
                      <>
                        <dt>描述</dt>
                        <dd>{resultEntry.description}</dd>
                      </>
                    )}
                  </dl>
                )}
                {resultEntry?.language && (
                  <small data-testid="memory-result-language">语言: {resultEntry.language}</small>
                )}
                {resultEntry?.filePath && (
                  <small data-testid="memory-result-file-path">文件: {resultEntry.filePath}</small>
                )}
                {resultEntry?.content ? (
                  <p>{resultEntry.content}</p>
                ) : hasReferenceFields ? null : (
                  <p>（空）</p>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
