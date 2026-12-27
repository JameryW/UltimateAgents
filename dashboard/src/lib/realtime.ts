/**
 * Realtime decision studio — pure parsing, labels and presentation helpers.
 *
 * The dashboard view reads only live Gateway/Valen projections through the
 * same-origin API. These helpers never invent a decision: malformed or offline
 * responses surface as explicit errors/states so the studio can show exactly
 * what happened.
 */

export type ServiceTone = "online" | "offline" | "loading";

export interface GatewayOverview {
  configuredUrl: string;
  reachable: boolean;
  status: string;
  transport: string;
  sessions: number;
  maxSessions: number;
  error: string | null;
}

export interface DecisionOverview {
  configuredUrl: string;
  reachable: boolean;
  loaded: boolean;
  model: string;
  status: string;
  device: string;
  gpu: string;
  quantization: string;
  source: string;
  vramAllocatedGib: number | null;
  vramReservedGib: number | null;
  vramTotalGib: number | null;
  maxImageEdge: number | null;
  minClickConfidence: number | null;
  minIntentConfidence: number | null;
  loadSeconds: number | null;
  warmupSeconds: number | null;
  error: string | null;
  loadError: string | null;
}

export interface RealtimeOverview {
  checkedAt: string;
  gateway: GatewayOverview;
  decision: DecisionOverview;
}

export interface SessionStats {
  instructionsReceived: number;
  resultsSucceeded: number;
  commandsIssued: number;
  framesReceived: number;
}

export interface SessionMedia {
  audioPacketsIn: number;
  audioPacketsOut: number;
  videoPacketsIn: number;
  videoPacketsOut: number;
  dataMessagesIn: number;
  dataMessagesOut: number;
}

export interface RealtimeSession {
  id: string;
  state: string;
  connectionState: string;
  closeReason: string | null;
  instructionVersion: number;
  pendingResults: number;
  safetyActive: boolean;
  ageMs: number;
  stats: SessionStats;
  media: SessionMedia;
}

export interface DecisionTarget {
  bbox: [number, number, number, number];
  point: [number, number];
  confidence: number;
}

export interface DecisionImageInfo {
  source: string;
  originalSize: [number, number] | null;
  modelSize: [number, number] | null;
}

export interface RealtimeDecision {
  decisionId: string;
  model: string;
  action: "click" | "label";
  intent: string;
  confidence: number;
  intentConfidence: number;
  intentThreshold: number;
  targetQuery: string | null;
  target: DecisionTarget | null;
  pixel: { x: number; y: number } | null;
  minClickConfidence: number;
  fallbackReason: string | null;
  commands: Array<Record<string, unknown>>;
  latencyMs: number | null;
  image: DecisionImageInfo | null;
  inputTokens: number | null;
}

export interface PresetPrompt {
  id: string;
  label: string;
  prompt: string;
  expectation: string;
  tone: "mint" | "blue" | "amber" | "violet" | "rose";
}

export const STATUS_REQUEST_TIMEOUT_MS = 7_000;
export const DECISION_REQUEST_TIMEOUT_MS = 125_000;

export class RequestTimeoutError extends Error {
  constructor() {
    super("请求超时，请重试");
    this.name = "RequestTimeoutError";
  }
}

/**
 * Fetch with a client-side deadline while still honouring a caller's signal.
 * The internal controller distinguishes our timeout from an intentional abort
 * (unmount, replaced upload, or a newer request).
 */
export async function fetchWithTimeout(
  input: RequestInfo | URL,
  init: RequestInit = {},
  timeoutMs = DECISION_REQUEST_TIMEOUT_MS,
  fetcher: typeof fetch = fetch,
): Promise<Response> {
  const controller = new AbortController();
  const external = init.signal;
  let timedOut = false;
  const forwardAbort = () => controller.abort();
  if (external) {
    if (external.aborted) controller.abort();
    else external.addEventListener("abort", forwardAbort, { once: true });
  }
  const timer = globalThis.setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  try {
    return await fetcher(input, { ...init, signal: controller.signal });
  } catch (error) {
    if (timedOut) throw new RequestTimeoutError();
    throw error;
  } finally {
    globalThis.clearTimeout(timer);
    external?.removeEventListener("abort", forwardAbort);
  }
}

/** Monotonic token gate for async selections (uploads, restores, requests). */
export class LatestTaskGate {
  private current = 0;

  begin(): number {
    this.current += 1;
    return this.current;
  }

  invalidate(): void {
    this.current += 1;
  }

  isCurrent(token: number): boolean {
    return token === this.current;
  }
}

export interface AutoRunDemoState {
  alreadyRan: boolean;
  imageIsBundledDemo: boolean;
  decisionOnline: boolean;
  hasDecision: boolean;
  pending: boolean;
  hasError: boolean;
}

/** First-visit auto-run is valid only for the bundled synthetic demo frame. */
export function shouldAutoRunDemo(state: AutoRunDemoState): boolean {
  return (
    !state.alreadyRan
    && state.imageIsBundledDemo
    && state.decisionOnline
    && !state.hasDecision
    && !state.pending
    && !state.hasError
  );
}

export const PRESET_PROMPTS: readonly PresetPrompt[] = [
  {
    id: "appearance-zh",
    label: "定位外观",
    prompt: "点击 外观 按钮",
    expectation: "意图 new + 定位命中 → move → click",
    tone: "mint",
  },
  {
    id: "save-en",
    label: "English grounding",
    prompt: "Click on the Save button",
    expectation: "英文指令 → 右侧下方 Save 按钮",
    tone: "blue",
  },
  {
    id: "missing-target",
    label: "低置信保护",
    prompt: "点击不存在的量子引擎按钮",
    expectation: "即使意图明确，低置信也只输出 label",
    tone: "amber",
  },
  {
    id: "background-chat",
    label: "背景闲聊",
    prompt: "The weather is nice today.",
    expectation: "background → 仅记录，不执行点击",
    tone: "violet",
  },
  {
    id: "pause",
    label: "暂停确认",
    prompt: "暂停一下，等我确认",
    expectation: "pause → 仅 label，不产生鼠标动作",
    tone: "rose",
  },
] as const;

const INTENT_LABELS: Record<string, string> = {
  new_instruction: "新指令",
  correction: "修正指令",
  pause: "暂停",
  stop: "停止",
  background: "背景 / 非指令",
};

const FALLBACK_LABELS: Record<string, string> = {
  low_grounding_confidence: "目标定位置信度不足",
  intent_not_actionable: "意图不可执行",
  low_intent_confidence: "意图判断置信度不足",
  not_a_click_instruction: "非点击类指令",
  no_grounding: "缺少定位结果",
};

const QUANTIZATION_LABELS: Record<string, string> = {
  "4bit": "4-bit NF4",
  "8bit": "8-bit INT8",
  none: "BF16 原生",
  auto: "自动选择",
};

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function num(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function int(value: unknown, fallback = 0): number {
  const parsed = num(value);
  return parsed === null ? fallback : Math.trunc(parsed);
}

function str(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function bool(value: unknown): boolean {
  return value === true;
}

export function gatewayStatusText(gateway: GatewayOverview): string {
  if (!gateway.reachable) return gateway.error ? `离线 · ${gateway.error}` : "离线";
  return `${gateway.sessions} / ${gateway.maxSessions} 会话`;
}

export function decisionStatusText(decision: DecisionOverview): string {
  if (!decision.reachable) return decision.error ? `离线 · ${decision.error}` : "离线";
  if (!decision.loaded) {
    return decision.loadError
      ? `服务在线 · 模型加载失败 · ${decision.loadError}`
      : "服务在线 · 模型未加载";
  }
  return `${decision.model || "decision model"} · 就绪`;
}

export function quantizationLabel(value: string): string {
  return QUANTIZATION_LABELS[value] ?? (value || "未知精度");
}

export function describeIntent(intent: string): string {
  return INTENT_LABELS[intent] ?? (intent || "未知意图");
}

export function describeFallback(reason: string | null | undefined): string {
  if (!reason) return "";
  return FALLBACK_LABELS[reason] ?? reason;
}

export function decisionActionLabel(action: RealtimeDecision["action"]): string {
  return action === "click" ? "执行点击" : "仅显示提示";
}

export function decisionActionHint(decision: RealtimeDecision): string {
  if (decision.action === "click" && decision.pixel) {
    return `computer.move (${decision.pixel.x}, ${decision.pixel.y}) → computer.click left`;
  }
  const label = decision.commands.find((command) => command.type === "computer.label");
  return typeof label?.text === "string" ? label.text : "computer.label";
}

export function formatPercent(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  const clamped = Math.min(1, Math.max(0, value));
  return `${Math.round(clamped * 100)}%`;
}

export function formatLatency(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return "—";
  if (ms < 1000) return `${Math.round(ms)} ms`;
  return `${(ms / 1000).toFixed(2)} s`;
}

export function formatVram(
  decision: Pick<DecisionOverview, "vramAllocatedGib" | "vramTotalGib">,
): string {
  if (decision.vramAllocatedGib === null) return "—";
  const total = decision.vramTotalGib !== null ? ` / ${decision.vramTotalGib.toFixed(1)} GiB` : "";
  return `${decision.vramAllocatedGib.toFixed(2)}${total}`;
}

export function formatDuration(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds)) return "—";
  if (seconds < 1) return `${Math.round(seconds * 1000)} ms`;
  return `${seconds.toFixed(1)} s`;
}

export function formatAgeMs(ageMs: number): string {
  if (!Number.isFinite(ageMs) || ageMs < 0) return "—";
  const seconds = Math.floor(ageMs / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

export function shortId(value: string, max = 10): string {
  if (!value) return "—";
  return value.length <= max ? value : `${value.slice(0, Math.max(4, max - 1))}…`;
}

export function parseRealtimeOverview(value: unknown): RealtimeOverview {
  const root = record(value);
  if (!root) throw new Error("实时状态响应格式无效");
  const gatewayRaw = record(root.gateway) ?? {};
  const decisionRaw = record(root.decision) ?? {};
  return {
    checkedAt: str(root.checked_at),
    gateway: {
      configuredUrl: str(gatewayRaw.configured_url),
      reachable: bool(gatewayRaw.reachable),
      status: str(gatewayRaw.status, "unknown"),
      transport: str(gatewayRaw.transport, "webrtc"),
      sessions: int(gatewayRaw.sessions),
      maxSessions: int(gatewayRaw.max_sessions),
      error: str(gatewayRaw.error) || null,
    },
    decision: {
      configuredUrl: str(decisionRaw.configured_url),
      reachable: bool(decisionRaw.reachable),
      loaded: bool(decisionRaw.loaded),
      model: str(decisionRaw.model),
      status: str(decisionRaw.status, "unknown"),
      device: str(decisionRaw.device),
      gpu: str(decisionRaw.gpu),
      quantization: str(decisionRaw.quantization),
      source: str(decisionRaw.source),
      vramAllocatedGib: num(decisionRaw.vram_allocated_gib),
      vramReservedGib: num(decisionRaw.vram_reserved_gib),
      vramTotalGib: num(decisionRaw.vram_total_gib),
      maxImageEdge: num(decisionRaw.max_image_edge),
      minClickConfidence: num(decisionRaw.min_click_confidence),
      minIntentConfidence: num(decisionRaw.min_intent_confidence),
      loadSeconds: num(decisionRaw.load_seconds),
      warmupSeconds: num(decisionRaw.warmup_seconds),
      error: str(decisionRaw.error) || null,
      loadError: str(decisionRaw.load_error) || null,
    },
  };
}

export function parseSessions(value: unknown): RealtimeSession[] {
  const root = record(value);
  const rows = Array.isArray(root?.sessions) ? (root?.sessions as unknown[]) : [];
  return rows.flatMap((item) => {
    const row = record(item);
    if (!row || typeof row.id !== "string") return [];
    const stats = record(row.stats) ?? {};
    const media = record(row.media) ?? {};
    return [{
      id: row.id,
      state: str(row.state, "unknown"),
      connectionState: str(row.connection_state, "unknown"),
      closeReason: str(row.close_reason) || null,
      instructionVersion: int(row.instruction_version),
      pendingResults: int(row.pending_results),
      safetyActive: bool(row.safety_active),
      ageMs: int(row.age_ms),
      stats: {
        instructionsReceived: int(stats.instructions_received),
        resultsSucceeded: int(stats.results_succeeded),
        commandsIssued: int(stats.commands_issued),
        framesReceived: int(stats.frames_received),
      },
      media: {
        audioPacketsIn: int(media.audio_packets_in),
        audioPacketsOut: int(media.audio_packets_out),
        videoPacketsIn: int(media.video_packets_in),
        videoPacketsOut: int(media.video_packets_out),
        dataMessagesIn: int(media.data_messages_in),
        dataMessagesOut: int(media.data_messages_out),
      },
    }];
  });
}

function point2(value: unknown): [number, number] | null {
  if (!Array.isArray(value) || value.length !== 2) return null;
  const x = num(value[0]);
  const y = num(value[1]);
  return x === null || y === null ? null : [x, y];
}

function bbox4(value: unknown): [number, number, number, number] | null {
  if (!Array.isArray(value) || value.length !== 4) return null;
  const values = value.map((entry) => num(entry));
  if (values.some((entry) => entry === null)) return null;
  const [x1, y1, x2, y2] = values as [number, number, number, number];
  if (!(0 <= x1 && x1 < x2 && x2 <= 1 && 0 <= y1 && y1 < y2 && y2 <= 1)) return null;
  return [x1, y1, x2, y2];
}

const ALLOWED_COMMANDS = new Set(["computer.move", "computer.click", "computer.label"]);
const ACTIONABLE_INTENTS = new Set(["new_instruction", "correction"]);
const ALLOWED_INTENTS = new Set([
  "new_instruction",
  "correction",
  "pause",
  "stop",
  "background",
]);
const LABEL_FALLBACK_REASONS = new Set([
  "low_grounding_confidence",
  "intent_not_actionable",
  "low_intent_confidence",
  "not_a_click_instruction",
  "no_grounding",
]);

function requiredText(value: unknown, field: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`决策响应缺少有效的 ${field}`);
  }
  return value;
}

function normalizedNumber(value: unknown, field: string): number {
  const parsed = num(value);
  if (parsed === null || parsed < 0 || parsed > 1) {
    throw new Error(`决策响应缺少有效的 ${field}`);
  }
  return parsed;
}

function parseTarget(value: unknown): DecisionTarget | null {
  if (value === null) return null;
  const target = record(value);
  if (!target) throw new Error("决策响应 target 无效");
  const bbox = bbox4(target.bbox);
  const point = point2(target.point);
  const confidence = num(target.confidence);
  if (!bbox || !point || confidence === null || confidence < 0 || confidence > 1) {
    throw new Error("决策响应 target 无效");
  }
  if (point[0] < 0 || point[0] > 1 || point[1] < 0 || point[1] > 1) {
    throw new Error("决策响应 target 坐标无效");
  }
  return { bbox, point, confidence };
}

function parsePixel(value: unknown): { x: number; y: number } | null {
  if (value === null) return null;
  const pixel = record(value);
  if (!pixel) throw new Error("决策响应 pixel 无效");
  const x = num(pixel.x);
  const y = num(pixel.y);
  if (
    x === null
    || y === null
    || !Number.isInteger(x)
    || !Number.isInteger(y)
    || x < 0
    || y < 0
  ) {
    throw new Error("决策响应 pixel 无效");
  }
  return { x, y };
}

function parseImageInfo(value: unknown): DecisionImageInfo | null {
  if (value === null) return null;
  const image = record(value);
  if (!image) throw new Error("决策响应 image 无效");
  const source = requiredText(image.source, "image.source");
  const original = point2(image.original_size);
  const model = point2(image.model_size);
  if (
    !original
    || !model
    || [...original, ...model].some((dimension) => !Number.isInteger(dimension) || dimension <= 0)
  ) {
    throw new Error("决策响应 image 无效");
  }
  return {
    source,
    originalSize: [original[0], original[1]],
    modelSize: [model[0], model[1]],
  };
}

function parseCommands(value: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error("决策响应没有可用命令");
  }
  return value.map((rawCommand) => {
    const command = record(rawCommand);
    const kind = command?.type;
    if (!command || typeof kind !== "string" || !ALLOWED_COMMANDS.has(kind)) {
      throw new Error("决策响应没有可用命令");
    }
    if (kind === "computer.move") {
      for (const axis of ["x", "y"] as const) {
        const coordinates = record(command[axis]);
        const absolute = num(coordinates?.absolute);
        const relative = num(coordinates?.relative);
        if (!coordinates || (absolute === null && relative === null)) {
          throw new Error("决策响应 move 坐标无效");
        }
        if (absolute !== null && absolute < 0) {
          throw new Error("决策响应 move 坐标无效");
        }
      }
    } else if (kind === "computer.click") {
      if (command.button !== "left") throw new Error("决策响应 click 按钮无效");
    } else if (typeof command.text !== "string" || !command.text.trim()) {
      throw new Error("决策响应 label 文本无效");
    }
    return command;
  });
}

function parseFallbackReason(value: unknown): string | null {
  if (value === null) return null;
  if (typeof value !== "string" || !value.trim()) {
    throw new Error("决策响应 fallback_reason 无效");
  }
  return value;
}

function parseTargetQuery(value: unknown): string | null {
  if (value === null) return null;
  if (typeof value !== "string" || !value.trim()) {
    throw new Error("决策响应 target_query 无效");
  }
  return value;
}

export function parseDecision(value: unknown): RealtimeDecision {
  const root = record(value);
  if (!root) throw new Error("决策响应格式无效");
  const actionRaw = str(root.action);
  if (actionRaw !== "click" && actionRaw !== "label") {
    throw new Error("决策响应缺少有效的 action");
  }
  const commands = parseCommands(root.commands);
  const decisionId = requiredText(root.decision_id, "decision_id");
  const model = requiredText(root.model, "model");
  const intent = requiredText(root.intent, "intent");
  if (!ALLOWED_INTENTS.has(intent)) throw new Error("决策响应 intent 无效");
  const confidence = normalizedNumber(root.confidence, "confidence");
  const intentConfidence = normalizedNumber(root.intent_confidence, "intent_confidence");
  const intentThreshold = normalizedNumber(root.intent_threshold, "intent_threshold");
  const minClickConfidence = normalizedNumber(root.min_click_confidence, "min_click_confidence");
  const targetQuery = parseTargetQuery(root.target_query);
  const fallbackReason = parseFallbackReason(root.fallback_reason);
  const latencyMs = num(root.latency_ms);
  if (latencyMs === null || latencyMs < 0) {
    throw new Error("决策响应 latency_ms 无效");
  }
  const target = parseTarget(root.target);
  const pixel = parsePixel(root.pixel);
  const image = parseImageInfo(root.image);
  const usage = root.usage === null || root.usage === undefined ? null : record(root.usage);
  const inputTokensValue = num(usage?.input_tokens);
  const inputTokens = inputTokensValue !== null
    && Number.isInteger(inputTokensValue)
    && inputTokensValue >= 0
    ? inputTokensValue
    : null;

  if (actionRaw === "click") {
    if (!ACTIONABLE_INTENTS.has(intent)) throw new Error("决策响应 click 意图不可执行");
    if (intentConfidence < intentThreshold) throw new Error("决策响应 click 意图置信度不足");
    if (targetQuery === null) throw new Error("决策响应 click 缺少 target_query");
    if (target === null) throw new Error("决策响应 click 缺少 target");
    if (target.confidence < minClickConfidence) throw new Error("决策响应 click 定位置信度不足");
    if (fallbackReason !== null) throw new Error("决策响应 click 不应带有 fallback_reason");
    if (pixel === null) throw new Error("决策响应 click 缺少 pixel");
    if (
      commands.length !== 2
      || commands[0]?.type !== "computer.move"
      || commands[1]?.type !== "computer.click"
    ) {
      throw new Error("决策响应 click 命令链不一致");
    }
    const move = commands[0]!;
    const x = record(move.x);
    const y = record(move.y);
    if (num(x?.absolute) !== pixel.x || num(y?.absolute) !== pixel.y) {
      throw new Error("决策响应 click 坐标与命令不一致");
    }
  } else {
    if (pixel !== null) throw new Error("决策响应 label 不应产生 pixel");
    if (
      commands.length !== 1
      || commands[0]?.type !== "computer.label"
      || fallbackReason === null
      || !LABEL_FALLBACK_REASONS.has(fallbackReason)
    ) {
      throw new Error("决策响应 label 命令链或降级原因不一致");
    }
    if (fallbackReason === "not_a_click_instruction") {
      if (targetQuery !== null || target !== null) {
        throw new Error("决策响应非点击指令不应带有定位目标");
      }
    } else {
      if (targetQuery === null) throw new Error("决策响应 click 降级缺少 target_query");
      if (fallbackReason === "no_grounding") {
        if (target !== null) throw new Error("决策响应 no_grounding 不应带有 target");
      } else {
        if (target === null) throw new Error("决策响应 click 降级缺少 target 元数据");
        if (
          fallbackReason === "low_grounding_confidence"
          && target.confidence > minClickConfidence
        ) {
          throw new Error("决策响应低定位置信度与 target 不一致");
        }
      }
      if (fallbackReason === "intent_not_actionable" && ACTIONABLE_INTENTS.has(intent)) {
        throw new Error("决策响应不可执行意图与 label 降级不一致");
      }
      if (fallbackReason === "low_intent_confidence") {
        if (!ACTIONABLE_INTENTS.has(intent) || intentConfidence > intentThreshold) {
          throw new Error("决策响应低意图置信度与 label 降级不一致");
        }
      } else if (
        (fallbackReason === "low_grounding_confidence" || fallbackReason === "no_grounding")
        && (!ACTIONABLE_INTENTS.has(intent) || intentConfidence < intentThreshold)
      ) {
        throw new Error("决策响应意图置信度与 label 降级不一致");
      }
    }
  }

  return {
    decisionId,
    model,
    action: actionRaw,
    intent,
    confidence,
    intentConfidence,
    intentThreshold,
    targetQuery,
    target,
    pixel,
    minClickConfidence,
    fallbackReason,
    commands,
    latencyMs,
    image,
    inputTokens,
  };
}

export function parseApiError(value: unknown, status = 0): { code: string; message: string } {
  const root = record(value);
  const detail = record(root?.detail);
  const error = record(root?.error);
  const code = str(error?.code, str(root?.error, status === 401 ? "unauthorized" : "request_failed"));
  const message = str(
    error?.message,
    str(detail?.message, str(root?.detail, str(root?.error, status ? `HTTP ${status}` : "请求失败"))),
  );
  return { code, message };
}

export interface PipelineStage {
  key: string;
  index: string;
  label: string;
  note: string;
  tone: "ok" | "guard" | "neutral";
}

export function decisionPipeline(decision: RealtimeDecision): PipelineStage[] {
  const original = decision.image?.originalSize;
  const frameNote = original ? `${original[0]} × ${original[1]}` : "screenshot";
  const groundingNote = decision.target
    ? `${formatPercent(decision.target.confidence)} · bbox [${decision.target.bbox.map((value) => value.toFixed(2)).join(", ")}]`
    : "未请求定位";
  const policyNote = decision.action === "click"
    ? `通过 · 定位 ≥ ${formatPercent(decision.minClickConfidence)}`
    : describeFallback(decision.fallbackReason) || "安全降级";
  return [
    { key: "frame", index: "01", label: "H.264 / STIME 帧", note: frameNote, tone: "ok" },
    {
      key: "intent",
      index: "02",
      label: "意图判断",
      note: `${describeIntent(decision.intent)} · ${formatPercent(decision.intentConfidence)}`,
      tone: decision.action === "click" || decision.intent !== "background" ? "ok" : "guard",
    },
    {
      key: "grounding",
      index: "03",
      label: "目标定位",
      note: groundingNote,
      tone: decision.target ? (decision.action === "click" ? "ok" : "guard") : "neutral",
    },
    {
      key: "policy",
      index: "04",
      label: "安全策略",
      note: policyNote,
      tone: decision.action === "click" ? "ok" : "guard",
    },
    {
      key: "commands",
      index: "05",
      label: "命令输出",
      note: decision.commands.map((command) => String(command.type)).join(" → "),
      tone: "ok",
    },
  ];
}

export function formatCommand(command: Record<string, unknown>): { kind: string; detail: string } {
  const kind = str(command.type, "unknown");
  if (kind === "computer.move") {
    const x = record(command.x) ?? {};
    const y = record(command.y) ?? {};
    const axis = (value: Record<string, unknown>) =>
      typeof value.absolute === "number"
        ? `abs ${Math.round(value.absolute)}`
        : typeof value.relative === "number"
          ? `rel ${Math.round(value.relative)}`
          : "?";
    return { kind, detail: `x ${axis(x)} · y ${axis(y)}` };
  }
  if (kind === "computer.click") {
    return { kind, detail: `button ${str(command.button, "left")}` };
  }
  if (kind === "computer.label") {
    return { kind, detail: str(command.text, "") };
  }
  return { kind, detail: "" };
}

export function buildDecideRequest(instruction: string, imageBase64: string): {
  instruction: string;
  image_base64: string;
} {
  return { instruction: instruction.trim(), image_base64: imageBase64 };
}
