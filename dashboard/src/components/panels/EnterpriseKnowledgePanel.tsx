import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import {
  enterpriseApi,
  enterpriseErrorMessage,
  splitTags,
  type EnterpriseMe,
  type KnowledgeEntryDetail,
  type KnowledgeEntrySummary,
  type KnowledgeOverview,
  type KnowledgeRevision,
  type KnowledgeSearchResult,
} from "@/lib/enterpriseApi";
import { compactDiffLines, diffLines, isDiffGap } from "@/lib/enterpriseDiff";

interface EntryFormState {
  project_id: string;
  title: string;
  summary: string;
  content: string;
  tags: string;
  change_note: string;
}

const EMPTY_FORM: EntryFormState = {
  project_id: "",
  title: "",
  summary: "",
  content: "",
  tags: "",
  change_note: "",
};

const STATUS_LABELS: Record<string, string> = {
  draft: "草稿",
  in_review: "评审中",
  approved: "已批准 · 待发布",
  rejected: "评审拒绝",
  published: "已发布",
  archived: "已归档",
};

const REVISION_STATUS_LABELS: Record<string, string> = {
  draft: "草稿",
  in_review: "评审中",
  approved: "已批准",
  rejected: "已拒绝",
  published: "已发布",
  superseded: "已被取代",
  retracted: "已撤回",
  cancelled: "已取消",
};

function statusTone(status: string): string {
  if (status === "published") return "is-ok";
  if (status === "in_review") return "is-review";
  if (status === "approved") return "is-scope";
  if (status === "rejected") return "is-danger";
  if (status === "archived") return "is-off";
  return "is-draft";
}

function formatTime(value: string | null | undefined): string {
  if (!value) return "—";
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return value;
  return new Date(parsed).toLocaleString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function formFromDetail(detail: KnowledgeEntryDetail): EntryFormState {
  return {
    project_id: detail.entry.project_id,
    title: detail.revision.title,
    summary: detail.revision.summary,
    content: detail.revision.content,
    tags: detail.revision.tags.join(", "),
    change_note: "",
  };
}

export function EnterpriseKnowledgePanel({ me }: { me: EnterpriseMe }) {
  const principal = me.principal;
  const owner = principal.kind === "owner";
  const permissions = useMemo(() => new Set(principal.permissions), [principal.permissions]);
  const canWriteAny = owner || permissions.has("knowledge.write");

  const [overview, setOverview] = useState<KnowledgeOverview | null>(null);
  const [entries, setEntries] = useState<KnowledgeEntrySummary[]>([]);
  const [total, setTotal] = useState(0);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState("");
  const [actionError, setActionError] = useState("");
  const [notice, setNotice] = useState("");
  const [nonce, setNonce] = useState(0);

  const [projectFilter, setProjectFilter] = useState("");
  const [statusFilter, setStatusFilter] = useState("");
  const [queryInput, setQueryInput] = useState("");
  const [appliedQuery, setAppliedQuery] = useState("");

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<KnowledgeEntryDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [revisions, setRevisions] = useState<KnowledgeRevision[]>([]);
  const [preview, setPreview] = useState<KnowledgeRevision | null>(null);

  const [editing, setEditing] = useState(false);
  const [form, setForm] = useState<EntryFormState>(EMPTY_FORM);
  const [formError, setFormError] = useState("");
  const [saving, setSaving] = useState(false);
  const [busyAction, setBusyAction] = useState("");
  const [reviewNote, setReviewNote] = useState("");
  const [archiveReason, setArchiveReason] = useState("");
  const [deleteArmed, setDeleteArmed] = useState(false);

  const [retrievalOpen, setRetrievalOpen] = useState(false);
  const [retrievalQuery, setRetrievalQuery] = useState("");
  const [retrievalProject, setRetrievalProject] = useState("");
  const [retrievalLoading, setRetrievalLoading] = useState(false);
  const [retrievalError, setRetrievalError] = useState("");
  const [retrieval, setRetrieval] = useState<KnowledgeSearchResult | null>(null);
  const detailRef = useRef<HTMLElement>(null);
  const revisionRequestRef = useRef(0);
  const revisionAbortRef = useRef<AbortController | null>(null);

  const invalidateRevisionRequest = () => {
    revisionRequestRef.current += 1;
    revisionAbortRef.current?.abort();
    revisionAbortRef.current = null;
  };

  useEffect(() => {
    const controller = new AbortController();
    const listParams = {
      project_id: projectFilter || undefined,
      status: statusFilter || undefined,
      q: appliedQuery || undefined,
      limit: 50,
    };
    Promise.all([
      enterpriseApi.knowledgeOverview(controller.signal),
      enterpriseApi.listEntries(listParams, controller.signal),
    ])
      .then(([nextOverview, page]) => {
        if (controller.signal.aborted) return;
        setOverview(nextOverview);
        setEntries(page.items);
        setTotal(page.total);
        setNextCursor(page.next_cursor);
        setError("");
      })
      .catch((reason: unknown) => {
        if (!controller.signal.aborted) setError(enterpriseErrorMessage(reason) || "无法读取知识库");
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [nonce, projectFilter, statusFilter, appliedQuery]);

  useEffect(() => {
    revisionRequestRef.current += 1;
    revisionAbortRef.current?.abort();
    revisionAbortRef.current = null;
    if (!selectedId) return;
    const controller = new AbortController();
    Promise.all([
      enterpriseApi.getEntry(selectedId, controller.signal),
      enterpriseApi.listRevisions(selectedId, controller.signal),
    ])
      .then(([nextDetail, history]) => {
        if (controller.signal.aborted) return;
        setDetail(nextDetail);
        setRevisions(history.items);
        setActionError("");
      })
      .catch((reason: unknown) => {
        if (controller.signal.aborted) return;
        setDetail(null);
        setRevisions([]);
        setActionError(enterpriseErrorMessage(reason) || "无法读取知识条目");
      })
      .finally(() => {
        if (!controller.signal.aborted) setDetailLoading(false);
      });
    return () => {
      controller.abort();
      revisionAbortRef.current?.abort();
    };
  }, [selectedId, nonce]);

  const revisionComparison = useMemo(() => {
    if (!preview || !detail) return null;
    const diff = diffLines(preview.content, detail.revision.content);
    return {
      ...diff,
      rows: compactDiffLines(diff.lines, 2),
      metadataChanged:
        preview.title !== detail.revision.title
        || preview.summary !== detail.revision.summary
        || JSON.stringify(preview.tags) !== JSON.stringify(detail.revision.tags),
    };
  }, [preview, detail]);

  const detailFocusKey = preview
    ? `${detail?.entry.id ?? "entry"}:preview:${preview.version}`
    : editing
      ? `edit:${detail?.entry.id ?? "new"}`
      : detail
        ? `view:${detail.entry.id}`
        : "";
  useEffect(() => {
    if (!detailFocusKey) return;
    const node = detailRef.current;
    if (!node) return;
    const reduced = typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const narrow = typeof window.matchMedia === "function" && window.matchMedia("(max-width: 1180px)").matches;
    if (preview || narrow) {
      node.scrollIntoView({ behavior: reduced ? "auto" : "smooth", block: "start" });
    }
    if (editing && !preview) {
      node.querySelector<HTMLInputElement>("input:not([disabled])")?.focus({ preventScroll: true });
    }
  }, [detailFocusKey, editing, preview]);

  const refresh = useCallback((clearAction = true, reloadDetail = true) => {
    revisionRequestRef.current += 1;
    revisionAbortRef.current?.abort();
    revisionAbortRef.current = null;
    if (clearAction) setActionError("");
    setLoading(true);
    if (selectedId && reloadDetail) setDetailLoading(true);
    setNonce((value) => value + 1);
  }, [selectedId]);

  const projectOptions = useMemo(() => {
    const projects = new Set(Object.keys(overview?.projects ?? {}));
    if (projectFilter) projects.add(projectFilter);
    return Array.from(projects).sort();
  }, [overview?.projects, projectFilter]);

  const selectEntry = (entryId: string) => {
    invalidateRevisionRequest();
    setSelectedId(entryId);
    setDetailLoading(true);
    setDetail(null);
    setRevisions([]);
    setPreview(null);
    setEditing(false);
    setFormError("");
    setActionError("");
    setNotice("");
    setReviewNote("");
    setArchiveReason("");
    setDeleteArmed(false);
  };

  const clearSelection = () => {
    invalidateRevisionRequest();
    setSelectedId(null);
    setDetail(null);
    setRevisions([]);
    setPreview(null);
    setEditing(false);
    setFormError("");
    setReviewNote("");
    setArchiveReason("");
    setDeleteArmed(false);
  };

  const applyFilters = (event: FormEvent) => {
    event.preventDefault();
    invalidateRevisionRequest();
    setLoading(true);
    setSelectedId(null);
    setDetail(null);
    setRevisions([]);
    setPreview(null);
    setEditing(false);
    setAppliedQuery(queryInput.trim());
  };

  const loadMoreEntries = async () => {
    if (!nextCursor || loadingMore) return;
    setLoadingMore(true);
    try {
      const page = await enterpriseApi.listEntries({
        project_id: projectFilter || undefined,
        status: statusFilter || undefined,
        q: appliedQuery || undefined,
        limit: 50,
        cursor: nextCursor,
      });
      setEntries((current) => [...current, ...page.items]);
      setTotal(page.total);
      setNextCursor(page.next_cursor);
    } catch (reason) {
      setActionError(enterpriseErrorMessage(reason));
    } finally {
      setLoadingMore(false);
    }
  };

  const beginCreate = () => {
    invalidateRevisionRequest();
    setSelectedId(null);
    setDetail(null);
    setRevisions([]);
    setPreview(null);
    setForm({
      ...EMPTY_FORM,
      project_id: projectFilter || principal.roles.flatMap((role) => role.projects).find((project) => project !== "*") || "",
    });
    setEditing(true);
    setFormError("");
    setActionError("");
    setNotice("");
    setReviewNote("");
    setArchiveReason("");
    setDeleteArmed(false);
  };

  const beginEdit = () => {
    if (!detail) return;
    invalidateRevisionRequest();
    setForm(formFromDetail(detail));
    setEditing(true);
    setFormError("");
    setPreview(null);
    setDeleteArmed(false);
  };

  const cancelEdit = () => {
    setEditing(false);
    setFormError("");
    if (!detail) setForm(EMPTY_FORM);
  };

  const saveEntry = async (event: FormEvent) => {
    event.preventDefault();
    if (saving) return;
    setSaving(true);
    setFormError("");
    const tags = splitTags(form.tags);
    try {
      if (detail) {
        const updated = await enterpriseApi.updateEntry(detail.entry.id, {
          title: form.title,
          summary: form.summary,
          content: form.content,
          tags,
          change_note: form.change_note,
          expected_version: detail.entry.working_revision,
        });
        setDetail(updated);
        setEditing(false);
        setNotice(`已保存草稿 v${updated.revision.version}`);
        setActionError("");
      } else {
        const created = await enterpriseApi.createEntry({
          project_id: form.project_id.trim().toLowerCase(),
          title: form.title,
          summary: form.summary,
          content: form.content,
          tags,
          change_note: form.change_note,
        });
        setDetail(created);
        setSelectedId(created.entry.id);
        setEditing(false);
        setNotice(`已创建草稿 v${created.revision.version}，可继续完善后提交评审`);
        setActionError("");
      }
      setLoading(true);
      setNonce((value) => value + 1);
    } catch (reason) {
      setFormError(enterpriseErrorMessage(reason) || "无法保存知识草稿");
    } finally {
      setSaving(false);
    }
  };

  const runDetailAction = async (
    busyKey: string,
    successMessage: string,
    action: (current: KnowledgeEntryDetail) => Promise<KnowledgeEntryDetail>,
    after?: (next: KnowledgeEntryDetail) => void,
  ) => {
    if (!detail || busyAction) return;
    setBusyAction(busyKey);
    invalidateRevisionRequest();
    setActionError("");
    setNotice("");
    try {
      const next = await action(detail);
      setDetail(next);
      setPreview(null);
      setEditing(false);
      setReviewNote("");
      setArchiveReason("");
      setDeleteArmed(false);
      setNotice(successMessage);
      after?.(next);
      setLoading(true);
      setNonce((value) => value + 1);
    } catch (reason) {
      setActionError(enterpriseErrorMessage(reason) || "操作失败");
    } finally {
      setBusyAction("");
    }
  };

  const submitForReview = () => {
    if (!detail) return;
    void runDetailAction("submit", `v${detail.entry.working_revision} 已提交评审，等待另一位评审人决定`, (current) =>
      enterpriseApi.submitEntry(current.entry.id, current.entry.working_revision));
  };

  const withdrawReview = () => {
    if (!detail) return;
    void runDetailAction("withdraw", "已撤回评审，修订恢复为草稿", (current) =>
      enterpriseApi.withdrawEntry(current.entry.id, current.entry.working_revision));
  };

  const review = (decision: "approve" | "reject") => {
    if (!detail) return;
    if (decision === "reject" && !reviewNote.trim()) {
      setActionError("拒绝评审时必须填写修改意见");
      return;
    }
    void runDetailAction(decision, decision === "approve" ? "修订已批准，可由发布人发布" : "修订已拒绝并退回作者", (current) =>
      enterpriseApi.reviewEntry(current.entry.id, {
        decision,
        note: reviewNote.trim(),
        expected_version: current.entry.working_revision,
      }));
  };

  const publish = () => {
    if (!detail) return;
    void runDetailAction("publish", `v${detail.entry.working_revision} 已发布，立即进入受控检索与项目上下文`, (current) =>
      enterpriseApi.publishEntry(current.entry.id, current.entry.working_revision));
  };

  const archive = () => {
    if (!detail) return;
    if (archiveReason.trim().length < 3) {
      setActionError("归档原因至少需要 3 个字符");
      return;
    }
    void runDetailAction("archive", "已归档并撤回发布版本，条目已退出检索", (current) =>
      enterpriseApi.archiveEntry(current.entry.id, archiveReason.trim(), current.entry.working_revision));
  };

  const restore = () => {
    if (!detail) return;
    void runDetailAction("restore", "已恢复上次发布版本到检索", (current) =>
      enterpriseApi.restoreEntry(current.entry.id, current.entry.working_revision));
  };

  const deleteDraft = () => {
    if (!detail) return;
    if (!deleteArmed) {
      setDeleteArmed(true);
      return;
    }
    void runDetailAction("delete", "草稿已永久删除", async (current) => {
      await enterpriseApi.deleteEntry(current.entry.id);
      clearSelection();
      return current;
    }, () => {
      clearSelection();
    });
  };

  const openRevision = async (version: number) => {
    if (!detail) return;
    const entryId = detail.entry.id;
    invalidateRevisionRequest();
    const requestId = revisionRequestRef.current;
    const controller = new AbortController();
    revisionAbortRef.current = controller;
    setDetailLoading(true);
    setActionError("");
    try {
      const revision = await enterpriseApi.getRevision(entryId, version, controller.signal);
      if (controller.signal.aborted || requestId !== revisionRequestRef.current) return;
      setPreview(revision);
    } catch (reason) {
      if (controller.signal.aborted || requestId !== revisionRequestRef.current) return;
      setActionError(enterpriseErrorMessage(reason) || "无法读取修订版本");
    } finally {
      if (requestId === revisionRequestRef.current) {
        setDetailLoading(false);
        if (revisionAbortRef.current === controller) revisionAbortRef.current = null;
      }
    }
  };

  const runRetrieval = async (event: FormEvent) => {
    event.preventDefault();
    const query = retrievalQuery.trim();
    if (!query || retrievalLoading) return;
    setRetrievalLoading(true);
    setRetrievalError("");
    try {
      setRetrieval(await enterpriseApi.searchKnowledge({
        q: query,
        project_id: retrievalProject || undefined,
        limit: 10,
      }));
    } catch (reason) {
      setRetrieval(null);
      setRetrievalError(enterpriseErrorMessage(reason) || "检索失败");
    } finally {
      setRetrievalLoading(false);
    }
  };

  if (loading && overview === null) {
    return <div className="ent-inline-state" aria-busy="true"><span className="ent-spinner" aria-hidden="true" />正在加载知识库与项目作用域…</div>;
  }
  if (overview === null) {
    return (
      <div className="ent-state-card ent-state-error" role="alert">
        <strong>无法读取知识库</strong><p>{error || "请求失败"}</p>
        <button type="button" className="ent-btn" onClick={() => refresh()}>重试</button>
      </div>
    );
  }

  const detailCaps = detail?.entry.capabilities;
  const workingStatus = detail?.entry.working_status ?? "";
  const editable = Boolean(detail && detailCaps?.write && detail.entry.status !== "archived" && workingStatus !== "in_review" && workingStatus !== "approved");
  const canReviewThis = Boolean(detail && detailCaps?.review && workingStatus === "in_review" && !editing && (owner || detail.revision.author !== principal.username));
  const isOwnReview = Boolean(detail && detailCaps?.review && workingStatus === "in_review" && !owner && detail.revision.author === principal.username);
  const canWithdraw = Boolean(detail && detailCaps?.write && workingStatus === "in_review" && (owner || detail.revision.author === principal.username));
  const canDeleteDraft = Boolean(detail && detailCaps?.write && !detail.entry.published_version && ["draft", "rejected"].includes(workingStatus));
  const displayRevision = preview ?? detail?.revision ?? null;

  return (
    <div className="ent-knowledge">
      {error ? <div className="ent-banner ent-banner-error" role="alert">{error}</div> : null}
      {actionError ? <div className="ent-banner ent-banner-error" role="alert">{actionError}</div> : null}
      {notice ? <div className="ent-banner ent-banner-ok" role="status">{notice}</div> : null}

      <div className="ent-stats" aria-label="知识库概览">
        <div className="ent-stat ent-stat-mint"><span>可见条目</span><strong>{overview.total}</strong><em>{overview.scope === "global" ? "全局知识范围" : `限定项目：${overview.scope.join(", ")}`}</em></div>
        <div className="ent-stat ent-stat-blue"><span>已发布</span><strong>{overview.by_status.published ?? 0}</strong><em>进入检索与上下文</em></div>
        <div className="ent-stat ent-stat-violet"><span>评审中 / 已批准</span><strong>{(overview.by_status.in_review ?? 0) + (overview.by_status.approved ?? 0)}</strong><em>等待独立评审或发布</em></div>
        <div className="ent-stat ent-stat-amber"><span>草稿 / 被拒</span><strong>{(overview.by_status.draft ?? 0) + (overview.by_status.rejected ?? 0)}</strong><em>仅作者与管理员可见</em></div>
        <div className="ent-stat ent-stat-slate"><span>已归档</span><strong>{overview.by_status.archived ?? 0}</strong><em>退出检索，可恢复</em></div>
      </div>

      <section className="ent-card ent-retrieval-card" aria-labelledby="ent-retrieval-title">
        <div className="ent-card-head">
          <div><span className="ent-card-kicker">PUBLISHED RETRIEVAL · 已发布检索</span><h3 id="ent-retrieval-title">只检索已发布且落在授权项目内的内容</h3></div>
          <button type="button" className="ent-btn ent-btn-ghost ent-btn-small" onClick={() => setRetrievalOpen((open) => !open)} aria-expanded={retrievalOpen}>{retrievalOpen ? "收起检索" : "打开检索"}</button>
        </div>
        {retrievalOpen ? (
          <>
            <form className="ent-retrieval-form" onSubmit={(event) => void runRetrieval(event)}>
              <input aria-label="检索已发布知识" placeholder="输入关键词，例如 rollback / 回滚" value={retrievalQuery} onChange={(event) => setRetrievalQuery(event.target.value)} maxLength={256} />
              <select aria-label="检索项目作用域" value={retrievalProject} onChange={(event) => setRetrievalProject(event.target.value)}>
                <option value="">全部授权项目</option>
                {projectOptions.map((project) => <option key={project} value={project}>{project}</option>)}
              </select>
              <button type="submit" className="ent-btn ent-btn-primary ent-btn-small" disabled={retrievalLoading || !retrievalQuery.trim()}>{retrievalLoading ? "检索中…" : "检索已发布知识"}</button>
            </form>
            {retrievalError ? <p className="ent-form-error" role="alert">{retrievalError}</p> : null}
            {retrieval ? (
              <div className="ent-retrieval-results" aria-live="polite">
                <p className="ent-footnote">查询 <code>{retrieval.query}</code> · 命中 {retrieval.total_matches} 条{retrieval.truncated ? `，显示前 ${retrieval.items.length} 条` : ""}。草稿、评审中与已归档内容不会出现。</p>
                {retrieval.items.length === 0 ? <div className="ent-empty-cell">没有匹配的已发布知识。</div> : retrieval.items.map((hit) => (
                  <button type="button" key={hit.entry_id} className="ent-hit" onClick={() => {
                    if (entries.some((entry) => entry.id === hit.entry_id)) selectEntry(hit.entry_id);
                    else setNotice("该检索命中来自其他项目筛选范围；清空筛选后可在条目列表查看。");
                  }}>
                    <span className="ent-hit-top"><strong>{hit.title}</strong><span><code>{hit.project_id}</code> · v{hit.version} · score {hit.score}</span></span>
                    <p>{hit.snippet}</p>
                  </button>
                ))}
              </div>
            ) : null}
          </>
        ) : null}
      </section>

      <div className="ent-kb-toolbar">
        <form className="ent-kb-filters" onSubmit={applyFilters}>
          <select aria-label="项目范围筛选" value={projectFilter} onChange={(event) => { setLoading(true); setProjectFilter(event.target.value); clearSelection(); }}>
            <option value="">全部授权项目</option>
            {projectOptions.map((project) => <option key={project} value={project}>{project}</option>)}
          </select>
          <select aria-label="知识状态筛选" value={statusFilter} onChange={(event) => { setLoading(true); setStatusFilter(event.target.value); clearSelection(); }}>
            <option value="">全部状态</option>
            {Object.entries(STATUS_LABELS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
          <input aria-label="筛选知识条目" placeholder="按标题、标签、正文筛选…" value={queryInput} onChange={(event) => setQueryInput(event.target.value)} />
          <button type="submit" className="ent-btn ent-btn-small">筛选</button>
        </form>
        <div className="ent-kb-toolbar-actions">
          <button type="button" className="ent-btn ent-btn-ghost ent-btn-small" onClick={() => refresh()} disabled={loading}>{loading ? "刷新中…" : "刷新"}</button>
          {canWriteAny ? <button type="button" className="ent-btn ent-btn-primary ent-btn-small" onClick={beginCreate}>＋ 新建知识草稿</button> : null}
        </div>
      </div>

      <div className="ent-kb-workspace">
        <section className="ent-card ent-kb-list-card" aria-labelledby="ent-kb-list-title">
          <div className="ent-card-head ent-card-head-compact">
            <div><span className="ent-card-kicker">KNOWLEDGE ENTRIES</span><h3 id="ent-kb-list-title">知识条目 <small>{total}</small></h3></div>
          </div>
          {entries.length === 0 && !loading ? (
            <div className="ent-empty-card">
              <strong>{appliedQuery || statusFilter || projectFilter ? "没有匹配的条目" : "知识库还是空的"}</strong>
              <p>{canWriteAny ? "从一篇草稿开始：草稿仅作者与管理员可见，提交后由另一位评审人批准，再由发布人上线。" : "当前范围内还没有已发布的团队知识。"}</p>
              {canWriteAny ? <button type="button" className="ent-btn ent-btn-primary ent-btn-small" onClick={beginCreate}>创建第一篇草稿</button> : null}
            </div>
          ) : null}
          <div className="ent-entry-list" aria-busy={loading}>
            {entries.map((entry) => (
              <button type="button" key={entry.id} className={`ent-entry-card ${selectedId === entry.id ? "is-selected" : ""}`} onClick={() => selectEntry(entry.id)} aria-pressed={selectedId === entry.id}>
                <span className="ent-entry-top">
                  <span className="ent-entry-project">{entry.project_id}</span>
                  <span className={`ent-status ${statusTone(entry.status)}`}>{STATUS_LABELS[entry.status] ?? entry.status}</span>
                </span>
                <strong>{entry.title}</strong>
                {entry.summary ? <small>{entry.summary}</small> : null}
                <span className="ent-entry-meta">
                  <span>v{entry.working_revision}{entry.published_version && entry.published_version !== entry.working_revision ? ` · 在线 v${entry.published_version}` : ""}</span>
                  <span>{entry.author_name} · {formatTime(entry.updated_at)}</span>
                </span>
                {entry.tags.length > 0 ? <span className="ent-entry-tags">{entry.tags.map((tag) => <code key={tag}>#{tag}</code>)}</span> : null}
              </button>
            ))}
          </div>
          {nextCursor ? <button type="button" className="ent-more-btn" disabled={loadingMore} onClick={() => void loadMoreEntries()}>{loadingMore ? "加载中…" : "加载更多条目"}</button> : null}
        </section>

        <section ref={detailRef} className="ent-card ent-kb-detail-card" aria-labelledby="ent-kb-detail-title">
          {!detail && !editing ? (
            <div className="ent-empty-card ent-empty-detail">
              <span className="ent-empty-icon" aria-hidden="true">▤</span>
              <strong id="ent-kb-detail-title">选择条目，或创建新草稿</strong>
              <p>{canWriteAny ? "编辑草稿 → 提交评审 → 独立批准 → 发布上线。已发布条目仍可编辑，新草稿在批准前不会替换线上版本。" : "只读模式：你只能看到已发布版本及其可公开的历史版本。"}</p>
              <div className="ent-lifecycle-strip" aria-label="知识生命周期">
                <span>草稿</span><i>→</i><span>评审中</span><i>→</i><span>已批准</span><i>→</i><span>已发布</span><i>→</i><span>检索 / 上下文</span>
              </div>
            </div>
          ) : null}
          {detailLoading && !detail && selectedId ? <div className="ent-inline-state" aria-busy="true"><span className="ent-spinner" aria-hidden="true" />正在读取知识条目与修订历史…</div> : null}

          {editing ? (
            <form className="ent-kb-editor" onSubmit={(event) => void saveEntry(event)} aria-label={detail ? "编辑知识草稿" : "新建知识草稿"}>
              <div className="ent-editor-head">
                <div><span className="ent-editor-kicker">{detail ? `EDIT · ${detail.entry.project_id}` : "NEW DRAFT"}</span><h3>{detail ? `编辑 ${detail.entry.project_id} · v${detail.entry.working_revision}` : "新建知识草稿"}</h3></div>
                <button type="button" className="ent-icon-btn" onClick={cancelEdit} aria-label="取消编辑">×</button>
              </div>
              {detail?.entry.published_version ? <p className="ent-hint-banner">保存将创建一个新草稿修订；线上 <b>v{detail.entry.published_version}</b> 在独立评审并发布前保持在线，检索不会看到未发布修改。</p> : null}
              <div className="ent-form-grid ent-form-grid-two">
                <label className="ent-field"><span>项目空间</span><input value={form.project_id} onChange={(event) => setForm({ ...form, project_id: event.target.value })} placeholder="例如 atlas" disabled={Boolean(detail)} required pattern="[a-z0-9][a-z0-9._-]{1,63}" autoFocus /></label>
                <label className="ent-field"><span>标签（逗号分隔，最多 20 个）</span><input value={form.tags} onChange={(event) => setForm({ ...form, tags: event.target.value })} placeholder="release, runbook" /></label>
              </div>
              <label className="ent-field"><span>标题</span><input value={form.title} onChange={(event) => setForm({ ...form, title: event.target.value })} placeholder="例如：Atlas 发布与回滚手册" maxLength={200} required /></label>
              <label className="ent-field"><span>摘要</span><input value={form.summary} onChange={(event) => setForm({ ...form, summary: event.target.value })} placeholder="给检索与审核人的一句话摘要" maxLength={600} /></label>
              <label className="ent-field"><span>正文（Markdown / 纯文本，服务端不执行 HTML）</span><textarea className="ent-content-area" value={form.content} onChange={(event) => setForm({ ...form, content: event.target.value })} placeholder="写下可复用的操作步骤、约束与回滚方式…" rows={14} maxLength={50000} required /></label>
              <label className="ent-field"><span>变更说明</span><input value={form.change_note} onChange={(event) => setForm({ ...form, change_note: event.target.value })} placeholder="这次修订改了什么、为什么" maxLength={500} /></label>
              {formError ? <p className="ent-form-error" role="alert">{formError}</p> : null}
              <div className="ent-editor-actions">
                <button type="submit" className="ent-btn ent-btn-primary" disabled={saving}>{saving ? "保存中…" : detail?.entry.published_version ? "保存为新草稿" : "保存草稿"}</button>
                <button type="button" className="ent-btn ent-btn-ghost" onClick={cancelEdit}>取消</button>
                <span className="ent-char-count">{form.content.length.toLocaleString()} / 50,000 字符</span>
              </div>
            </form>
          ) : null}

          {detail && !editing ? (
            <div className="ent-kb-detail">
              <header className="ent-detail-head">
                <div className="ent-detail-title">
                  <span className="ent-entry-project">{detail.entry.project_id}</span>
                  <h3 id="ent-kb-detail-title">{detail.entry.title}</h3>
                  <p>{detail.entry.summary || "暂无摘要"}</p>
                  <div className="ent-detail-badges">
                    <span className={`ent-status ${statusTone(detail.entry.status)}`}>{STATUS_LABELS[detail.entry.status] ?? detail.entry.status}</span>
                    <code>v{detail.entry.working_revision} · {REVISION_STATUS_LABELS[workingStatus] ?? workingStatus}</code>
                    {detail.entry.published_version ? <code>线上 v{detail.entry.published_version}</code> : null}
                    {detail.entry.has_unpublished_changes && detail.entry.published_version ? <em>有未发布修订</em> : null}
                  </div>
                </div>
                {editable || detail.entry.status === "archived" ? null : (
                  <span className="ent-lock-note">{workingStatus === "in_review" ? "评审锁定 · 不可编辑" : workingStatus === "approved" ? "已批准 · 待发布" : "只读"}</span>
                )}
              </header>

              {detail.entry.status === "published" && detail.entry.has_unpublished_changes && workingStatus === "draft" ? (
                <p className="ent-hint-banner">线上 <b>v{detail.entry.published_version}</b> 仍对外提供检索；下方的 <b>v{detail.entry.working_revision} 草稿</b> 尚未提交评审。</p>
              ) : null}

              {editable ? <div className="ent-detail-primary"><button type="button" className="ent-btn ent-btn-secondary ent-btn-small" onClick={beginEdit}>{detail.entry.published_version ? `编辑为新草稿（线上 v${detail.entry.published_version} 保持在线）` : "编辑草稿"}</button></div> : null}

              {detailCaps?.write && workingStatus === "draft" ? (
                <div className="ent-workflow-row"><button type="button" className="ent-btn ent-btn-primary ent-btn-small" onClick={submitForReview} disabled={busyAction === "submit"}>{busyAction === "submit" ? "提交中…" : `提交 v${detail.entry.working_revision} 评审`}</button><span>提交后由另一位拥有 <code>knowledge.review</code> 的成员批准或拒绝。</span></div>
              ) : null}
              {workingStatus === "rejected" ? (
                <div className="ent-review-feedback"><strong>评审未通过</strong><p>{detail.revision.review_note || "评审人未填写意见。"}</p>{detailCaps?.write ? <small>请编辑草稿并按意见修订后再提交评审。</small> : null}</div>
              ) : null}
              {workingStatus === "in_review" ? (
                <div className="ent-workflow-box">
                  <div className="ent-workflow-head"><strong>独立评审</strong><span>提交人 {detail.revision.author_name || detail.revision.author} · {formatTime(detail.revision.submitted_at)}</span></div>
                  {canReviewThis ? (
                    <>
                      <label className="ent-field"><span>评审意见（拒绝时必填）</span><textarea rows={2} value={reviewNote} onChange={(event) => setReviewNote(event.target.value)} placeholder="写明可验证的问题或批准依据" maxLength={1000} /></label>
                      <div className="ent-editor-actions"><button type="button" className="ent-btn ent-btn-primary ent-btn-small" onClick={() => review("approve")} disabled={busyAction === "approve"}>{busyAction === "approve" ? "处理中…" : "批准修订"}</button><button type="button" className="ent-btn ent-btn-danger ent-btn-small" onClick={() => review("reject")} disabled={busyAction === "reject" || !reviewNote.trim()}>{busyAction === "reject" ? "处理中…" : "拒绝修订"}</button></div>
                    </>
                  ) : isOwnReview ? <p className="ent-hint-banner">职责分离：你不能评审自己提交的修订，需要另一位具备 <code>knowledge.review</code> 的评审人。</p> : <p className="ent-footnote">当前角色没有 <code>knowledge.review</code> 权限，或尚未到评审阶段。</p>}
                  {canWithdraw ? <button type="button" className="ent-link-btn" onClick={withdrawReview} disabled={busyAction === "withdraw"}>{busyAction === "withdraw" ? "撤回中…" : "撤回到草稿"}</button> : null}
                </div>
              ) : null}
              {workingStatus === "approved" && detailCaps?.publish ? (
                <div className="ent-workflow-row"><button type="button" className="ent-btn ent-btn-primary ent-btn-small" onClick={publish} disabled={busyAction === "publish"}>{busyAction === "publish" ? "发布中…" : detail.entry.published_version ? `发布 v${detail.entry.working_revision} 并取代 v${detail.entry.published_version}` : `发布 v${detail.entry.working_revision}`}</button><span>发布后立即进入已发布检索与同项目 Worker 上下文；此前线上版本保持可见直到被取代。</span></div>
              ) : null}
              {workingStatus === "approved" && !detailCaps?.publish ? <p className="ent-hint-banner">修订已批准，等待具有 <code>knowledge.publish</code> 权限的发布人上线。</p> : null}
              {detail.entry.published_version && detailCaps?.publish && workingStatus !== "approved" ? (
                <div className="ent-archive-box">
                  <label className="ent-field"><span>归档并撤回线上 v{detail.entry.published_version}</span><input value={archiveReason} onChange={(event) => setArchiveReason(event.target.value)} placeholder="填写归档原因（至少 3 个字符）" maxLength={500} /></label>
                  <button type="button" className="ent-btn ent-btn-danger ent-btn-small" onClick={archive} disabled={busyAction === "archive" || archiveReason.trim().length < 3}>{busyAction === "archive" ? "归档中…" : "归档并退出检索"}</button>
                </div>
              ) : null}
              {detail.entry.status === "archived" && detailCaps?.publish ? (
                <div className="ent-workflow-row"><button type="button" className="ent-btn ent-btn-primary ent-btn-small" onClick={restore} disabled={busyAction === "restore"}>{busyAction === "restore" ? "恢复中…" : "恢复上次发布版本"}</button><span>恢复后立即重新进入检索与提示词上下文；归档期间不会提供任何内容。</span></div>
              ) : null}
              {canDeleteDraft ? (
                <div className="ent-danger-row"><button type="button" className="ent-link-btn ent-danger-link" onClick={deleteDraft} disabled={busyAction === "delete"}>{deleteArmed ? "再次点击确认永久删除该草稿" : "删除未发布草稿"}</button>{deleteArmed ? <button type="button" className="ent-link-btn" onClick={() => setDeleteArmed(false)}>取消</button> : null}</div>
              ) : null}

              {preview ? (
                <div className="ent-preview-banner"><span>正在只读查看历史修订 <b>v{preview.version}</b>（{REVISION_STATUS_LABELS[preview.status] ?? preview.status}）</span><button type="button" className="ent-btn ent-btn-ghost ent-btn-small" onClick={() => setPreview(null)}>返回当前 v{detail.entry.working_revision}</button></div>
              ) : null}
              {preview && revisionComparison ? (
                <div className="ent-diff" aria-label={`修订差异 v${preview.version} 到 v${detail.revision.version}`}>
                  <div className="ent-diff-head">
                    <strong>修订差异</strong>
                    <code>v{preview.version} → v{detail.revision.version}</code>
                    <span className="ent-diff-stat"><b className="is-add">+{revisionComparison.added}</b> <b className="is-remove">−{revisionComparison.removed}</b></span>
                  </div>
                  {revisionComparison.truncated ? (
                    <p className="ent-diff-note">
                      文档过大，已按整块替换显示
                      {revisionComparison.omitted ? `；另有 ${revisionComparison.omitted} 行变更已省略，仅展示前 200 行移除与新增` : ""}
                      ；下方可查看历史版本全文。
                    </p>
                  ) : null}
                  {revisionComparison.metadataChanged && revisionComparison.added === 0 && revisionComparison.removed === 0 ? <p className="ent-diff-note">正文相同，但标题、摘要或标签发生了变化。</p> : null}
                  {revisionComparison.added === 0 && revisionComparison.removed === 0 && !revisionComparison.metadataChanged ? <p className="ent-diff-note">该修订与当前正文、标题、摘要和标签完全一致。</p> : null}
                  {revisionComparison.added > 0 || revisionComparison.removed > 0 ? (
                    <ol className="ent-diff-body" aria-label="行级正文差异（历史版本到当前修订）">
                      {revisionComparison.rows.map((row, index) => isDiffGap(row) ? (
                        <li className="ent-diff-gap" key={`gap-${index}`}>
                          {row.omittedChanges
                            ? `⋯ 已折叠 ${row.count} 行（含 ${row.omittedChanges} 行变更）⋯`
                            : `⋯ ${row.count} 行未变更 ⋯`}
                        </li>
                      ) : (
                        <li className={`ent-diff-line is-${row.kind}`} key={`${row.kind}-${row.oldLine ?? "n"}-${row.newLine ?? "n"}-${index}`}>
                          <span className="ent-diff-sign" aria-hidden="true">{row.kind === "add" ? "+" : row.kind === "remove" ? "−" : " "}</span>
                          <span className="ent-diff-no" aria-hidden="true">{row.oldLine ?? ""}</span>
                          <span className="ent-diff-no" aria-hidden="true">{row.newLine ?? ""}</span>
                          <code>{row.text || " "}</code>
                        </li>
                      ))}
                    </ol>
                  ) : null}
                </div>
              ) : null}
              <article className="ent-document" aria-label="知识正文预览">
                <div className="ent-document-meta">
                  <span><b>{displayRevision?.title}</b></span>
                  <span>v{displayRevision?.version} · 作者 {displayRevision?.author_name || displayRevision?.author} · 更新 {formatTime(displayRevision?.updated_at)}</span>
                </div>
                {displayRevision?.summary ? <p className="ent-document-summary">{displayRevision.summary}</p> : null}
                {displayRevision?.tags.length ? <div className="ent-entry-tags">{displayRevision.tags.map((tag) => <code key={tag}>#{tag}</code>)}</div> : null}
                <pre className="ent-document-body">{displayRevision?.content}</pre>
              </article>
              {detail.revision.review_note && workingStatus === "approved" ? <p className="ent-footnote">最近评审：{detail.revision.reviewed_by_name || detail.revision.reviewed_by} · {detail.revision.review_note}</p> : null}

              <div className="ent-revisions">
                <div className="ent-revisions-head"><h4>修订历史</h4><span>{revisions.length} 个版本 · 仅显示当前身份可读取的记录</span></div>
                <ol className="ent-revision-list">
                  {revisions.map((revision) => (
                    <li key={revision.version}>
                  <button type="button" className={`ent-revision-item ${preview?.version === revision.version ? "is-active" : ""}`} onClick={() => void openRevision(revision.version)} disabled={detailLoading}>
                        <span className="ent-revision-version">v{revision.version}</span>
                        <span className="ent-revision-copy"><strong>{revision.title || "（无标题）"}</strong><small>{revision.author_name || revision.author} · {formatTime(revision.updated_at)}{revision.change_note ? ` · ${revision.change_note}` : ""}</small></span>
                        <span className={`ent-status ${statusTone(revision.status)}`}>{REVISION_STATUS_LABELS[revision.status] ?? revision.status}</span>
                      </button>
                    </li>
                  ))}
                </ol>
              </div>
              {detailCaps?.review ? <p className="ent-footnote">当前身份可评审该项目知识；你仍不能评审自己的提交。评审与发布动作全部写入审计。</p> : null}
            </div>
          ) : null}
        </section>
      </div>
    </div>
  );
}
