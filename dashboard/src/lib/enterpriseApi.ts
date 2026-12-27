/**
 * Typed browser client for `/dashboard/api/enterprise/*`.
 *
 * Every request carries the signed Dashboard session in the Authorization
 * header (never a URL or query string), uses same-origin JSON, honours a
 * caller-owned AbortSignal and maps structured API errors to one stable error
 * class. Directory sessions receive RBAC enforcement server-side; the UI uses
 * the returned abilities only to avoid offering actions that would fail.
 */
import { getStoredToken } from "@/lib/authStorage";

export const ENTERPRISE_API_BASE = "/dashboard/api/enterprise";

export class EnterpriseApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly requiredPermission?: string;
  readonly projectId?: string;
  readonly details: Record<string, unknown>;

  constructor(status: number, code: string, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = "EnterpriseApiError";
    this.status = status;
    this.code = code;
    this.details = details;
    if (typeof details.required_permission === "string") this.requiredPermission = details.required_permission;
    if (typeof details.project_id === "string") this.projectId = details.project_id;
  }
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

async function requestJson<T>(
  path: string,
  init: RequestInit = {},
  signal?: AbortSignal,
): Promise<T> {
  const headers = new Headers(init.headers);
  headers.set("Accept", "application/json");
  if (init.body !== undefined) headers.set("Content-Type", "application/json");
  const token = getStoredToken();
  if (token) headers.set("Authorization", `Bearer ${token}`);
  const response = await fetch(`${ENTERPRISE_API_BASE}${path}`, {
    ...init,
    headers,
    cache: "no-store",
    signal,
  });
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }
  if (!response.ok) {
    const root = record(payload);
    const error = record(root?.error);
    const details = error ?? {};
    const code = typeof error?.code === "string" ? error.code : `http_${response.status}`;
    const message = typeof error?.message === "string"
      ? error.message
      : `Enterprise request failed (${response.status})`;
    throw new EnterpriseApiError(response.status, code, message, details);
  }
  const root = record(payload);
  if (!root) throw new EnterpriseApiError(response.status, "invalid_payload", "The server returned an invalid response");
  return root as T;
}

function queryString(values: Record<string, string | number | null | undefined>): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(values)) {
    if (value !== undefined && value !== null && value !== "") params.set(key, String(value));
  }
  const text = params.toString();
  return text ? `?${text}` : "";
}

export interface EnterpriseRoleBinding {
  role_id: string;
  role_name?: string;
  projects: string[];
  permissions?: string[];
}

export interface EnterprisePrincipal {
  id: string;
  username: string;
  display_name: string;
  kind: "owner" | "user";
  roles: EnterpriseRoleBinding[];
  permissions: string[];
  global_permissions: string[];
  scoped_permissions: Record<string, string[]>;
  must_change_password: boolean;
  temporary_password_expires_at: number | null;
}

export interface EnterpriseMe {
  principal: EnterprisePrincipal;
  auth_mode: "owner" | "rbac";
}

export interface PermissionDefinition {
  code: string;
  domain: string;
  label: string;
  description: string;
}

export interface EnterpriseRole {
  id: string;
  name: string;
  description: string;
  permissions: string[];
  built_in: boolean;
  assignable: boolean;
  created_at: string;
  updated_at: string;
  assigned_users?: number;
}

export interface EnterpriseUser {
  username: string;
  display_name: string;
  email: string;
  active: boolean;
  roles: EnterpriseRoleBinding[];
  permissions: string[];
  created_at: string;
  created_by: string;
  updated_at: string;
  updated_by: string;
  last_login_at: string | null;
  session_version: number;
  temporary_password?: string;
}

export interface EnterpriseAccessOverview {
  users: { total: number; active: number; disabled: number };
  roles: { total: number; built_in: number; custom: number };
  permissions: number;
  session_ttl_seconds: number;
  sessions?: { active: number };
}

export interface EnterpriseSession {
  id: string;
  username: string;
  display_name: string;
  created_at: string;
  expires_at: number;
  expires_at_iso: string;
  user_agent: string;
  client_host: string;
  current: boolean;
  self: boolean;
}

export interface EnterpriseAuditEvent {
  id: string;
  at: string;
  actor: string;
  action: string;
  outcome: string;
  resource_type: string;
  resource_id: string;
  project_id: string;
  details: Record<string, unknown>;
}

export interface EnterpriseAuditPage {
  items: EnterpriseAuditEvent[];
  next_cursor: string | null;
  scanned: number;
  truncated_scan: boolean;
}

export type KnowledgeStatus = "draft" | "in_review" | "approved" | "rejected" | "published" | "archived";

export interface KnowledgeCapabilities {
  write: boolean;
  review: boolean;
  publish: boolean;
}

export interface KnowledgeEntrySummary {
  id: string;
  project_id: string;
  title: string;
  summary: string;
  tags: string[];
  status: KnowledgeStatus;
  latest_version: number;
  max_version: number;
  published_version: number | null;
  working_revision: number;
  working_status: string;
  has_unpublished_changes: boolean;
  created_at: string;
  created_by_name: string;
  updated_at: string;
  updated_by_name: string;
  author: string;
  author_name: string;
  capabilities: KnowledgeCapabilities;
}

export interface KnowledgeRevision {
  version: number;
  title: string;
  summary: string;
  content: string;
  tags: string[];
  status: string;
  author: string;
  author_name: string;
  created_at: string;
  updated_at: string;
  updated_by: string;
  updated_by_name: string;
  change_note: string;
  submitted_at: string | null;
  submitted_by: string | null;
  submitted_by_name: string;
  reviewed_at: string | null;
  reviewed_by: string | null;
  reviewed_by_name: string;
  review_decision: string | null;
  review_note: string;
  published_at: string | null;
  published_by: string | null;
  published_by_name: string;
  superseded_at: string | null;
  superseded_by_version: number | null;
  retracted_at: string | null;
  retracted_by: string | null;
  retracted_by_name: string;
  retract_reason: string;
  restored_at: string | null;
  restored_by: string | null;
  restored_by_name: string;
  is_current?: boolean;
}

export interface KnowledgeEntryDetail {
  entry: KnowledgeEntrySummary;
  revision: KnowledgeRevision;
  published_revision: KnowledgeRevision | null;
  can_see_working: boolean;
}

export interface KnowledgeList {
  items: KnowledgeEntrySummary[];
  next_cursor: string | null;
  total: number;
  limit: number;
}

export interface KnowledgeOverview {
  total: number;
  by_status: Record<string, number>;
  projects: Record<string, { total: number; published: number; draft: number; in_review: number }>;
  scope: "global" | string[];
}

export interface KnowledgeSearchHit {
  entry_id: string;
  project_id: string;
  title: string;
  summary: string;
  tags: string[];
  version: number;
  published_at: string | null;
  updated_at: string | null;
  score: number;
  snippet: string;
}

export interface KnowledgeSearchResult {
  query: string;
  items: KnowledgeSearchHit[];
  total_matches: number;
  limit: number;
  truncated: boolean;
}

export interface EnterpriseApi {
  me(signal?: AbortSignal): Promise<EnterpriseMe>;
  accessOverview(signal?: AbortSignal): Promise<EnterpriseAccessOverview>;
  listUsers(params?: { q?: string; status?: string; limit?: number; cursor?: string }, signal?: AbortSignal): Promise<{ items: EnterpriseUser[]; next_cursor: string | null; limit: number }>;
  listSessions(params?: { username?: string; limit?: number; cursor?: string }, signal?: AbortSignal): Promise<{ items: EnterpriseSession[]; total: number; limit: number; next_cursor: string | null }>;
  revokeSession(sessionId: string): Promise<{ revoked: boolean; session_id: string; username: string }>;
  createUser(body: { username: string; display_name?: string; email?: string; password?: string; bindings: Array<{ role_id: string; projects: string[] }> }): Promise<EnterpriseUser>;
  updateUser(username: string, body: { display_name?: string; email?: string; active?: boolean; bindings?: Array<{ role_id: string; projects: string[] }> }): Promise<EnterpriseUser>;
  resetPassword(username: string, password?: string): Promise<EnterpriseUser>;
  revokeSessions(username: string): Promise<EnterpriseUser>;
  changeOwnPassword(body: { current_password: string; new_password: string }): Promise<{ user: EnterpriseUser; access_token: string; expires_in: number; expires_at: number }>;
  listRoles(signal?: AbortSignal): Promise<{ items: EnterpriseRole[]; permissions: PermissionDefinition[] }>;
  createRole(body: { name: string; description?: string; permissions: string[] }): Promise<EnterpriseRole>;
  updateRole(roleId: string, body: { name?: string; description?: string; permissions?: string[] }): Promise<EnterpriseRole>;
  deleteRole(roleId: string): Promise<{ deleted: boolean; role_id: string }>;
  listAudit(params?: { limit?: number; cursor?: string; action?: string; outcome?: string; actor?: string; resource_type?: string; project_id?: string }, signal?: AbortSignal): Promise<EnterpriseAuditPage>;
  knowledgeOverview(signal?: AbortSignal): Promise<KnowledgeOverview>;
  listEntries(params?: { project_id?: string; status?: string; tag?: string; q?: string; limit?: number; cursor?: string }, signal?: AbortSignal): Promise<KnowledgeList>;
  createEntry(body: { project_id: string; title: string; summary?: string; content: string; tags?: string[]; change_note?: string }): Promise<KnowledgeEntryDetail>;
  getEntry(entryId: string, signal?: AbortSignal): Promise<KnowledgeEntryDetail>;
  updateEntry(entryId: string, body: { title?: string; summary?: string; content?: string; tags?: string[]; change_note?: string; expected_version?: number }): Promise<KnowledgeEntryDetail>;
  deleteEntry(entryId: string): Promise<{ deleted: boolean; entry_id: string }>;
  submitEntry(entryId: string, expectedVersion?: number): Promise<KnowledgeEntryDetail>;
  withdrawEntry(entryId: string, expectedVersion?: number): Promise<KnowledgeEntryDetail>;
  reviewEntry(entryId: string, body: { decision: "approve" | "reject"; note?: string; expected_version?: number }): Promise<KnowledgeEntryDetail>;
  publishEntry(entryId: string, expectedVersion?: number): Promise<KnowledgeEntryDetail>;
  archiveEntry(entryId: string, reason: string, expectedVersion?: number): Promise<KnowledgeEntryDetail>;
  restoreEntry(entryId: string, expectedVersion?: number): Promise<KnowledgeEntryDetail>;
  listRevisions(entryId: string, signal?: AbortSignal): Promise<{ items: KnowledgeRevision[] }>;
  getRevision(entryId: string, version: number, signal?: AbortSignal): Promise<KnowledgeRevision>;
  searchKnowledge(params: { q: string; project_id?: string; limit?: number }, signal?: AbortSignal): Promise<KnowledgeSearchResult>;
}

const json = (method: string, body: unknown): RequestInit => ({
  method,
  body: JSON.stringify(body ?? {}),
});

export const enterpriseApi: EnterpriseApi = {
  me: (signal) => requestJson("/me", {}, signal),
  accessOverview: (signal) => requestJson("/access/overview", {}, signal),
  listUsers: (params = {}, signal) =>
    requestJson(`/access/users${queryString(params)}`, {}, signal),
  listSessions: (params = {}, signal) =>
    requestJson(`/access/sessions${queryString(params)}`, {}, signal),
  revokeSession: (sessionId) =>
    requestJson(`/access/sessions/${encodeURIComponent(sessionId)}`, { method: "DELETE" }),
  createUser: (body) => requestJson("/access/users", json("POST", body)),
  updateUser: (username, body) =>
    requestJson(`/access/users/${encodeURIComponent(username)}`, json("PATCH", body)),
  resetPassword: (username, password) =>
    requestJson(`/access/users/${encodeURIComponent(username)}/reset-password`, json("POST", password ? { password } : {})),
  revokeSessions: (username) =>
    requestJson(`/access/users/${encodeURIComponent(username)}/revoke-sessions`, json("POST", {})),
  changeOwnPassword: (body) => requestJson("/access/me/password", json("POST", body)),
  listRoles: (signal) => requestJson("/access/roles", {}, signal),
  createRole: (body) => requestJson("/access/roles", json("POST", body)),
  updateRole: (roleId, body) =>
    requestJson(`/access/roles/${encodeURIComponent(roleId)}`, json("PATCH", body)),
  deleteRole: (roleId) =>
    requestJson(`/access/roles/${encodeURIComponent(roleId)}`, { method: "DELETE" }),
  listAudit: (params = {}, signal) => requestJson(`/access/audit${queryString(params)}`, {}, signal),
  knowledgeOverview: (signal) => requestJson("/knowledge/overview", {}, signal),
  listEntries: (params = {}, signal) => requestJson(`/knowledge/entries${queryString(params)}`, {}, signal),
  createEntry: (body) => requestJson("/knowledge/entries", json("POST", body)),
  getEntry: (entryId, signal) =>
    requestJson(`/knowledge/entries/${encodeURIComponent(entryId)}`, {}, signal),
  updateEntry: (entryId, body) =>
    requestJson(`/knowledge/entries/${encodeURIComponent(entryId)}`, json("PATCH", body)),
  deleteEntry: (entryId) =>
    requestJson(`/knowledge/entries/${encodeURIComponent(entryId)}`, { method: "DELETE" }),
  submitEntry: (entryId, expectedVersion) =>
    requestJson(`/knowledge/entries/${encodeURIComponent(entryId)}/submit`, json("POST", expectedVersion ? { expected_version: expectedVersion } : {})),
  withdrawEntry: (entryId, expectedVersion) =>
    requestJson(`/knowledge/entries/${encodeURIComponent(entryId)}/withdraw`, json("POST", expectedVersion ? { expected_version: expectedVersion } : {})),
  reviewEntry: (entryId, body) =>
    requestJson(`/knowledge/entries/${encodeURIComponent(entryId)}/review`, json("POST", body)),
  publishEntry: (entryId, expectedVersion) =>
    requestJson(`/knowledge/entries/${encodeURIComponent(entryId)}/publish`, json("POST", expectedVersion ? { expected_version: expectedVersion } : {})),
  archiveEntry: (entryId, reason, expectedVersion) =>
    requestJson(`/knowledge/entries/${encodeURIComponent(entryId)}/archive`, json("POST", { reason, ...(expectedVersion ? { expected_version: expectedVersion } : {}) })),
  restoreEntry: (entryId, expectedVersion) =>
    requestJson(`/knowledge/entries/${encodeURIComponent(entryId)}/restore`, json("POST", expectedVersion ? { expected_version: expectedVersion } : {})),
  listRevisions: (entryId, signal) =>
    requestJson(`/knowledge/entries/${encodeURIComponent(entryId)}/revisions`, {}, signal),
  getRevision: (entryId, version, signal) =>
    requestJson(`/knowledge/entries/${encodeURIComponent(entryId)}/revisions/${version}`, {}, signal),
  searchKnowledge: (params, signal) =>
    requestJson(`/knowledge/search${queryString({ q: params.q, project_id: params.project_id, limit: params.limit })}`, {}, signal),
};

export function splitTags(value: string): string[] {
  return value
    .split(/[,\uFF0C\s]+/)
    .map((tag) => tag.trim().toLowerCase())
    .filter(Boolean)
    .slice(0, 20);
}

export function enterpriseErrorMessage(error: unknown): string {
  if (error instanceof EnterpriseApiError) return error.message;
  if (error instanceof DOMException && error.name === "AbortError") return "";
  return error instanceof Error ? error.message : String(error);
}
