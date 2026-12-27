/**
 * Bilingual copy for the enterprise solution section of the product overview.
 *
 * The governance walkthrough is illustrative, but every scenario mirrors a
 * rule enforced by the runtime:
 * - access: `crates/uc-types/src/governance/policy.rs` (principal ceilings,
 *   project-scoped grants and the human-approval gate for high-impact tools);
 * - knowledge: `python/ultimate_agents/knowledge/gate.py` and `pages.py`
 *   (evidence-gated promotion, revision binding and versioned page lifecycle).
 *
 * Keep the two languages structurally identical: the section indexes both
 * bundles with the same keys and switches language without remounting.
 */
import type { ProductLanguage } from "./productPageCopy.ts";

const zh = {
  kicker: "企业级解决方案 · ENTERPRISE SOLUTIONS",
  line1: "企业级智能体，",
  line2: "从可控、可信开始。",
  paragraph:
    "当智能体进入真实组织，挑战不只在模型能力。UltimateAgents 把权限管控与知识库管理做成运行时的一部分：该放行的精确放行，该沉淀的经过证据验证，不该发生的在工具执行前被拦下。",
  principles: ["默认拒绝", "最小权限", "人工在环", "证据优先"],
  dashboardLink: "打开企业治理控制台",
  consoleLabel: "企业治理控制台",
  consoleMeta: "场景演练 · 基于当前规则的能力示意，非实时策略结果",
  access: {
    eyebrow: "ACCESS CONTROL",
    title: "权限管控",
    badge: "默认拒绝",
    lead: "每一次工具调用，都先经过独立授权。",
    summary:
      "身份、权限、项目范围与人工审批各自检查；委派只能收窄，不能放大，一次批准也不会变成长期通行证。",
    scenarioAria: "权限管控演练场景",
    actorLabel: "主体",
    requestLabel: "请求",
    controlsLabel: "内置控制点",
    controls: ["主体天花板", "委托收窄", "一次性审批", "未知工具默认拒绝"],
    scenarios: [
      {
        id: "approval",
        tab: "高危审批",
        actor: "user:operator",
        request: "scale_workers · 扩缩工作节点",
        verdict: "等待人工审批",
        verdictTone: "hold",
        code: "TOOL_REQUIRES_HUMAN_APPROVAL",
        reason:
          "即使操作员持有 worker_scale 权限，扩缩容仍会触发人工审批。一次批准只解锁一次工作节点池调整，不会变成长期通行证。",
        guards: [
          { label: "身份", value: "已认证操作员", tone: "pass" },
          { label: "权限", value: "已授予 worker_scale", tone: "pass" },
          { label: "范围", value: "全局授权", tone: "pass" },
          { label: "审批", value: "等待一次性批准", tone: "hold" },
        ],
      },
      {
        id: "ceiling",
        tab: "身份上限",
        actor: "agent:uc-worker",
        request: "scale_workers · 申请扩缩工作节点",
        verdict: "拒绝",
        verdictTone: "deny",
        code: "FORBIDDEN_PRINCIPAL_KIND",
        reason:
          "agent 与 worker 永远不能持有 worker_scale、授权签发与撤销或自主执行类权限。这是不可通过配置放宽的结构性上限，审批也无法绕过。",
        guards: [
          { label: "身份", value: "agent 工作智能体", tone: "pass" },
          { label: "动作映射", value: "scale_workers → worker_scale", tone: "pass" },
          { label: "主体天花板", value: "agent 不可持有", tone: "block" },
          { label: "判定", value: "直接拒绝", tone: "block" },
        ],
      },
      {
        id: "scope",
        tab: "项目隔离",
        actor: "service:release-bot",
        request: "git_push · project:payments",
        verdict: "拒绝",
        verdictTone: "deny",
        code: "MISSING_PERMISSION",
        reason:
          "同一项 merge_grant 授权只对 project:atlas 生效。请求指向 project:payments，或根本没有携带项目上下文时，都会被拒绝。",
        guards: [
          { label: "身份", value: "service:release-bot", tone: "pass" },
          { label: "授权记录", value: "merge_grant · 仅 project:atlas", tone: "pass" },
          { label: "请求范围", value: "project:payments", tone: "block" },
          { label: "判定", value: "范围不匹配 · 拒绝", tone: "block" },
        ],
      },
    ],
  },
  knowledge: {
    eyebrow: "KNOWLEDGE BASE",
    title: "知识库管理",
    badge: "证据优先",
    lead: "知识先经过证据，再被团队复用。",
    summary:
      "尝试、证据、声明与版本化页面分层管理：未验证的猜测留在当前尝试，只有经门禁确认的结论才会进入图谱、仓库知识与后续上下文。",
    scenarioAria: "知识库管理演练场景",
    actorLabel: "主体",
    requestLabel: "请求",
    controlsLabel: "内置控制点",
    controls: ["证据门禁", "版本化页面", "锁定 / 撤回", "预算内检索"],
    scenarios: [
      {
        id: "verified",
        tab: "证据晋升",
        actor: "MergeArbiter · integration receipt",
        request: "合并 + 推送回执 · 仓库修订绑定",
        verdict: "晋升为仓库知识",
        verdictTone: "allow",
        code: "GATE_PASS → REPOSITORY",
        reason:
          "成功的尝试、显式 PASS 验证、匹配的修订版本，以及合并与推送回执同时成立，声明才从图谱晋升为仓库知识，并触发仓库知识页重建。",
        guards: [
          { label: "尝试", value: "成功且未过期", tone: "pass" },
          { label: "验证", value: "PASS · 修订匹配", tone: "pass" },
          { label: "集成", value: "合并 + 推送回执", tone: "pass" },
          { label: "晋升", value: "GRAPH → REPOSITORY", tone: "pass" },
        ],
      },
      {
        id: "blocked",
        tab: "门禁拦截",
        actor: "claim:delivery · attempt 7",
        request: "晋升申请 · GRAPH",
        verdict: "拒绝晋升",
        verdictTone: "deny",
        code: "VALIDATION_MISSING",
        reason:
          "一次运行结束，不等于结论成立。缺少显式 PASS 验证或修订版本不匹配时，门禁拒绝晋升且不改写原声明；它继续保持 Attempt 可见范围。",
        guards: [
          { label: "尝试", value: "尝试已结束", tone: "pass" },
          { label: "验证证据", value: "无 PASS 记录", tone: "block" },
          { label: "晋升目标", value: "GRAPH", tone: "muted" },
          { label: "可见范围", value: "保持 ATTEMPT", tone: "muted" },
        ],
      },
      {
        id: "versioned",
        tab: "版本与撤权",
        actor: "KnowledgePages · repository atlas",
        request: "按权威证据重建仓库知识页",
        verdict: "派生、版本化、可撤回",
        verdictTone: "info",
        code: "DERIVED PROJECTION · REVISION-BOUND",
        reason:
          "知识页从权威证据声明派生并绑定修订版本，可被取代、撤回或锁定；锁定页面拒绝自动改写，解除锁定必须由显式人工操作。",
        guards: [
          { label: "来源", value: "声明 + 证据 ID", tone: "pass" },
          { label: "版本", value: "内容变化才递增", tone: "pass" },
          { label: "生命周期", value: "生效 / 被取代 / 已撤回", tone: "pass" },
          { label: "保护", value: "锁定页拒绝自动改写", tone: "hold" },
        ],
      },
    ],
  },
  footnote:
    "权限判定与知识门禁彼此独立：高相关不等于有权限，有权限也不等于内容为真。知识治理通过 UC_KNOWLEDGE_STAGE 分阶段启用；权限快照为空时默认拒绝。",
  rollout: {
    kicker: "企业落地路径",
    title: "从一条基线策略，到组织级知识资产。",
    steps: [
      {
        title: "建立基线",
        detail: "从空策略默认拒绝出发，只授予身份完成工作所需的最小权限，并明确主体上限。",
      },
      {
        title: "隔离试点",
        detail:
          "用项目作用域和受控知识阶段先跑一个团队；影子采集不改变提示词，再逐步开放恢复与图谱复用。",
      },
      {
        title: "规模化运营",
        detail:
          "把高危动作交给一次性人工审批，把可复用结论交给证据门禁与版本化页面，并按预算注入上下文。",
      },
    ],
  },
};

const en: typeof zh = {
  kicker: "ENTERPRISE SOLUTIONS · GOVERNANCE BY DESIGN",
  line1: "Enterprise agents begin",
  line2: "with control and trust.",
  paragraph:
    "When agents enter a real organization, the challenge goes beyond model capability. UltimateAgents builds access control and knowledge management into the runtime: permit exactly what should run, admit only evidence-backed knowledge, and stop what should never happen before a tool executes.",
  principles: ["Deny by default", "Least privilege", "Human in the loop", "Evidence first"],
  dashboardLink: "Open governance console",
  consoleLabel: "Enterprise governance console",
  consoleMeta: "Scenario walkthrough · illustrative rules, not a live policy result",
  access: {
    eyebrow: "ACCESS CONTROL",
    title: "Access control",
    badge: "Deny by default",
    lead: "Every tool call earns its own authorization.",
    summary:
      "Identity, permission, project scope and human approval are checked separately. Delegation can narrow authority, never widen it, and one approval never becomes a standing pass.",
    scenarioAria: "Access control walkthrough scenarios",
    actorLabel: "Principal",
    requestLabel: "Request",
    controlsLabel: "Built-in controls",
    controls: ["Principal ceilings", "Narrowed delegation", "One-time approval", "Unknown tools denied"],
    scenarios: [
      {
        id: "approval",
        tab: "High-risk approval",
        actor: "user:operator",
        request: "scale_workers · resize worker pool",
        verdict: "Human approval required",
        verdictTone: "hold",
        code: "TOOL_REQUIRES_HUMAN_APPROVAL",
        reason:
          "Even an operator holding worker_scale needs human sign-off for this action. One approval unlocks exactly one worker-pool resize; it never becomes a standing pass.",
        guards: [
          { label: "Identity", value: "Authenticated operator", tone: "pass" },
          { label: "Permission", value: "worker_scale granted", tone: "pass" },
          { label: "Scope", value: "Global grant", tone: "pass" },
          { label: "Approval", value: "Awaiting one-time sign-off", tone: "hold" },
        ],
      },
      {
        id: "ceiling",
        tab: "Principal ceiling",
        actor: "agent:uc-worker",
        request: "scale_workers · request a pool resize",
        verdict: "Denied",
        verdictTone: "deny",
        code: "FORBIDDEN_PRINCIPAL_KIND",
        reason:
          "Agents and workers can never hold worker_scale, mandate issuance or revocation, or autonomous-execution permissions. This structural ceiling cannot be widened by configuration, and approval does not bypass it.",
        guards: [
          { label: "Identity", value: "agent · work agent", tone: "pass" },
          { label: "Action map", value: "scale_workers → worker_scale", tone: "pass" },
          { label: "Ceiling", value: "agent may never hold it", tone: "block" },
          { label: "Decision", value: "Denied outright", tone: "block" },
        ],
      },
      {
        id: "scope",
        tab: "Project isolation",
        actor: "service:release-bot",
        request: "git_push · project:payments",
        verdict: "Denied",
        verdictTone: "deny",
        code: "MISSING_PERMISSION",
        reason:
          "The same merge_grant is valid only for project:atlas. A request that targets project:payments, or omits project context entirely, is denied.",
        guards: [
          { label: "Identity", value: "service:release-bot", tone: "pass" },
          { label: "Grant", value: "merge_grant · project:atlas only", tone: "pass" },
          { label: "Request scope", value: "project:payments", tone: "block" },
          { label: "Decision", value: "Scope mismatch · deny", tone: "block" },
        ],
      },
    ],
  },
  knowledge: {
    eyebrow: "KNOWLEDGE BASE",
    title: "Knowledge management",
    badge: "Evidence first",
    lead: "Knowledge earns its way into the team.",
    summary:
      "Attempts, evidence, claims and versioned pages are managed as separate layers. Unverified guesses stay with the current attempt; only gate-approved findings reach the graph, repository knowledge and later context.",
    scenarioAria: "Knowledge management walkthrough scenarios",
    actorLabel: "Principal",
    requestLabel: "Request",
    controlsLabel: "Built-in controls",
    controls: ["Evidence gate", "Versioned pages", "Lock / retract", "Budgeted retrieval"],
    scenarios: [
      {
        id: "verified",
        tab: "Evidence promotion",
        actor: "MergeArbiter · integration receipt",
        request: "Merge + push receipts · bind repository revision",
        verdict: "Promoted to repository",
        verdictTone: "allow",
        code: "GATE_PASS → REPOSITORY",
        reason:
          "Only when a successful attempt, explicit PASS validation, a matching revision and merge plus push receipts all agree does a claim move from graph to repository knowledge and trigger a page rebuild.",
        guards: [
          { label: "Attempt", value: "Succeeded and fresh", tone: "pass" },
          { label: "Validation", value: "PASS · revision matches", tone: "pass" },
          { label: "Integration", value: "Merge + push receipts", tone: "pass" },
          { label: "Promotion", value: "GRAPH → REPOSITORY", tone: "pass" },
        ],
      },
      {
        id: "blocked",
        tab: "Gate refusal",
        actor: "claim:delivery · attempt 7",
        request: "Promotion request · GRAPH",
        verdict: "Promotion denied",
        verdictTone: "deny",
        code: "VALIDATION_MISSING",
        reason:
          "A finished run is not a proven conclusion. Without explicit PASS validation or a matching revision, the gate denies promotion without mutating the claim; it stays visible only to the attempt.",
        guards: [
          { label: "Attempt", value: "Finished", tone: "pass" },
          { label: "Validation", value: "No PASS record", tone: "block" },
          { label: "Target", value: "GRAPH", tone: "muted" },
          { label: "Visibility", value: "Remains ATTEMPT", tone: "muted" },
        ],
      },
      {
        id: "versioned",
        tab: "Version & retract",
        actor: "KnowledgePages · repository atlas",
        request: "Rebuild repository knowledge page",
        verdict: "Derived, versioned, retractable",
        verdictTone: "info",
        code: "DERIVED PROJECTION · REVISION-BOUND",
        reason:
          "Pages are derived from authoritative claims and pinned to a revision. They can be superseded, retracted or locked; a locked page refuses automatic rewrites, and unlocking requires an explicit human action.",
        guards: [
          { label: "Sources", value: "Claims + evidence IDs", tone: "pass" },
          { label: "Version", value: "Bumps only on change", tone: "pass" },
          { label: "Lifecycle", value: "Active / superseded / retracted", tone: "pass" },
          { label: "Protection", value: "Locked pages refuse rewrites", tone: "hold" },
        ],
      },
    ],
  },
  footnote:
    "Authorization and knowledge gates are independent: relevance is not permission, and permission is not truth. Knowledge governance rolls out in stages through UC_KNOWLEDGE_STAGE; an empty policy snapshot denies by default.",
  rollout: {
    kicker: "ADOPTION PATH",
    title: "From one policy baseline to shared organizational knowledge.",
    steps: [
      {
        title: "Set the baseline",
        detail:
          "Start from deny-by-default. Grant each identity only the least authority its work requires, and keep principal ceilings fixed.",
      },
      {
        title: "Pilot in isolation",
        detail:
          "Run one team behind project scopes and a controlled knowledge stage. Shadow capture changes no prompts before recovery and graph reuse are opened.",
      },
      {
        title: "Scale with evidence",
        detail:
          "Route high-impact actions through one-time human approvals, admit reusable findings through the evidence gate and versioned pages, and inject context within budget.",
      },
    ],
  },
};

export const ENTERPRISE_SOLUTIONS_COPY: Record<ProductLanguage, typeof zh> = { zh, en };

export type EnterprisePillarCopy = typeof zh.access;
export type EnterpriseScenarioCopy = EnterprisePillarCopy["scenarios"][number];
