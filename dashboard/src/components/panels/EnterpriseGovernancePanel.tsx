import { useCallback, useEffect, useState, type FormEvent } from "react";
import { enterpriseApi, enterpriseErrorMessage, type EnterpriseMe } from "@/lib/enterpriseApi";
import { notifyAuthSessionUpdated, storeSession } from "@/lib/authStorage";
import { EnterpriseAccessPanel } from "@/components/panels/EnterpriseAccessPanel";
import { EnterpriseKnowledgePanel } from "@/components/panels/EnterpriseKnowledgePanel";
import "../../styles/enterpriseConsole.css";

type EnterpriseTab = "access" | "knowledge";

/**
 * Enterprise governance workspace for the operations dashboard.
 *
 * Identity comes from `/dashboard/api/enterprise/me`; tabs are rendered only
 * when the principal holds at least one relevant permission. Directory-user
 * sessions are explicitly labelled REST-only RBAC sessions: they never hold
 * the shared Gateway capability and cannot start Gateway transports.
 */
export function EnterpriseGovernancePanel() {
  const [me, setMe] = useState<EnterpriseMe | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [nonce, setNonce] = useState(0);
  const [selectedTab, setSelectedTab] = useState<EnterpriseTab | null>(null);
  const [passwordOpen, setPasswordOpen] = useState(false);
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [passwordBusy, setPasswordBusy] = useState(false);
  const [passwordError, setPasswordError] = useState("");
  const [passwordNotice, setPasswordNotice] = useState("");
  const passwordForced = Boolean(me?.principal.must_change_password);

  useEffect(() => {
    const controller = new AbortController();
    enterpriseApi
      .me(controller.signal)
      .then((result) => {
        if (controller.signal.aborted) return;
        setMe(result);
        setError("");
      })
      .catch((reason: unknown) => {
        if (controller.signal.aborted) return;
        setMe(null);
        setError(enterpriseErrorMessage(reason) || "无法读取企业治理身份");
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [nonce]);

  const refreshIdentity = useCallback(() => {
    setLoading(true);
    setError("");
    setNonce((value) => value + 1);
  }, []);

  const changeOwnPassword = async (event: FormEvent) => {
    event.preventDefault();
    if (passwordBusy) return;
    setPasswordError("");
    if (newPassword !== confirmPassword) {
      setPasswordError("两次输入的新密码不一致");
      return;
    }
    setPasswordBusy(true);
    const rotatedForcedPassword = passwordForced;
    try {
      const rotated = await enterpriseApi.changeOwnPassword({
        current_password: currentPassword,
        new_password: newPassword,
      });
      // The server invalidated the previous generation immediately. Replace
      // the stored Dashboard bearer so subsequent API calls and logout use the
      // fresh RBAC session; directory users never receive a Gateway bearer.
      storeSession(
        rotated.access_token,
        "",
        rotated.expires_at * 1000,
        null,
        null,
      );
      notifyAuthSessionUpdated({
        expiresAtMs: rotated.expires_at * 1000,
        expiresIn: rotated.expires_in,
      });
      setCurrentPassword("");
      setNewPassword("");
      setConfirmPassword("");
      setPasswordOpen(false);
      setMe((current) => current ? {
        ...current,
        principal: { ...current.principal, must_change_password: false },
      } : current);
      setPasswordNotice(rotatedForcedPassword
        ? "临时密码已更换，全部旧会话已失效；治理权限现已开放，当前浏览器使用新的 RBAC 会话。"
        : "密码已更新，旧会话已全部失效；当前浏览器已切换到新的 RBAC 会话。");
    } catch (reason) {
      setPasswordError(enterpriseErrorMessage(reason) || "密码更新失败");
    } finally {
      setPasswordBusy(false);
    }
  };

  if (loading && me === null) {
    return (
      <div className="ent-governance" aria-busy="true">
        <div className="ent-state-card"><span className="ent-spinner" aria-hidden="true" />正在加载企业治理会话与权限…</div>
      </div>
    );
  }

  if (me === null) {
    return (
      <div className="ent-governance">
        <div className="ent-state-card ent-state-error" role="alert">
          <strong>企业治理控制台不可用</strong>
          <p>{error || "无法验证当前会话。"}</p>
          <button type="button" className="ent-btn" onClick={refreshIdentity}>重试</button>
        </div>
      </div>
    );
  }

  const principal = me.principal;
  const temporaryPasswordDeadline = passwordForced && principal.temporary_password_expires_at
    ? new Date(principal.temporary_password_expires_at * 1000).toLocaleString("zh-CN", {
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    })
    : "";
  const permissions = new Set(principal.permissions);
  const owner = principal.kind === "owner";
  const canAccess = owner || permissions.has("access.read");
  const canKnowledge = owner || Array.from(permissions).some((permission) => permission.startsWith("knowledge."));
  const availableTabs: Array<{ id: EnterpriseTab; label: string; hint: string; icon: string }> = [
    ...(canAccess ? [{ id: "access" as const, label: "权限管控", hint: "用户 · 角色 · 审计", icon: "⬡" }] : []),
    ...(canKnowledge ? [{ id: "knowledge" as const, label: "知识库管理", hint: "草稿 · 评审 · 发布", icon: "▤" }] : []),
  ];
  const activeTab: EnterpriseTab | null =
    availableTabs.length === 0 ? null : selectedTab && availableTabs.some((tab) => tab.id === selectedTab)
      ? selectedTab
      : availableTabs[0]!.id;
  const roleNames = principal.roles.filter((role) => role.role_id !== "owner").map((role) => role.role_name || role.role_id);

  const selectAdjacentTab = (direction: 1 | -1) => {
    if (availableTabs.length < 2 || activeTab === null) return;
    const current = availableTabs.findIndex((tab) => tab.id === activeTab);
    setSelectedTab(availableTabs[(current + direction + availableTabs.length) % availableTabs.length]!.id);
  };

  return (
    <div className="ent-governance">
      <header className="ent-hero">
        <div className="ent-hero-copy">
          <span className="ent-kicker">ENTERPRISE GOVERNANCE · 企业控制面</span>
          <h2>把权限边界与团队知识，放在同一张控制台里。</h2>
          <p>
            用户与角色、项目作用域和审计日志在这里管理；知识经过起草、独立评审与发布门禁后，才会进入检索与提示词上下文。
            <span className="ent-hero-distinct">授权判定与知识真实性彼此独立。</span>
          </p>
        </div>
        <div className="ent-identity" aria-label="当前企业治理身份">
          <span className="ent-avatar" aria-hidden="true">{principal.display_name.slice(0, 1).toUpperCase()}</span>
          <div className="ent-identity-copy">
            <strong>{principal.display_name}</strong>
            <small>@{principal.username} · {owner ? "OWNER 环境账户" : "目录用户 · RBAC"}</small>
            <div className="ent-identity-roles">
              {(roleNames.length > 0 ? roleNames : ["无角色绑定"]).map((name) => <span key={name}>{name}</span>)}
            </div>
          </div>
          <div className="ent-identity-meta">
            <span><b>{principal.permissions.length}</b> 项授权</span>
            <div className="ent-identity-actions">
              {me.auth_mode === "rbac" && !passwordForced ? (
                <button type="button" className="ent-link-btn" onClick={() => { setPasswordOpen((open) => !open); setPasswordError(""); setPasswordNotice(""); }} aria-expanded={passwordOpen}>修改密码</button>
              ) : null}
              <button type="button" className="ent-icon-btn" onClick={refreshIdentity} title="刷新身份与权限" aria-label="刷新身份与权限">↻</button>
            </div>
          </div>
        </div>
      </header>

      {passwordNotice ? <div className="ent-banner ent-banner-ok" role="status">{passwordNotice}</div> : null}
      {me.auth_mode === "rbac" && (passwordOpen || passwordForced) ? (
        <form className={`ent-editor ent-password-editor${passwordForced ? " is-forced" : ""}`} onSubmit={(event) => void changeOwnPassword(event)} aria-label={passwordForced ? "首次登录必须修改临时密码" : "修改我的密码"}>
          <div className="ent-editor-head">
            <div><span className="ent-editor-kicker">{passwordForced ? "PASSWORD CHANGE REQUIRED" : "SELF-SERVICE CREDENTIAL"}</span><h3>{passwordForced ? "首次登录：请先设置自己的密码" : "修改我的密码"}</h3></div>
            {!passwordForced ? <button type="button" className="ent-icon-btn" onClick={() => setPasswordOpen(false)} aria-label="关闭修改密码">×</button> : null}
          </div>
          <p className="ent-field-hint">{passwordForced ? `管理员交付的初始/临时密码仅用于首次登录${temporaryPasswordDeadline ? `（有效期至 ${temporaryPasswordDeadline}，逾期需联系管理员重新签发）` : ""}。完成改密前只能访问本页面与退出登录，其他治理 API 均返回 403。 ` : ""}至少 12 个字符，包含大写、小写、数字、符号中的至少三类，且不能包含用户名。更新成功后所有旧会话立即失效，当前浏览器自动换用新会话。</p>
          <div className="ent-form-grid">
            <label className="ent-field"><span>{passwordForced ? "临时密码" : "当前密码"}</span><input type="password" autoComplete="current-password" value={currentPassword} onChange={(event) => setCurrentPassword(event.target.value)} required autoFocus={passwordForced} /></label>
            <label className="ent-field"><span>新密码</span><input type="password" autoComplete="new-password" value={newPassword} onChange={(event) => setNewPassword(event.target.value)} required minLength={12} maxLength={256} /></label>
            <label className="ent-field"><span>确认新密码</span><input type="password" autoComplete="new-password" value={confirmPassword} onChange={(event) => setConfirmPassword(event.target.value)} required minLength={12} maxLength={256} /></label>
          </div>
          {passwordError ? <p className="ent-form-error" role="alert">{passwordError}</p> : null}
          <div className="ent-editor-actions">
            <button type="submit" className="ent-btn ent-btn-primary" disabled={passwordBusy}>{passwordBusy ? "更新中…" : passwordForced ? "设置新密码并继续" : "更新密码并轮换会话"}</button>
            {!passwordForced ? <button type="button" className="ent-btn ent-btn-ghost" onClick={() => { setPasswordOpen(false); setPasswordError(""); }}>取消</button> : null}
          </div>
        </form>
      ) : null}

      {me.auth_mode === "rbac" ? (
        <p className="ent-session-note" role="note">
          <span aria-hidden="true">ⓘ</span>
          当前为目录用户会话：仅通过受 RBAC 管控的 Dashboard REST 治理面访问；不持有共享 Gateway capability，也不会启动 gRPC-Web 传输。
          每次权限/会话代数变化都会立即生效。
        </p>
      ) : null}

      {passwordForced ? (
        <div className="ent-state-card ent-password-gate" role="status">
          <strong>请先完成临时密码更换</strong>
          <p>在设置自己的密码之前，治理数据、检索、审计与写操作均被服务端拦截，避免临时密码长期留存。退出后可稍后使用临时密码继续完成此步骤。</p>
        </div>
      ) : availableTabs.length > 0 ? (
        <>
          <div className="ent-tabs" role="tablist" aria-label="企业治理视图" onKeyDown={(event) => {
            if (event.key === "ArrowRight") { event.preventDefault(); selectAdjacentTab(1); }
            if (event.key === "ArrowLeft") { event.preventDefault(); selectAdjacentTab(-1); }
          }}>
            {availableTabs.map((tab) => (
              <button
                key={tab.id}
                type="button"
                role="tab"
                id={`ent-tab-${tab.id}`}
                aria-selected={activeTab === tab.id}
                aria-controls={`ent-panel-${tab.id}`}
                tabIndex={activeTab === tab.id ? 0 : -1}
                className={`ent-tab ${activeTab === tab.id ? "is-active" : ""}`}
                onClick={() => setSelectedTab(tab.id)}
              >
                <span className="ent-tab-icon" aria-hidden="true">{tab.icon}</span>
                <span><strong>{tab.label}</strong><small>{tab.hint}</small></span>
              </button>
            ))}
          </div>
          {activeTab === "access" && canAccess ? (
            <div id="ent-panel-access" role="tabpanel" aria-labelledby="ent-tab-access" className="ent-tab-panel">
              <EnterpriseAccessPanel me={me} />
            </div>
          ) : null}
          {activeTab === "knowledge" && canKnowledge ? (
            <div id="ent-panel-knowledge" role="tabpanel" aria-labelledby="ent-tab-knowledge" className="ent-tab-panel">
              <EnterpriseKnowledgePanel me={me} />
            </div>
          ) : null}
        </>
      ) : (
        <div className="ent-state-card ent-state-empty">
          <strong>当前账户没有企业治理权限</strong>
          <p>请联系企业管理员为你的角色绑定 <code>access.read</code> 或 <code>knowledge.read</code>。权限按最小范围授予，变更即时生效。</p>
        </div>
      )}
    </div>
  );
}
