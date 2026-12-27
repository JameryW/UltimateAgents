import { useState, useEffect, useCallback, useRef, memo } from "react";
// ponytail: common subset only (~37 langs) vs full 384-language bundle — saves ~350KB
import * as api from "@/api/endpoints";
import { Card, CardHeader, CardTitle } from "@/components/ui/card";
import type { RepoInfo, DirEntry, FileContent } from "@/types/dashboard";

/* eslint-disable react-refresh/only-export-components -- exported pure target resolver is unit-tested */

/** Format bytes to human-readable. */
function fmtSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

export interface FileBrowserNavigateEvent {
  repoId: string;
  path: string;
  line?: number;
}

interface FileBrowserProps {
  /** Initial navigation (from SearchPanel/OutputFiles click). */
  initialNav?: FileBrowserNavigateEvent | null;
  onNavConsumed?: () => void;
  stale?: boolean;
}

export type RepoOpenTarget =
  | { kind: "file"; path: string; data: FileContent }
  | { kind: "directory"; path: string; data: { entries: DirEntry[] } };

export class RepoOpenTargetError extends Error {
  readonly path: string;
  readonly fileError: unknown;
  readonly directoryError: unknown;

  constructor(path: string, fileError: unknown, directoryError: unknown) {
    super(`Unable to open "${path}" as a file or directory`);
    this.name = "RepoOpenTargetError";
    this.path = path;
    this.fileError = fileError;
    this.directoryError = directoryError;
  }
}

/**
 * Open a repo-relative path supplied by Search/TaskDetail (no entry type).
 * Try a file first, then fall back to a directory; a real extensionless file
 * succeeds immediately and a dotted directory still resolves on the fallback.
 */
export async function resolveRepoPathTarget(
  path: string,
  loaders: {
    loadFile: (path: string) => Promise<FileContent>;
    loadDirectory: (path: string) => Promise<{ entries: DirEntry[] }>;
  },
  shouldFallback: (error: unknown) => boolean = () => true,
): Promise<RepoOpenTarget> {
  const explicitDirectory = path.endsWith("/");
  const normalized = path.replace(/\/+$/, "");
  if (!normalized || explicitDirectory) {
    return { kind: "directory", path: normalized, data: await loaders.loadDirectory(normalized) };
  }
  try {
    return { kind: "file", path: normalized, data: await loaders.loadFile(normalized) };
  } catch (fileError) {
    if (!shouldFallback(fileError)) throw fileError;
    try {
      return {
        kind: "directory",
        path: normalized,
        data: await loaders.loadDirectory(normalized),
      };
    } catch (directoryError) {
      throw new RepoOpenTargetError(path, fileError, directoryError);
    }
  }
}

function repoErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function openFallbackAllowed(error: unknown): boolean {
  if (error instanceof api.RepoRequestTimeoutError) return false;
  return !(error instanceof DOMException && error.name === "AbortError");
}

export const FileBrowser = memo(function FileBrowser({ initialNav, onNavConsumed, stale = false }: FileBrowserProps) {
  const [repos, setRepos] = useState<RepoInfo[]>([]);
  const [selectedRepo, setSelectedRepo] = useState<string>("");
  const [currentPath, setCurrentPath] = useState("");
  const [entries, setEntries] = useState<DirEntry[]>([]);
  const [fileContent, setFileContent] = useState<FileContent | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [highlightLine, setHighlightLine] = useState<number | null>(null);
  const codeBlockRef = useRef<HTMLDivElement>(null);
  const lineRef = useRef<HTMLSpanElement>(null);
  // ponytail: #8 - cross-repo navigation race guards.
  // navDrivenRepoChangeRef: suppress the [selectedRepo] root-dir autoload when
  //   the repo changed because an external nav (initialNav) set it - that nav
  //   already loads the target file/dir, and the autoload would race+clobber it.
  // loadSeqRef: latest-load-wins. Each load stamps a seq; stale resolutions
  //   (superseded by a newer click/nav) are ignored so they can't overwrite the
  //   newest view.
  const navDrivenRepoChangeRef = useRef(false);
  const loadSeqRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);

  // Load repos on mount
  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    api.getRepos({ signal: controller.signal }).then((data) => {
      if (!active) return;
      setRepos(data.repos);
      // Functional update: an external initialNav may already have selected a
      // repo while ListRepos was in flight. Never clobber that choice with the
      // first repo from a stale mount-time closure.
      setSelectedRepo((previous) => previous || data.repos[0]?.repo_id || "");
      if (data.repos.length === 0) {
        setLoading(false);
      }
    }).catch((err) => {
      if (!active || controller.signal.aborted) return;
      setError(`Failed to load repositories: ${repoErrorMessage(err)}`);
      setLoading(false);
    });
    return () => {
      active = false;
      controller.abort();
    };
  }, []);

  // Cancel the outstanding upload/file/directory RPC when the panel closes.
  useEffect(() => () => {
    abortRef.current?.abort();
  }, []);

  // Load directory when repo or path changes
  const loadDirectory = useCallback(async (repoId: string, path: string) => {
    if (!repoId) return;
    const seq = ++loadSeqRef.current;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setLoading(true);
    setError("");
    setEntries([]);
    setFileContent(null);
    setHighlightLine(null);
    try {
      const data = await api.getRepoTree(repoId, path, { signal: controller.signal });
      if (seq !== loadSeqRef.current || controller.signal.aborted) return; // superseded
      setEntries(data.entries);
      setCurrentPath(path);
    } catch (e) {
      if (seq !== loadSeqRef.current || controller.signal.aborted) return;
      setEntries([]);
      setFileContent(null);
      setError(repoErrorMessage(e));
    } finally {
      if (seq === loadSeqRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!selectedRepo) return;
    if (navDrivenRepoChangeRef.current) {
      // #8: repo changed because an external nav set it - that nav already
      // loads the target file/dir. Skip the root-dir autoload so it doesn't
      // race and clobber the navigated file with the new repo's root listing.
      navDrivenRepoChangeRef.current = false;
      return;
    }
    loadDirectory(selectedRepo, "");
  }, [selectedRepo, loadDirectory]);

  // Load file content — useCallback for stable reference in initialNav effect
  const loadFile = useCallback(async (repoId: string, path: string, line?: number) => {
    const seq = ++loadSeqRef.current;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setLoading(true);
    setError("");
    setEntries([]);
    setFileContent(null);
    setHighlightLine(line ?? null);
    try {
      const data = await api.getRepoFile(repoId, path, { signal: controller.signal });
      if (seq !== loadSeqRef.current || controller.signal.aborted) return; // superseded
      setFileContent(data);
      setEntries([]);
      setCurrentPath(data.path.includes("/")
        ? data.path.substring(0, data.path.lastIndexOf("/"))
        : "");
    } catch (e) {
      if (seq !== loadSeqRef.current || controller.signal.aborted) return;
      setEntries([]);
      setFileContent(null);
      setError(repoErrorMessage(e));
    } finally {
      if (seq === loadSeqRef.current) setLoading(false);
    }
  }, []);

  // External links have no entry type. Try file, then directory, without guessing by dot.
  const loadTarget = useCallback(async (repoId: string, path: string, line?: number) => {
    const seq = ++loadSeqRef.current;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setLoading(true);
    setError("");
    setEntries([]);
    setFileContent(null);
    setHighlightLine(line ?? null);
    try {
      const target = await resolveRepoPathTarget(
        path,
        {
          loadFile: (targetPath) => api.getRepoFile(repoId, targetPath, { signal: controller.signal }),
          loadDirectory: (targetPath) => api.getRepoTree(repoId, targetPath, { signal: controller.signal }),
        },
        openFallbackAllowed,
      );
      if (seq !== loadSeqRef.current || controller.signal.aborted) return;
      if (target.kind === "file") {
        setFileContent(target.data);
        setEntries([]);
        setHighlightLine(line ?? null);
        setCurrentPath(target.data.path.includes("/")
          ? target.data.path.substring(0, target.data.path.lastIndexOf("/"))
          : "");
      } else {
        setEntries(target.data.entries);
        setCurrentPath(target.path);
        setHighlightLine(null);
      }
    } catch (e) {
      if (seq !== loadSeqRef.current || controller.signal.aborted) return;
      setEntries([]);
      setFileContent(null);
      setError(repoErrorMessage(e));
    } finally {
      if (seq === loadSeqRef.current) setLoading(false);
    }
  }, []);

  // Handle initial navigation from external components
  useEffect(() => {
    if (!initialNav) return;
    if (initialNav.repoId !== selectedRepo) {
      // #8: mark this repo change as nav-driven so the [selectedRepo] effect
      // skips its root-dir autoload (which would race the nav's file/dir load
      // and clobber the navigated file).
      navDrivenRepoChangeRef.current = true;
      setSelectedRepo(initialNav.repoId);
    }
    void loadTarget(initialNav.repoId, initialNav.path, initialNav.line);
    onNavConsumed?.();
  }, [initialNav, selectedRepo, loadTarget, onNavConsumed]);

  // Apply highlight.js to the entire code block after file content loads.
  // The highlighter is dynamically imported, so its grammars stay out of the
  // dashboard bundle until a file is actually opened. Highlighting is optional
  // polish: a failed import still renders the plain code block.
  // ponytail: highlight the parent <code> block wrapping all lines, not individual <code> per line
  useEffect(() => {
    const codeEl = fileContent?.content ? codeBlockRef.current?.querySelector("code") ?? null : null;
    if (codeEl) {
      let cancelled = false;
      void (async () => {
        try {
          const { default: hljs } = await import("highlight.js/lib/common");
          if (cancelled) return;
          codeEl.removeAttribute("data-highlighted");
          hljs.highlightElement(codeEl);
        } catch {
          // Keep the unhighlighted text; highlighting is decorative.
        }
      })();
      return () => {
        cancelled = true;
      };
    }
    if (highlightLine && lineRef.current) {
      lineRef.current.scrollIntoView({ behavior: "smooth", block: "nearest", inline: "nearest" });
    }
    return undefined;
  }, [fileContent, highlightLine]);

  // Breadcrumb segments
  const pathParts = currentPath ? currentPath.split("/") : [];
  const breadcrumbs = [{ label: "root", path: "" }, ...pathParts.map((p, i) => ({
    label: p,
    path: pathParts.slice(0, i + 1).join("/"),
  }))];

  const navigateTo = (path: string) => {
    loadDirectory(selectedRepo, path);
  };

  const onBreadcrumb = (path: string) => {
    navigateTo(path);
  };

  const onFileClick = (entry: DirEntry) => {
    if (entry.type === "directory") {
      navigateTo(entry.path);
    } else {
      loadFile(selectedRepo, entry.path);
    }
  };

  const backToDirectory = () => {
    if (fileContent) {
      const dirPath = fileContent.path.includes("/")
        ? fileContent.path.substring(0, fileContent.path.lastIndexOf("/"))
        : "";
      setFileContent(null);
      setHighlightLine(null);
      loadDirectory(selectedRepo, dirPath);
    }
  };

  // Split content into lines for line-numbered display
  const contentLines = fileContent?.content?.split("\n") ?? [];

  // Repo selector
  const repoSelector = (
    <div className="flex items-center gap-2 mb-2">
      <label className="text-xs text-[var(--text-muted)]">Repo:</label>
      <select
        aria-label="仓库"
        value={selectedRepo}
        onChange={(e) => {
          setSelectedRepo(e.target.value);
          setFileContent(null);
          setEntries([]);
          setHighlightLine(null);
          setError("");
        }}
        className="bg-[var(--bg-primary)] border border-[var(--border-color)] rounded-md px-3 py-2 text-sm text-[var(--text-primary)] focus:border-blue-500 focus:outline-none"
      >
        {repos.map((r) => (
          <option key={r.repo_id} value={r.repo_id}>{r.repo_id}</option>
        ))}
      </select>
    </div>
  );

  // Breadcrumb nav
  const breadcrumbNav = !fileContent && (
    <div className="flex items-center gap-1 flex-wrap text-xs mb-2">
      {breadcrumbs.map((bc, i) => (
        <span key={bc.path + i} className="flex items-center gap-1">
          {i > 0 && <span className="text-[var(--text-muted)]">/</span>}
          <button
            onClick={() => onBreadcrumb(bc.path)}
            className="text-blue-400 hover:text-blue-300 hover:underline"
          >
            {bc.label}
          </button>
        </span>
      ))}
    </div>
  );

  // File content view
  if (fileContent) {
    return (
      <Card stale={stale}>
        <CardHeader>
          <CardTitle>File Browser</CardTitle>
        </CardHeader>
        {repoSelector}
        <div className="flex items-center gap-2 mb-2">
          <button
            onClick={backToDirectory}
            className="text-xs text-blue-400 hover:text-blue-300"
          >
            &larr; Back
          </button>
          <span className="text-xs font-mono text-[var(--text-secondary)] truncate" title={fileContent.path}>
            {fileContent.path}
          </span>
          <span className="text-xs text-[var(--text-muted)]">
            {fmtSize(fileContent.size)} &middot; {fileContent.lines} lines
          </span>
          {fileContent.truncated && (
            <span className="text-xs text-yellow-400">&#9888; truncated</span>
          )}
        </div>
        {error && <p role="alert" className="text-xs text-red-400 mb-2">{error}</p>}
        {fileContent.binary ? (
          <div className="text-xs text-[var(--text-muted)] py-4 text-center">
            Binary file ({fmtSize(fileContent.size)})
          </div>
        ) : (
          <div ref={codeBlockRef} className="terminal-file-code-wrap">
            {/* Line numbers live in their own gutter: highlight.js rewrites the
                <code> content, so it must stay a single text block to keep the
                newlines it highlights. */}
            <div className="terminal-file-code-gutter" aria-hidden="true">
              {contentLines.map((_, i) => {
                const lineNum = i + 1;
                return (
                  <span
                    key={lineNum}
                    ref={lineNum === highlightLine ? lineRef : undefined}
                    className={lineNum === highlightLine ? "is-hit" : undefined}
                  >
                    {lineNum}
                  </span>
                );
              })}
            </div>
            <pre className={`m-0 p-0 bg-transparent ${fileContent.language ? `language-${fileContent.language}` : ""}`}>
              <code className={fileContent.language ? `language-${fileContent.language}` : ""}>
                {contentLines.join("\n")}
              </code>
            </pre>
          </div>
        )}
      </Card>
    );
  }

  // Directory listing view
  return (
    <Card stale={stale}>
      <CardHeader>
        <CardTitle>File Browser</CardTitle>
      </CardHeader>
      {repoSelector}
      {breadcrumbNav}
      {error ? (
        <p role="alert" className="text-xs text-red-400 mb-2">{error}</p>
      ) : loading ? (
        <div className="text-xs text-[var(--text-muted)] py-4 text-center animate-pulse">Loading...</div>
      ) : repos.length === 0 ? (
        <div className="text-xs text-[var(--text-muted)] py-4 text-center">No repositories available</div>
      ) : entries.length === 0 ? (
        <div className="text-xs text-[var(--text-muted)] py-4 text-center">Empty directory</div>
      ) : (
        <div className="overflow-auto max-h-[400px] border border-[var(--border-color)] rounded">
          {entries.map((entry) => (
            <button
              key={entry.path}
              onClick={() => onFileClick(entry)}
              className="w-full flex items-center gap-2 px-3 py-1.5 text-xs hover:bg-[var(--bg-surface-alt)] transition-colors text-left border-b border-[var(--border-color)] last:border-b-0"
            >
              <span className="w-4 text-center">
                {entry.type === "directory" ? "📁" : "📄"}
              </span>
              <span className="font-mono text-[var(--text-primary)] truncate flex-1">
                {entry.name}
              </span>
              {entry.type === "file" && (
                <span className="text-[var(--text-muted)] text-[10px]">
                  {fmtSize(entry.size)}
                </span>
              )}
            </button>
          ))}
        </div>
      )}
    </Card>
  );
});
