import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import {
  enterpriseApi,
  enterpriseErrorMessage,
  type EnterpriseAccessOverview,
  type EnterpriseAuditPage,
  type EnterpriseMe,
  type EnterpriseRole,
  type EnterpriseSession,
  type EnterpriseUser,
  type PermissionDefinition,
} from "@/lib/enterpriseApi";

interface AccessSnapshot {
  overview: EnterpriseAccessOverview;
  roles: EnterpriseRole[];
  permissions: PermissionDefinition[];
  users: EnterpriseUser[];
  userCursor: string | null;
  sessions: EnterpriseSession[];
  sessionTotal: number;
  sessionCursor: string | null;
  audit: EnterpriseAuditPage;
}

interface UserDraft {
  mode: "create" | "edit";
  username: string;
  display_name: string;
  email: string;
  password: string;
  active: boolean;
  bindings: Record<string, string>;
}

interface RoleDraft {
  mode: "create" | "edit";
  id?: string;
  name: string;
  description: string;
  permissions: Record<string, boolean>;
}

interface SecretNotice {
  title: string;
  username: string;
  password: string;
}

const ROLE_LABELS: Record<string, string> = {
  owner: "Owner",
  enterprise_admin: "企业管理员",
  knowledge_manager: "知识管理员",
  knowledge_author: "知识作者",
  operator: "运营操作员",
  auditor: "审计员",
  viewer: "只读成员",
};

function roleLabel(role: EnterpriseRole): string {
  return ROLE_LABELS[role.id] ? `${ROLE_LABELS[role.id]} · ${role.id}` : role.name;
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

function userDraftFrom(user: EnterpriseUser): UserDraft {
  const bindings: Record<string, string> = {};
  for (const binding of user.roles) bindings[binding.role_id] = binding.projects.join(", ");
  return {
    mode: "edit",
    username: user.username,
    display_name: user.display_name,
    email: user.email,
    password: "",
    active: user.active,
    bindings,
  };
}

function roleDraftFrom(role: EnterpriseRole): RoleDraft {
  const permissions: Record<string, boolean> = {};
  for (const permission of role.permissions) permissions[permission] = true;
  return {
    mode: "edit",
    id: role.id,
    name: role.name,
    description: role.description,
    permissions,
  };
}

function projectsFromText(value: string): string[] {
  const projects = value
    .split(/[,\s]+/)
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);
  // Blank means "not specified", never an implicit global grant. A wildcard
  // must be typed as the literal `*` and is validated per role below.
  return projects.length > 0 ? Array.from(new Set(projects)) : [];
}

export function EnterpriseAccessPanel({ me }: { me: EnterpriseMe }) {
  const principal = me.principal;
  const owner = principal.kind === "owner";
  const permissions = new Set(principal.permissions);
  const canManage = owner || permissions.has("access.manage");
  const canAudit = owner || permissions.has("audit.read");

  const [snapshot, setSnapshot] = useState<AccessSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [actionError, setActionError] = useState("");
  const [notice, setNotice] = useState("");
  const [secret, setSecret] = useState<SecretNotice | null>(null);
  const [copied, setCopied] = useState(false);
  const [nonce, setNonce] = useState(0);
  const [query, setQuery] = useState("");
  const [appliedQuery, setAppliedQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState("");
  const [auditOutcome, setAuditOutcome] = useState("");
  const [userDraft, setUserDraft] = useState<UserDraft | null>(null);
  const [roleDraft, setRoleDraft] = useState<RoleDraft | null>(null);
  const [formError, setFormError] = useState("");
  const [saving, setSaving] = useState(false);
  const [busyUser, setBusyUser] = useState("");
  const [busySession, setBusySession] = useState("");
  const [deleteRoleId, setDeleteRoleId] = useState<string | null>(null);
  const userEditorRef = useRef<HTMLFormElement>(null);
  const roleEditorRef = useRef<HTMLFormElement>(null);
  const secretRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const controller = new AbortController();
    const userQuery = {
      q: appliedQuery || undefined,
      status: statusFilter || undefined,
      limit: 100,
    };
    const requests: [
      Promise<EnterpriseAccessOverview>,
      Promise<{ items: EnterpriseRole[]; permissions: PermissionDefinition[] }>,
      Promise<{ items: EnterpriseUser[]; next_cursor: string | null; limit: number }>,
      Promise<{ items: EnterpriseSession[]; total: number; limit: number; next_cursor: string | null }>,
      Promise<EnterpriseAuditPage | null>,
    ] = [
      enterpriseApi.accessOverview(controller.signal),
      enterpriseApi.listRoles(controller.signal),
      enterpriseApi.listUsers(userQuery, controller.signal),
      enterpriseApi.listSessions({ limit: 100 }, controller.signal),
      canAudit
        ? enterpriseApi.listAudit({ limit: 30, outcome: auditOutcome || undefined }, controller.signal)
        : Promise.resolve(null),
    ];
    Promise.all(requests)
      .then(([overview, roles, users, sessions, audit]) => {
        if (controller.signal.aborted) return;
        setSnapshot({
          overview,
          roles: roles.items,
          permissions: roles.permissions,
          users: users.items,
          userCursor: users.next_cursor,
          sessions: sessions.items,
          sessionTotal: sessions.total,
          sessionCursor: sessions.next_cursor,
          audit: audit ?? { items: [], next_cursor: null, scanned: 0, truncated_scan: false },
        });
        setError("");
      })
      .catch((reason: unknown) => {
        if (!controller.signal.aborted) setError(enterpriseErrorMessage(reason) || "无法读取权限配置");
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [nonce, appliedQuery, statusFilter, auditOutcome, canAudit]);

  const refresh = useCallback((clearAction = true) => {
    if (clearAction) {
      setActionError("");
      setNotice("");
    }
    setLoading(true);
    setNonce((value) => value + 1);
  }, []);

  const userDraftKey = userDraft ? `${userDraft.mode}:${userDraft.username}` : "";
  useEffect(() => {
    if (!userDraftKey) return;
    const editor = userEditorRef.current;
    if (!editor) return;
    const reduced = typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    editor.scrollIntoView({ behavior: reduced ? "auto" : "smooth", block: "nearest" });
    editor.querySelector<HTMLInputElement>("input:not([disabled])")?.focus({ preventScroll: true });
  }, [userDraftKey]);

  const roleDraftKey = roleDraft ? `${roleDraft.mode}:${roleDraft.id ?? "new"}` : "";
  useEffect(() => {
    if (!roleDraftKey) return;
    const editor = roleEditorRef.current;
    if (!editor) return;
    const reduced = typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    editor.scrollIntoView({ behavior: reduced ? "auto" : "smooth", block: "nearest" });
    editor.querySelector<HTMLInputElement>("input:not([disabled])")?.focus({ preventScroll: true });
  }, [roleDraftKey]);

  useEffect(() => {
    if (!secret) return;
    secretRef.current?.scrollIntoView({ behavior: "auto", block: "nearest" });
    secretRef.current?.focus({ preventScroll: true });
  }, [secret]);

  const roleMap = useMemo(() => {
    const map = new Map<string, EnterpriseRole>();
    for (const role of snapshot?.roles ?? []) map.set(role.id, role);
    return map;
  }, [snapshot?.roles]);

  const groupedPermissions = useMemo(() => {
    const groups = new Map<string, PermissionDefinition[]>();
    for (const permission of snapshot?.permissions ?? []) {
      groups.set(permission.domain, [...(groups.get(permission.domain) ?? []), permission]);
    }
    return Array.from(groups.entries());
  }, [snapshot?.permissions]);

  const loadMoreUsers = async () => {
    if (!snapshot?.userCursor) return;
    setBusyUser("__more__");
    try {
      const page = await enterpriseApi.listUsers({
        q: appliedQuery || undefined,
        status: statusFilter || undefined,
        limit: 100,
        cursor: snapshot.userCursor,
      });
      setSnapshot((current) => current ? {
        ...current,
        users: [...current.users, ...page.items],
        userCursor: page.next_cursor,
      } : current);
    } catch (reason) {
      setActionError(enterpriseErrorMessage(reason));
    } finally {
      setBusyUser("");
    }
  };

  const loadMoreSessions = async () => {
    if (!snapshot?.sessionCursor) return;
    setBusyUser("__sessions__");
    try {
      const page = await enterpriseApi.listSessions({
        limit: 100,
        cursor: snapshot.sessionCursor,
      });
      setSnapshot((current) => {
        if (!current) return current;
        const known = new Set(current.sessions.map((session) => session.id));
        return {
          ...current,
          sessions: [...current.sessions, ...page.items.filter((session) => !known.has(session.id))],
          sessionTotal: page.total,
          sessionCursor: page.next_cursor,
        };
      });
    } catch (reason) {
      setActionError(enterpriseErrorMessage(reason));
    } finally {
      setBusyUser("");
    }
  };

  const loadMoreAudit = async () => {
    if (!snapshot?.audit.next_cursor) return;
    setBusyUser("__audit__");
    try {
      const page = await enterpriseApi.listAudit({
        limit: 30,
        outcome: auditOutcome || undefined,
        cursor: snapshot.audit.next_cursor,
      });
      setSnapshot((current) => current ? {
        ...current,
        audit: {
          ...page,
          items: [...current.audit.items, ...page.items],
        },
      } : current);
    } catch (reason) {
      setActionError(enterpriseErrorMessage(reason));
    } finally {
      setBusyUser("");
    }
  };

  const openCreateUser = () => {
    setRoleDraft(null);
    setFormError("");
    setUserDraft({
      mode: "create",
      username: "",
      display_name: "",
      email: "",
      password: "",
      active: true,
      bindings: {},
    });
  };

  const openEditUser = (user: EnterpriseUser) => {
    setRoleDraft(null);
    setFormError("");
    setUserDraft(userDraftFrom(user));
  };

  const submitUser = async (event: FormEvent) => {
    event.preventDefault();
    if (!userDraft || saving) return;
    setFormError("");
    const bindings: Array<{ role_id: string; projects: string[] }> = [];
    for (const [roleId, rawProjects] of Object.entries(userDraft.bindings)) {
      const role = roleMap.get(roleId);
      if (!role?.assignable) continue;
      const projects = projectsFromText(rawProjects);
      if (projects.length === 0) {
        setFormError(`请填写 ${roleLabel(role)} 的项目作用域；全局绑定请显式填写 *`);
        return;
      }
      if (projects.includes("*") && projects.length > 1) {
        setFormError(`${roleLabel(role)} 的通配符 * 不能与具体项目混用`);
        return;
      }
      const requiresGlobal = role.permissions.some(
        (permission) => !permission.startsWith("knowledge.") && permission !== "dashboard.read",
      );
      if (requiresGlobal && (projects.length !== 1 || projects[0] !== "*")) {
        setFormError(`${roleLabel(role)} 含系统级权限，项目作用域必须显式为 *`);
        return;
      }
      bindings.push({ role_id: roleId, projects });
    }
    const isSelf = userDraft.mode === "edit" && userDraft.username === principal.username;
    setSaving(true);
    try {
      if (userDraft.mode === "create") {
        const created = await enterpriseApi.createUser({
          username: userDraft.username,
          display_name: userDraft.display_name,
          email: userDraft.email,
          ...(userDraft.password.trim() ? { password: userDraft.password } : {}),
          bindings,
        });
        setUserDraft(null);
        setNotice(`已创建用户 @${created.username}`);
        if (created.temporary_password) {
          setCopied(false);
          setSecret({
            title: "一次性初始密码",
            username: created.username,
            password: created.temporary_password,
          });
        }
      } else {
        const updated = await enterpriseApi.updateUser(userDraft.username, {
          display_name: userDraft.display_name,
          email: userDraft.email,
          ...(isSelf ? {} : { active: userDraft.active, bindings }),
        });
        setUserDraft(null);
        setNotice(`已更新用户 @${updated.username}`);
      }
      refresh(false);
    } catch (reason) {
      setFormError(enterpriseErrorMessage(reason) || "无法保存用户");
    } finally {
      setSaving(false);
    }
  };

  const resetPassword = async (user: EnterpriseUser) => {
    setBusyUser(user.username);
    setActionError("");
    try {
      const updated = await enterpriseApi.resetPassword(user.username);
      if (updated.temporary_password) {
        setCopied(false);
        setSecret({ title: "密码已重置 · 一次性临时密码", username: updated.username, password: updated.temporary_password });
      }
      setNotice(`已重置 @${user.username} 的密码，旧会话已全部失效`);
      refresh(false);
    } catch (reason) {
      setActionError(enterpriseErrorMessage(reason));
    } finally {
      setBusyUser("");
    }
  };

  const revokeSessions = async (user: EnterpriseUser) => {
    setBusyUser(user.username);
    setActionError("");
    try {
      await enterpriseApi.revokeSessions(user.username);
      setNotice(`已撤销 @${user.username} 的全部会话`);
      refresh(false);
    } catch (reason) {
      setActionError(enterpriseErrorMessage(reason));
    } finally {
      setBusyUser("");
    }
  };

  const revokeSingleSession = async (session: EnterpriseSession) => {
    setBusySession(session.id);
    setActionError("");
    try {
      await enterpriseApi.revokeSession(session.id);
      const self = session.username === principal.username;
      setNotice(self ? "已撤销你的另一个设备会话，当前会话保持登录" : `已撤销 @${session.username} 的一个设备会话`);
      refresh(false);
    } catch (reason) {
      setActionError(enterpriseErrorMessage(reason));
    } finally {
      setBusySession("");
    }
  };

  const openCreateRole = () => {
    setUserDraft(null);
    setFormError("");
    setRoleDraft({ mode: "create", name: "", description: "", permissions: {} });
  };

  const submitRole = async (event: FormEvent) => {
    event.preventDefault();
    if (!roleDraft || saving) return;
    setSaving(true);
    setFormError("");
    const selected = Object.entries(roleDraft.permissions)
      .filter(([, enabled]) => enabled)
      .map(([code]) => code);
    try {
      if (roleDraft.mode === "create") {
        const created = await enterpriseApi.createRole({
          name: roleDraft.name,
          description: roleDraft.description,
          permissions: selected,
        });
        setNotice(`已创建自定义角色「${created.name}」`);
      } else if (roleDraft.id) {
        const updated = await enterpriseApi.updateRole(roleDraft.id, {
          name: roleDraft.name,
          description: roleDraft.description,
          permissions: selected,
        });
        setNotice(`已更新自定义角色「${updated.name}」，权限即时生效`);
      }
      setRoleDraft(null);
      refresh(false);
    } catch (reason) {
      setFormError(enterpriseErrorMessage(reason) || "无法保存角色");
    } finally {
      setSaving(false);
    }
  };

  const deleteRole = async (role: EnterpriseRole) => {
    if (deleteRoleId !== role.id) {
      setDeleteRoleId(role.id);
      return;
    }
    setDeleteRoleId(null);
    setActionError("");
    try {
      await enterpriseApi.deleteRole(role.id);
      setNotice(`已删除自定义角色「${role.name}」`);
      refresh(false);
    } catch (reason) {
      setActionError(enterpriseErrorMessage(reason));
    }
  };

  const copySecret = async () => {
    if (!secret) return;
    try {
      await navigator.clipboard.writeText(secret.password);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  };

  if (loading && snapshot === null) {
    return <div className="ent-inline-state" aria-busy="true"><span className="ent-spinner" aria-hidden="true" />正在加载用户、角色与审计记录…</div>;
  }
  if (!snapshot) {
    return (
      <div className="ent-state-card ent-state-error" role="alert">
        <strong>无法读取权限配置</strong><p>{error || "请求失败"}</p>
        <button type="button" className="ent-btn" onClick={() => refresh()}>重试</button>
      </div>
    );
  }

  const { overview, roles, permissions: permissionCatalog, users, sessions, audit } = snapshot;
  const ttlMinutes = Math.round(overview.session_ttl_seconds / 60);

  return (
    <div className="ent-access">
      {error ? <div className="ent-banner ent-banner-error" role="alert">{error}</div> : null}
      {actionError ? <div className="ent-banner ent-banner-error" role="alert">{actionError}</div> : null}
      {notice ? <div className="ent-banner ent-banner-ok" role="status">{notice}</div> : null}
      {secret ? (
        <div className="ent-secret" role="status" tabIndex={-1} ref={secretRef}>
          <div>
            <strong>{secret.title}</strong>
            <p>仅为 <b>@{secret.username}</b> 显示这一次，关闭后无法再次查看；请通过安全渠道交付，用户首次登录必须立即修改此临时密码。</p>
            <code>{secret.password}</code>
          </div>
          <div className="ent-secret-actions">
            <button type="button" className="ent-btn ent-btn-small" onClick={() => void copySecret()}>{copied ? "已复制" : "复制密码"}</button>
            <button type="button" className="ent-btn ent-btn-ghost ent-btn-small" onClick={() => { setSecret(null); setCopied(false); }}>我已保存，关闭</button>
          </div>
        </div>
      ) : null}

      <div className="ent-stats" aria-label="权限概览">
        <div className="ent-stat ent-stat-mint"><span>活跃目录用户</span><strong>{overview.users.active}<small> / {overview.users.total}</small></strong><em>{overview.users.disabled} 个已停用</em></div>
        <div className="ent-stat ent-stat-blue"><span>角色目录</span><strong>{overview.roles.total}</strong><em>{overview.roles.built_in} 内置 · {overview.roles.custom} 自定义</em></div>
        <div className="ent-stat ent-stat-violet"><span>细粒度权限</span><strong>{overview.permissions}</strong><em>默认拒绝 · 项目作用域</em></div>
        <div className="ent-stat ent-stat-amber"><span>会话有效期</span><strong>{ttlMinutes}<small> 分钟</small></strong><em>{overview.sessions?.active ?? sessions.length} 个活跃会话 · 支持单设备撤销</em></div>
      </div>

      {userDraft ? (
        <form ref={userEditorRef} className="ent-editor" onSubmit={(event) => void submitUser(event)} onKeyDown={(event) => { if (event.key === "Escape") setUserDraft(null); }} aria-label={userDraft.mode === "create" ? "创建目录用户" : `编辑用户 ${userDraft.username}`}>
          <div className="ent-editor-head">
            <div><span className="ent-editor-kicker">{userDraft.mode === "create" ? "NEW DIRECTORY USER" : "EDIT DIRECTORY USER"}</span><h3>{userDraft.mode === "create" ? "新建目录用户" : `编辑 @${userDraft.username}`}</h3></div>
            <button type="button" className="ent-icon-btn" onClick={() => setUserDraft(null)} aria-label="关闭用户编辑">×</button>
          </div>
          <div className="ent-form-grid">
            <label className="ent-field"><span>用户名</span><input value={userDraft.username} onChange={(event) => setUserDraft({ ...userDraft, username: event.target.value })} placeholder="例如 alice.chen" disabled={userDraft.mode === "edit"} autoComplete="off" required pattern="[A-Za-z0-9][A-Za-z0-9._-]{2,63}" /></label>
            <label className="ent-field"><span>显示名</span><input value={userDraft.display_name} onChange={(event) => setUserDraft({ ...userDraft, display_name: event.target.value })} placeholder="名称" maxLength={120} /></label>
            <label className="ent-field"><span>邮箱（可选）</span><input type="email" value={userDraft.email} onChange={(event) => setUserDraft({ ...userDraft, email: event.target.value })} placeholder="name@company.example" maxLength={254} /></label>
            {userDraft.mode === "create" ? (
              <label className="ent-field"><span>初始密码（可选）</span><input type="password" value={userDraft.password} onChange={(event) => setUserDraft({ ...userDraft, password: event.target.value })} placeholder="留空则生成临时强密码（首次登录必须修改）" autoComplete="new-password" /></label>
            ) : null}
            {userDraft.mode === "edit" && userDraft.username !== principal.username ? (
              <label className="ent-check ent-active-check"><input type="checkbox" checked={userDraft.active} onChange={(event) => setUserDraft({ ...userDraft, active: event.target.checked })} /><span>账户启用（取消勾选将立即停用并撤销所有会话）</span></label>
            ) : null}
          </div>
          {userDraft.mode === "create" || userDraft.username !== principal.username ? (
            <fieldset className="ent-bindings">
              <legend>角色与项目作用域</legend>
              <p className="ent-field-hint">系统级权限仅支持全局 <code>*</code>；知识权限可绑定到指定项目列表（逗号分隔）。被委派的管理员只能授予自己已持有的权限范围。</p>
              <div className="ent-binding-grid">
                {roles.filter((role) => role.assignable).map((role) => {
                  const checked = userDraft.bindings[role.id] !== undefined;
                  const requiresGlobal = role.permissions.some((permission) => !permission.startsWith("knowledge.") && permission !== "dashboard.read");
                  return (
                    <div key={role.id} className={`ent-binding ${checked ? "is-checked" : ""}`}>
                      <label className="ent-check"><input type="checkbox" checked={checked} onChange={(event) => {
                        setUserDraft((current) => {
                          if (!current) return current;
                          const next = { ...current.bindings };
                          if (event.target.checked) next[role.id] = "*"; else delete next[role.id];
                          return { ...current, bindings: next };
                        });
                      }} /><span><b>{roleLabel(role)}</b><small>{role.permissions.length} 项权限{requiresGlobal ? " · 需全局绑定" : " · 可限定项目"}</small></span></label>
                      {checked ? (
                        <input aria-label={`${role.name} 项目作用域`} value={userDraft.bindings[role.id] ?? "*"} onChange={(event) => setUserDraft((current) => current ? { ...current, bindings: { ...current.bindings, [role.id]: event.target.value } } : current)} placeholder="* 或 atlas, payments" disabled={requiresGlobal} />
                      ) : null}
                    </div>
                  );
                })}
              </div>
            </fieldset>
          ) : <p className="ent-field-hint">目录用户不能修改自己的角色绑定或停用自己；请让另一位管理员操作。</p>}
          {formError ? <p className="ent-form-error" role="alert">{formError}</p> : null}
          <div className="ent-editor-actions">
            <button type="submit" className="ent-btn ent-btn-primary" disabled={saving}>{saving ? "保存中…" : userDraft.mode === "create" ? "创建用户" : "保存修改"}</button>
            <button type="button" className="ent-btn ent-btn-ghost" onClick={() => setUserDraft(null)}>取消</button>
          </div>
        </form>
      ) : null}

      {roleDraft ? (
        <form ref={roleEditorRef} className="ent-editor" onSubmit={(event) => void submitRole(event)} onKeyDown={(event) => { if (event.key === "Escape") setRoleDraft(null); }} aria-label={roleDraft.mode === "create" ? "创建自定义角色" : "编辑自定义角色"}>
          <div className="ent-editor-head">
            <div><span className="ent-editor-kicker">{roleDraft.mode === "create" ? "NEW CUSTOM ROLE" : "EDIT CUSTOM ROLE"}</span><h3>{roleDraft.mode === "create" ? "创建自定义角色" : `编辑角色 ${roleDraft.name}`}</h3></div>
            <button type="button" className="ent-icon-btn" onClick={() => setRoleDraft(null)} aria-label="关闭角色编辑">×</button>
          </div>
          <div className="ent-form-grid ent-form-grid-two">
            <label className="ent-field"><span>角色名称</span><input value={roleDraft.name} onChange={(event) => setRoleDraft({ ...roleDraft, name: event.target.value })} placeholder="例如：发布审计员" required minLength={2} maxLength={80} /></label>
            <label className="ent-field"><span>说明</span><input value={roleDraft.description} onChange={(event) => setRoleDraft({ ...roleDraft, description: event.target.value })} placeholder="职责与边界" maxLength={400} /></label>
          </div>
          <fieldset className="ent-permissions">
            <legend>权限集合（只能授予你当前已持有的权限）</legend>
            <div className="ent-permission-grid">
              {groupedPermissions.map(([domain, entries]) => (
                <div className="ent-permission-group" key={domain}>
                  <span className="ent-permission-domain">{domain}</span>
                  {entries.map((permission) => (
                    <label className="ent-check ent-permission-item" key={permission.code}>
                      <input
                        type="checkbox"
                        checked={Boolean(roleDraft.permissions[permission.code])}
                        disabled={!owner && !permissions.has(permission.code)}
                        title={!owner && !permissions.has(permission.code) ? "你的身份不持有此权限，不能将其授出" : undefined}
                        onChange={(event) => setRoleDraft((current) => current ? { ...current, permissions: { ...current.permissions, [permission.code]: event.target.checked } } : current)}
                      />
                      <span><b>{permission.label}</b><code>{permission.code}</code><small>{permission.description}</small></span>
                    </label>
                  ))}
                </div>
              ))}
            </div>
          </fieldset>
          {formError ? <p className="ent-form-error" role="alert">{formError}</p> : null}
          <div className="ent-editor-actions">
            <button type="submit" className="ent-btn ent-btn-primary" disabled={saving}>{saving ? "保存中…" : roleDraft.mode === "create" ? "创建角色" : "保存角色"}</button>
            <button type="button" className="ent-btn ent-btn-ghost" onClick={() => setRoleDraft(null)}>取消</button>
          </div>
        </form>
      ) : null}

      <section className="ent-card" aria-labelledby="ent-users-title">
        <div className="ent-card-head">
          <div><span className="ent-card-kicker">DIRECTORY · 身份目录</span><h3 id="ent-users-title">用户与会话</h3></div>
          <div className="ent-toolbar">
            <form className="ent-search-form" onSubmit={(event) => { event.preventDefault(); setLoading(true); setAppliedQuery(query.trim()); }}>
              <input aria-label="搜索用户" placeholder="搜索用户名 / 显示名 / 邮箱" value={query} onChange={(event) => setQuery(event.target.value)} />
              <button type="submit" className="ent-btn ent-btn-small">搜索</button>
            </form>
            <select aria-label="按账户状态筛选" value={statusFilter} onChange={(event) => { setLoading(true); setStatusFilter(event.target.value); }}>
              <option value="">全部状态</option><option value="active">已启用</option><option value="disabled">已停用</option>
            </select>
            <button type="button" className="ent-btn ent-btn-ghost ent-btn-small" onClick={() => refresh()} disabled={loading}>{loading ? "刷新中…" : "刷新"}</button>
            {canManage ? <button type="button" className="ent-btn ent-btn-primary ent-btn-small" onClick={openCreateUser}>＋ 新建用户</button> : null}
          </div>
        </div>
        <div className="ent-table-wrap">
          <table className="ent-table">
            <thead><tr><th>用户</th><th>角色与项目作用域</th><th>状态</th><th>最近登录</th>{canManage ? <th>操作</th> : null}</tr></thead>
            <tbody>
              {users.length === 0 ? <tr><td colSpan={canManage ? 5 : 4} className="ent-empty-cell">没有匹配的目录用户。{canManage ? "点击「新建用户」授予最小权限。" : ""}</td></tr> : users.map((user) => (
                <tr key={user.username} className={!user.active ? "is-disabled" : ""}>
                  <td><div className="ent-user-cell"><span className="ent-mini-avatar" aria-hidden="true">{user.display_name.slice(0, 1).toUpperCase()}</span><div><strong>{user.display_name} {user.username === principal.username ? <em>你</em> : null}</strong><small>@{user.username}{user.email ? ` · ${user.email}` : ""}</small></div></div></td>
                  <td><div className="ent-chip-row">{user.roles.length === 0 ? <span className="ent-muted">未分配角色</span> : user.roles.map((role) => <span className="ent-role-chip" key={role.role_id}><b>{ROLE_LABELS[role.role_id] ?? role.role_name ?? role.role_id}</b><small>{role.projects.includes("*") ? "全局" : role.projects.join(", ")}</small></span>)}</div></td>
                  <td><span className={`ent-status ${user.active ? "is-ok" : "is-off"}`}>{user.active ? "已启用" : "已停用"}</span></td>
                  <td><span className="ent-time">{formatTime(user.last_login_at)}</span></td>
                  {canManage ? <td><div className="ent-row-actions"><button type="button" className="ent-link-btn" onClick={() => openEditUser(user)}>编辑</button>{user.username !== principal.username ? <><button type="button" className="ent-link-btn" disabled={busyUser === user.username} onClick={() => void resetPassword(user)}>重置密码</button><button type="button" className="ent-link-btn" disabled={busyUser === user.username} onClick={() => void revokeSessions(user)}>撤销会话</button></> : null}</div></td> : null}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {snapshot.userCursor ? <button type="button" className="ent-more-btn" disabled={busyUser === "__more__"} onClick={() => void loadMoreUsers()}>{busyUser === "__more__" ? "加载中…" : "加载更多用户"}</button> : null}
      </section>

      <section className="ent-card" aria-labelledby="ent-sessions-title">
        <div className="ent-card-head">
          <div><span className="ent-card-kicker">ACTIVE SESSIONS · 设备会话</span><h3 id="ent-sessions-title">已注册的目录用户会话 <small>{snapshot?.sessionTotal ?? sessions.length}</small></h3></div>
          <button type="button" className="ent-btn ent-btn-ghost ent-btn-small" onClick={() => refresh()} disabled={loading}>{loading ? "刷新中…" : "刷新会话"}</button>
        </div>
        <p className="ent-field-hint">每个目录登录都会注册独立会话；退出只撤销当前设备。管理员可撤销单个设备，无需重置密码或影响其他会话。环境 owner 的会话由既有 ucs1 / ugw1 机制管理，不在此表。</p>
        <div className="ent-table-wrap">
          <table className="ent-table ent-sessions-table">
            <thead><tr><th>用户</th><th>设备 / User-Agent</th><th>来源 IP</th><th>签发时间</th><th>到期时间</th><th>操作</th></tr></thead>
            <tbody>
              {sessions.length === 0 ? <tr><td colSpan={6} className="ent-empty-cell">当前没有活跃的目录用户会话。</td></tr> : sessions.map((session) => {
                const canRevoke = (canManage || session.self) && !session.current;
                return (
                  <tr key={session.id}>
                    <td><div className="ent-user-cell ent-session-user"><div><strong>{session.display_name} {session.self ? <em>你</em> : null}</strong><small>@{session.username} · {session.id.slice(0, 8)}…</small></div></div></td>
                    <td><span className="ent-device" title={session.user_agent || "未知设备"}>{session.user_agent || "未知设备"}</span>{session.current ? <span className="ent-status is-ok">当前浏览器</span> : null}</td>
                    <td><code className="ent-inline-code">{session.client_host || "未知"}</code></td>
                    <td><span className="ent-time">{formatTime(session.created_at)}</span></td>
                    <td><span className="ent-time">{formatTime(session.expires_at_iso)}</span></td>
                    <td>{session.current ? <span className="ent-muted">使用退出登录撤销</span> : canRevoke ? <button type="button" className="ent-link-btn ent-danger-link" disabled={busySession === session.id} onClick={() => void revokeSingleSession(session)}>{busySession === session.id ? "撤销中…" : canManage ? "撤销此会话" : "撤销我的其他设备"}</button> : <span className="ent-muted">无权限</span>}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        {snapshot?.sessionCursor ? <button type="button" className="ent-more-btn" disabled={busyUser === "__sessions__"} onClick={() => void loadMoreSessions()}>{busyUser === "__sessions__" ? "加载中…" : "加载更多会话"}</button> : null}
      </section>

      <section className="ent-card" aria-labelledby="ent-roles-title">
        <div className="ent-card-head">
          <div><span className="ent-card-kicker">ROLES · 角色目录</span><h3 id="ent-roles-title">内置角色与自定义角色</h3></div>
          {canManage ? <button type="button" className="ent-btn ent-btn-secondary ent-btn-small" onClick={openCreateRole}>＋ 自定义角色</button> : null}
        </div>
        <div className="ent-role-grid">
          {roles.map((role) => (
            <article className={`ent-role-card ${role.built_in ? "is-builtin" : "is-custom"}`} key={role.id}>
              <div className="ent-role-head">
                <div><strong>{roleLabel(role)}</strong><code>{role.id}</code></div>
                <span className={`ent-status ${role.built_in ? "is-ok" : "is-scope"}`}>{role.built_in ? "内置" : "自定义"}</span>
              </div>
              <p>{role.description}</p>
              <div className="ent-perm-chips">{role.permissions.map((permission) => <code key={permission}>{permission}</code>)}</div>
              <div className="ent-role-foot">
                <span>{role.assigned_users ?? 0} 个目录用户绑定{role.id === "owner" ? " · 仅限环境账户" : ""}</span>
                {canManage && !role.built_in ? (
                  <span className="ent-role-actions">
                    <button type="button" className="ent-link-btn" onClick={() => { setUserDraft(null); setFormError(""); setRoleDraft(roleDraftFrom(role)); }}>编辑</button>
                    <button type="button" className="ent-link-btn ent-danger-link" onClick={() => void deleteRole(role)}>{deleteRoleId === role.id ? "再次点击确认删除" : "删除"}</button>
                  </span>
                ) : null}
              </div>
            </article>
          ))}
        </div>
        <p className="ent-footnote">{permissionCatalog.length} 项权限定义全部按白名单校验；自定义角色只能组合当前操作者已持有的权限，未知权限与越权授予会被服务端拒绝并写入审计。</p>
      </section>

      <section className="ent-card" aria-labelledby="ent-audit-title">
        <div className="ent-card-head">
          <div><span className="ent-card-kicker">AUDIT TRAIL · 不可变审计</span><h3 id="ent-audit-title">治理审计事件</h3></div>
          {canAudit ? (
            <div className="ent-toolbar">
              <select aria-label="审计结果筛选" value={auditOutcome} onChange={(event) => { setLoading(true); setAuditOutcome(event.target.value); }}>
                <option value="">全部结果</option><option value="success">success</option><option value="denied">denied</option>
              </select>
              <button type="button" className="ent-btn ent-btn-ghost ent-btn-small" onClick={() => refresh()} disabled={loading}>刷新审计</button>
            </div>
          ) : null}
        </div>
        {canAudit ? (
          <>
            <div className="ent-table-wrap">
              <table className="ent-table ent-audit-table">
                <thead><tr><th>时间</th><th>操作者</th><th>动作</th><th>结果</th><th>资源</th></tr></thead>
                <tbody>
                  {audit.items.length === 0 ? <tr><td colSpan={5} className="ent-empty-cell">暂无审计事件。</td></tr> : audit.items.map((event) => (
                    <tr key={event.id}>
                      <td><span className="ent-time">{formatTime(event.at)}</span></td>
                      <td><code className="ent-inline-code">{event.actor}</code></td>
                      <td><strong>{event.action}</strong></td>
                      <td><span className={`ent-status ${event.outcome === "denied" ? "is-danger" : "is-ok"}`}>{event.outcome}</span></td>
                      <td><span>{event.resource_type || "—"}{event.resource_id ? ` · ${event.resource_id}` : ""}</span>{event.project_id ? <small className="ent-project-note">项目 {event.project_id}</small> : null}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {audit.next_cursor ? <button type="button" className="ent-more-btn" disabled={busyUser === "__audit__"} onClick={() => void loadMoreAudit()}>{busyUser === "__audit__" ? "加载中…" : "加载更多审计事件"}</button> : null}
            {audit.truncated_scan ? <p className="ent-footnote">扫描窗口达到上限；请使用筛选条件缩小范围。</p> : null}
          </>
        ) : <div className="ent-empty-cell">当前角色没有 <code>audit.read</code> 权限，不能读取审计日志。</div>}
      </section>
    </div>
  );
}
