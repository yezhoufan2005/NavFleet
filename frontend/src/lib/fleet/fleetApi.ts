/**
 * Backend REST access for fleet data.
 *
 * Centralizes fetch calls that were previously scattered inside the dashboard
 * composable: consistent credentials, no-store caching, and a single place that
 * throws on non-2xx so callers can handle failure uniformly. Cookies (httpOnly
 * JWT) ride along automatically on same-origin requests; `credentials:"include"`
 * keeps that explicit and future-proofs a split-origin deployment.
 */

import type {
  AlertDispositionPayload,
  AlertDispositionsResponse,
  AlertStatsReport,
  AlertRulesConfig,
  AvailabilityReport,
  Capability,
  DeviceConfig,
  DeviceSnapshot,
  FormationConfig,
  FormationConfigResponse,
  HistoryQuery,
  NotifyChannelView,
  NotifyConfig,
  NotifySendRecord,
  RbacGroup,
  RbacRole,
  ReportBucketUnit,
  ReportCodeEntry,
  ReportsConfig,
  SceneMapDefinition,
  Severity,
  UserRole,
} from "@navfleet/shared";

/** Backdrop kinds the scene-management upload accepts. */
export type SceneAssetKind = "image" | "pointcloud" | "osm" | "pointcloudmeta";

export interface FleetSnapshotResponse {
  fleetName?: string;
  topicPattern?: string;
  updatedAt?: string;
  devices?: unknown[];
  formations?: unknown[];
  summary?: unknown;
  [key: string]: unknown;
}

/**
 * A scene as the **API returns it** — deliberately loose, and deliberately not
 * `SceneMapDefinition`.
 *
 * The two are easy to confuse (a store can hold both, and one used to import both in
 * the same file), so the distinction is worth stating: `SceneMapDefinition` in
 * `@navfleet/shared` is the *configured* shape, every field known and typed;
 * this is the *wire* shape, where the backend merges in dynamically-derived parts
 * (bounds from the OSM parse, an `overlayUrl` it mints itself) and a consumer has to
 * narrow before trusting anything beyond `sceneId`.
 *
 * There used to be a third name for this idea — `SceneConfig`, an empty
 * `extends SceneMapDefinition {}` in `@navfleet/shared` — which was a second name for
 * one type rather than a second type. It is gone; the backend uses
 * `SceneMapDefinition` directly.
 */
export interface SceneDefinition {
  sceneId: string;
  [key: string]: unknown;
}

/** One persisted telemetry sample as returned by the history endpoint. */
export interface HistorySample {
  ts: string;
  meta?: { deviceId?: string; [key: string]: unknown };
  measurements?: Partial<DeviceSnapshot> & { [key: string]: unknown };
  [key: string]: unknown;
}

export interface AlertRecord {
  id?: string;
  eventKey?: string;
  alertId?: string;
  deviceId?: string;
  deviceName?: string;
  severity: Severity;
  source?: string;
  title?: string;
  detail?: string;
  info?: string;
  code?: number;
  active?: boolean;
  ts?: string;
  clearedAt?: string | null;
  // Lifecycle timestamps carried on rows read back from the alerts collection.
  // Serialized as ISO strings over HTTP even though Mongo stores them as Date.
  firstSeenAt?: string;
  lastSeenAt?: string;
  // Disposition (human-handling axis). Present on rows read back from the alerts collection;
  // serialized as ISO strings over HTTP. See `@navfleet/shared` AlertDispositionFields.
  claimedBy?: string | null;
  claimedAt?: string | null;
  ignoredBy?: string | null;
  ignoredAt?: string | null;
  ignoreReason?: string | null;
  version?: number;
  [key: string]: unknown;
}

/**
 * `sampling: "even"` asks for the whole `from`–`to` window thinned evenly over time to the
 * server's cap (both bounds required); the default is the newest `limit` samples.
 */
export type HistoryQueryParams = Omit<HistoryQuery, "deviceId"> & {
  sampling?: "latest" | "even";
};

/** A history read. `total` / `sampled` come back only for `sampling: "even"`. */
export interface HistoryResponse {
  deviceId: string;
  items: HistorySample[];
  total?: number;
  sampled?: boolean;
}

/**
 * The server-side cap on a list read (alerts / audit / notify log): `truncated` means the list
 * stopped at `limit` rows, so older matches exist that only a narrower window reaches.
 */
export interface ListCap {
  truncated?: boolean;
  limit?: number;
}

export interface AlertsQueryParams {
  severity?: Severity;
  deviceId?: string;
  status?: "active" | "cleared";
  /** Onset window (`firstSeenAt`), ISO-8601 or epoch. Lets 告警史 reach a past period beyond the
   * server's most-recent page (the query is row-capped). */
  from?: string;
  to?: string;
  /**
   * Rows to return. Omitted leaves the server's default page (500); 设备消息史 asks for 1000 over
   * a 30-day window, 消息·消息史 for 10000. The server clamps to its own ceiling.
   */
  limit?: number;
}

/** Range for the server-side report aggregation. Both optional; the aggregate spans
 * the whole retention window when neither is given. */
export interface ReportRangeParams {
  from?: string;
  to?: string;
  /** Comma-joined device list narrowing the alert aggregate to those vehicles (empty = whole
   * fleet), mirroring the availability report — so a device filter narrows the whole 报表 page. */
  deviceId?: string;
}

/** Query for the availability/battery time-series. `deviceId` is a comma-joined list
 * narrowing to those vehicles (empty = whole fleet); `bucket` defaults server-side to day when
 * omitted. */
export interface AvailabilityQueryParams {
  from?: string;
  to?: string;
  deviceId?: string;
  bucket?: ReportBucketUnit;
}

/** A user as the admin API returns it (management view, never carries `passwordHash`). */
export interface AdminUser {
  username: string;
  role: UserRole;
  enabled: boolean;
  tokenVersion: number;
  displayName: string;
  email: string | null;
  phone: string | null;
  lastLoginAt: string | null;
  createdAt: string;
  updatedAt: string;
  passwordUpdatedAt: string;
  failedAttempts: number;
  lockedUntil: string | null;
  /** Long-lived read-only wall-display account; absent/false for a normal account. */
  kiosk?: boolean;
  /** Other users cannot mutate the protected bootstrap admin; its own row is the exception,
   * subject to the remaining action guards. Absent/false for ordinary accounts. */
  protected?: boolean;
  /** Whether the caller may act on this user (the hierarchy rule); absent from older backends. */
  manageable?: boolean;
  [key: string]: unknown;
}

/** One audit-log row as `GET /api/v1/audit` returns it. */
export interface AuditRecord {
  ts: string;
  actor: string;
  action: string;
  target?: string;
  outcome: "success" | "failure";
  requestId?: string;
  detail?: Record<string, unknown>;
  [key: string]: unknown;
}

/** A tracked login session (own or, for an admin, another user's). */
export interface SessionRecordView {
  sessionId: string;
  username: string;
  createdAt: string;
  lastSeenAt: string;
  userAgent: string;
  ip: string;
  current?: boolean;
}

export interface CreateUserPayload {
  username: string;
  password: string;
  role: UserRole;
  displayName?: string;
  email?: string | null;
  phone?: string | null;
  /** Mint as a long-lived read-only kiosk account; the backend requires role "viewer". */
  kiosk?: boolean;
}

export interface UpdateUserPayload {
  role?: UserRole;
  displayName?: string;
  email?: string | null;
  phone?: string | null;
  enabled?: boolean;
}

export interface AuditQueryParams {
  actor?: string;
  /** Comma-joined action list, e.g. `user_create,user_delete`; the backend validates each item. */
  action?: string;
  from?: string;
  to?: string;
}

/** Query filters for the outbound-notification send log (`GET /api/v1/notify/log`, admin). */
export interface NotifyLogQueryParams {
  deviceId?: string;
  channelId?: string;
  status?: "sent" | "failed";
  from?: string;
  to?: string;
}

/**
 * Turn a failed response into an Error whose `message` is the backend's stable error *code*
 * (`conflict`, `last_admin`, `self_forbidden`, `not_found`, …) when the body carries one, so a
 * caller can map it to a message — several admin refusals share HTTP 409 and only the code
 * tells them apart. Falls back to `HTTP <status>` when there is no JSON `error` field.
 */
/** One config file held back on a fallback (mirrors the backend's ConfigIssue). */
export interface ConfigIssue {
  file: string | null;
  message: string;
  using: "last-good" | "default" | "previous";
}
export interface ConfigStatus {
  ok: boolean;
  issues: ConfigIssue[];
  checkedAt: string | null;
}

/** A failed request: `message` is the backend's stable error code, `detail` its explanation. */
export class ApiError extends Error {
  constructor(
    code: string,
    readonly status: number,
    readonly detail: string | null = null,
    /** Field-level problems from a schema-validated request (`invalid_request`). */
    readonly issues: { path: string; message: string }[] = [],
    /** The full parsed error body, for endpoints that return extra context (e.g. a disposition
     *  conflict's `current` holder). Null when the body was not JSON. */
    readonly data: unknown = null,
  ) {
    super(code);
    this.name = "ApiError";
  }
}

async function failureError(response: Response): Promise<Error> {
  try {
    const body = (await response.json()) as {
      error?: string;
      detail?: unknown;
      issues?: unknown;
    } | null;
    if (body && typeof body.error === "string" && body.error) {
      const issues = Array.isArray(body.issues)
        ? body.issues
            .filter(
              (issue): issue is { path: string; message: string } =>
                !!issue &&
                typeof (issue as { path?: unknown }).path === "string" &&
                typeof (issue as { message?: unknown }).message === "string",
            )
            .map(({ path, message }) => ({ path, message }))
        : [];
      return new ApiError(
        body.error,
        response.status,
        typeof body.detail === "string" ? body.detail : null,
        issues,
        body,
      );
    }
  } catch {
    // Non-JSON or empty body — fall through to the status.
  }
  return new Error(`HTTP ${response.status}`);
}

/**
 * How long one request may take before the console gives up on it. Without a bound a backend that
 * accepts the connection but never answers (a stalled database behind it) leaves a page spinning
 * forever. Report aggregations legitimately run long (the edge allows 180 s), uploads longer.
 */
export const REQUEST_TIMEOUT_MS = 30_000;
export const REPORT_TIMEOUT_MS = 180_000;
export const UPLOAD_TIMEOUT_MS = 300_000;

/** An abort signal that fires after `ms`, unless the caller brought its own. */
const timeoutSignal = (ms: number, own?: AbortSignal | null): AbortSignal | undefined =>
  own ?? (typeof AbortSignal.timeout === "function" ? AbortSignal.timeout(ms) : undefined);

/**
 * Optimistic concurrency for whole-file config editors. The backend sends each config file's
 * version as an `ETag` on read; the client remembers it per file and sends it back as `If-Match`
 * on save. If someone else saved in between, the save fails with `config_conflict` (409) instead
 * of silently overwriting their change. Keyed by file, because the read and write paths differ
 * for notify (`/config/raw` vs `/config`).
 */
const CONFIG_VERSION_KEYS: Record<string, string> = {
  "/api/v1/vehicles": "vehicles",
  "/api/v1/formation-config": "formations",
  "/api/v1/scenes": "scenes",
  "/api/v1/codebook": "codebook",
  "/api/v1/notify/config/raw": "notify",
  "/api/v1/notify/config": "notify",
  "/api/v1/rules/config": "rules",
  "/api/v1/reports/config": "reports",
};
const configVersions = new Map<string, string>();

/** Test-only: forget remembered config versions. */
export const __resetConfigVersions = (): void => configVersions.clear();

const withIfMatch = (path: string, init: RequestInit): RequestInit => {
  const key = CONFIG_VERSION_KEYS[path];
  const method = (init.method ?? "GET").toUpperCase();
  const version = key ? configVersions.get(key) : undefined;
  if (method !== "PUT" || !version) return init;
  return {
    ...init,
    headers: {
      ...(init.headers as Record<string, string> | undefined),
      "If-Match": version,
    },
  };
};

const rememberVersion = (path: string, response: Response, method: string): void => {
  const key = CONFIG_VERSION_KEYS[path];
  // The notify read view (`/notify/config`, GET) is the redacted one; only its raw twin versions.
  if (!key || (path === "/api/v1/notify/config" && method === "GET")) return;
  const etag = (response.headers as Headers | undefined)?.get?.("ETag");
  if (etag) configVersions.set(key, etag);
};

async function requestJson<T>(
  path: string,
  init: RequestInit = {},
  timeoutMs = REQUEST_TIMEOUT_MS,
): Promise<T> {
  const response = await fetch(path, {
    credentials: "include",
    cache: "no-store",
    ...withIfMatch(path, init),
    signal: timeoutSignal(timeoutMs, init.signal),
  });
  if (response.ok) rememberVersion(path, response, (init.method ?? "GET").toUpperCase());
  if (!response.ok) {
    throw await failureError(response);
  }
  return (await response.json()) as T;
}

/** Like `requestJson`, for endpoints that answer 204 with no body (delete / reset / logout). */
async function requestVoid(path: string, init: RequestInit = {}): Promise<void> {
  const response = await fetch(path, {
    credentials: "include",
    cache: "no-store",
    ...init,
    signal: timeoutSignal(REQUEST_TIMEOUT_MS, init.signal),
  });
  if (!response.ok) {
    throw await failureError(response);
  }
}

/**
 * PUT a raw binary body (a chosen File/Blob) and read a JSON reply. Used by the scene-map
 * upload: the backend takes the file bytes verbatim (`express.raw`), so no JSON wrapper. The type
 * is always `application/octet-stream`: left to the Blob, a `.json` file would be sent as
 * `application/json` and read as a JSON body instead of as the file.
 */
async function requestUpload<T>(path: string, file: Blob): Promise<T> {
  const response = await fetch(path, {
    method: "PUT",
    credentials: "include",
    cache: "no-store",
    headers: { "Content-Type": "application/octet-stream" },
    body: file,
    signal: timeoutSignal(UPLOAD_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw await failureError(response);
  }
  return (await response.json()) as T;
}

/** JSON body + header for a write; spread into the `init` of a POST/PATCH. */
function jsonBody(method: string, body: unknown): RequestInit {
  return {
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  };
}

// Generic over the param bag: interfaces have no implicit index signature, so a
// `Record<string, ...>` parameter would reject `HistoryQueryParams` et al.
function buildQuery<T extends object>(params: T): string {
  const search = new URLSearchParams();
  Object.entries(params).forEach(([key, value]) => {
    if (value !== undefined && value !== null && value !== "") {
      search.set(key, String(value));
    }
  });
  const query = search.toString();
  return query ? `?${query}` : "";
}

export const fleetApi = {
  getSnapshot(): Promise<FleetSnapshotResponse> {
    return requestJson<FleetSnapshotResponse>("/api/v1/fleet/snapshot");
  },

  getScenes(): Promise<{ items: SceneDefinition[] }> {
    return requestJson<{ items: SceneDefinition[] }>("/api/v1/scenes");
  },

  // ── Scene-map management (`scenes:write`) ──────────────────────────
  // Full-array write of scenes.json (create / edit / remove entries); the backend re-validates
  // and reloads, and returns the configured scenes.
  putScenes(scenes: SceneMapDefinition[]): Promise<{ items: SceneDefinition[] }> {
    return requestJson<{ items: SceneDefinition[] }>("/api/v1/scenes", jsonBody("PUT", { scenes }));
  },

  // Upload one backdrop file for a scene (raw bytes). Returns the /scene-maps/ URL it now lives
  // at — the caller sets that on the scene entry (a new file) or ignores it (an in-place replace).
  uploadSceneAsset(sceneId: string, kind: SceneAssetKind, file: Blob): Promise<{ url: string }> {
    return requestUpload<{ url: string }>(
      `/api/v1/scenes/${encodeURIComponent(sceneId)}/asset/${kind}`,
      file,
    );
  },

  // ── Report-code dictionary ────────────────────────────────────
  // The table in effect (built-in ⊕ deployment codebook). Read-for-everyone (viewer+),
  // so the device-detail card can describe codes against the deployment's own meanings.
  getCodebook(): Promise<{ items: ReportCodeEntry[] }> {
    return requestJson<{ items: ReportCodeEntry[] }>("/api/v1/codebook");
  },

  // Replace the deployment codebook with `codebook:write`; adopt the merged result.
  importCodebook(items: ReportCodeEntry[]): Promise<{ items: ReportCodeEntry[] }> {
    return requestJson<{ items: ReportCodeEntry[] }>(
      "/api/v1/codebook",
      jsonBody("PUT", { items }),
    );
  },

  getScene(sceneId: string): Promise<SceneDefinition> {
    return requestJson<SceneDefinition>(`/api/v1/scenes/${encodeURIComponent(sceneId)}`);
  },

  getHistory(deviceId: string, params: HistoryQueryParams = {}): Promise<HistoryResponse> {
    return requestJson<HistoryResponse>(
      `/api/v1/devices/${encodeURIComponent(deviceId)}/history${buildQuery(params)}`,
    );
  },

  getAlerts(params: AlertsQueryParams = {}): Promise<{ items: AlertRecord[] } & ListCap> {
    return requestJson<{ items: AlertRecord[] } & ListCap>(`/api/v1/alerts${buildQuery(params)}`);
  },

  getAlertDispositions(): Promise<AlertDispositionsResponse> {
    return requestJson<AlertDispositionsResponse>("/api/v1/alerts/dispositions");
  },

  // ── Report aggregation (viewer+) ─────────────────────────────────
  // Server aggregation spans the matching window, independent of getAlerts' default 500-row
  // page and hard ceiling. `available:false` means no historical storage is available.
  getAlertStatsReport(params: ReportRangeParams = {}): Promise<AlertStatsReport> {
    return requestJson<AlertStatsReport>(
      `/api/v1/reports/alerts${buildQuery(params)}`,
      {},
      REPORT_TIMEOUT_MS,
    );
  },

  // Availability and charge bucketed server-side by hour, day or month.
  getAvailabilityReport(params: AvailabilityQueryParams = {}): Promise<AvailabilityReport> {
    return requestJson<AvailabilityReport>(
      `/api/v1/reports/availability${buildQuery(params)}`,
      {},
      REPORT_TIMEOUT_MS,
    );
  },

  // ── Message disposition (`alerts:ack`, non-kiosk) ─────────────────
  // eventKey (deviceId:alertId) is assembled server-side from the body, so deviceId
  // — which can hold arbitrary vendor characters — never enters a path segment. Each returns the
  // new disposition (with its optimistic-lock `version`); a 409 throws an ApiError whose `data`
  // carries `current` (who now holds it). Optional `version` is a body-field optimistic-lock token;
  // optional `firstSeenAt` identifies the occurrence so a repeated signal is not mistaken for it.
  claimAlert(
    deviceId: string,
    alertId: string,
    version?: number,
    firstSeenAt?: string,
  ): Promise<AlertDispositionPayload> {
    return requestJson<AlertDispositionPayload>(
      "/api/v1/alerts/claim",
      jsonBody("POST", {
        deviceId,
        alertId,
        ...(version === undefined ? {} : { version }),
        ...(firstSeenAt === undefined ? {} : { firstSeenAt }),
      }),
    );
  },

  releaseAlert(
    deviceId: string,
    alertId: string,
    version?: number,
    firstSeenAt?: string,
  ): Promise<AlertDispositionPayload> {
    return requestJson<AlertDispositionPayload>(
      "/api/v1/alerts/release",
      jsonBody("POST", {
        deviceId,
        alertId,
        ...(version === undefined ? {} : { version }),
        ...(firstSeenAt === undefined ? {} : { firstSeenAt }),
      }),
    );
  },

  ignoreAlert(
    deviceId: string,
    alertId: string,
    reason?: string,
    version?: number,
    firstSeenAt?: string,
  ): Promise<AlertDispositionPayload> {
    return requestJson<AlertDispositionPayload>(
      "/api/v1/alerts/ignore",
      jsonBody("POST", {
        deviceId,
        alertId,
        ...(reason ? { reason } : {}),
        ...(version === undefined ? {} : { version }),
        ...(firstSeenAt === undefined ? {} : { firstSeenAt }),
      }),
    );
  },

  unignoreAlert(
    deviceId: string,
    alertId: string,
    version?: number,
    firstSeenAt?: string,
  ): Promise<AlertDispositionPayload> {
    return requestJson<AlertDispositionPayload>(
      "/api/v1/alerts/unignore",
      jsonBody("POST", {
        deviceId,
        alertId,
        ...(version === undefined ? {} : { version }),
        ...(firstSeenAt === undefined ? {} : { firstSeenAt }),
      }),
    );
  },

  // ── User management (`users:manage` plus hierarchy guards) ────────
  getUsers(): Promise<{ users: AdminUser[] }> {
    return requestJson<{ users: AdminUser[] }>("/api/v1/users");
  },

  getUser(username: string): Promise<{ user: AdminUser }> {
    return requestJson<{ user: AdminUser }>(`/api/v1/users/${encodeURIComponent(username)}`);
  },

  createUser(payload: CreateUserPayload): Promise<{ user: AdminUser }> {
    return requestJson<{ user: AdminUser }>("/api/v1/users", jsonBody("POST", payload));
  },

  updateUser(username: string, payload: UpdateUserPayload): Promise<{ user: AdminUser }> {
    return requestJson<{ user: AdminUser }>(
      `/api/v1/users/${encodeURIComponent(username)}`,
      jsonBody("PATCH", payload),
    );
  },

  resetPassword(username: string, newPassword: string): Promise<void> {
    return requestVoid(
      `/api/v1/users/${encodeURIComponent(username)}/reset-password`,
      jsonBody("POST", { newPassword }),
    );
  },

  deleteUser(username: string): Promise<void> {
    return requestVoid(`/api/v1/users/${encodeURIComponent(username)}`, {
      method: "DELETE",
    });
  },

  forceLogout(username: string): Promise<void> {
    return requestVoid(`/api/v1/users/${encodeURIComponent(username)}/logout`, {
      method: "POST",
    });
  },

  getUserSessions(username: string): Promise<{ sessions: SessionRecordView[] }> {
    return requestJson<{ sessions: SessionRecordView[] }>(
      `/api/v1/users/${encodeURIComponent(username)}/sessions`,
    );
  },

  revokeUserSession(username: string, sessionId: string): Promise<void> {
    return requestVoid(
      `/api/v1/users/${encodeURIComponent(username)}/sessions/${encodeURIComponent(sessionId)}`,
      { method: "DELETE" },
    );
  },

  // ── Configuration health (authenticated read) ───────────────────
  /** Health of the configuration in effect: which config file (if any) is held back and why. */
  getConfigStatus(): Promise<ConfigStatus> {
    return requestJson<ConfigStatus>("/api/v1/config/status");
  },

  // ── RBAC custom roles and groups (`users:manage`) ─────────────────
  getRbacRoles(): Promise<{ roles: RbacRole[] }> {
    return requestJson<{ roles: RbacRole[] }>("/api/v1/rbac/roles");
  },

  createRbacRole(payload: {
    name: string;
    capabilities: Capability[];
  }): Promise<{ role: RbacRole }> {
    return requestJson<{ role: RbacRole }>("/api/v1/rbac/roles", jsonBody("POST", payload));
  },

  updateRbacRole(
    id: string,
    payload: { name: string; capabilities: Capability[] },
  ): Promise<{ role: RbacRole }> {
    return requestJson<{ role: RbacRole }>(
      `/api/v1/rbac/roles/${encodeURIComponent(id)}`,
      jsonBody("PATCH", payload),
    );
  },

  deleteRbacRole(id: string): Promise<void> {
    return requestVoid(`/api/v1/rbac/roles/${encodeURIComponent(id)}`, {
      method: "DELETE",
    });
  },

  getRbacGroups(): Promise<{ groups: RbacGroup[] }> {
    return requestJson<{ groups: RbacGroup[] }>("/api/v1/rbac/groups");
  },

  createRbacGroup(payload: {
    name: string;
    description?: string;
    roleIds: string[];
    memberUsernames: string[];
  }): Promise<{ group: RbacGroup }> {
    return requestJson<{ group: RbacGroup }>("/api/v1/rbac/groups", jsonBody("POST", payload));
  },

  updateRbacGroup(
    id: string,
    payload: {
      name: string;
      description?: string;
      roleIds: string[];
      memberUsernames: string[];
    },
  ): Promise<{ group: RbacGroup }> {
    return requestJson<{ group: RbacGroup }>(
      `/api/v1/rbac/groups/${encodeURIComponent(id)}`,
      jsonBody("PATCH", payload),
    );
  },

  deleteRbacGroup(id: string): Promise<void> {
    return requestVoid(`/api/v1/rbac/groups/${encodeURIComponent(id)}`, {
      method: "DELETE",
    });
  },

  // ── Audit log (`audit:read`) ────────────────────────────────────
  getAuditLog(params: AuditQueryParams = {}): Promise<{ entries: AuditRecord[] } & ListCap> {
    return requestJson<{ entries: AuditRecord[] } & ListCap>(`/api/v1/audit${buildQuery(params)}`);
  },

  // ── Outbound notifications (`notify:read` / `notify:write`) ───────
  // Recent send records (newest first, server-capped), and the effective channels with
  // secrets redacted (`configured` says whether each channel's endpoint env is set; the URL
  // is never returned). The editable write side (getNotifyConfigRaw / putNotifyConfig,
  // notify:write) backs the console editor: raw carries each channel's `urlEnv` *name* (not
  // the secret) plus routing/groups so the editor round-trips fields it does not surface, and
  // the PUT is a validate-first whole-file write — endpoint secrets never leave env.
  getNotifyLog(
    params: NotifyLogQueryParams = {},
  ): Promise<{ items: NotifySendRecord[] } & ListCap> {
    return requestJson<{ items: NotifySendRecord[] } & ListCap>(
      `/api/v1/notify/log${buildQuery(params)}`,
    );
  },

  getNotifyConfig(): Promise<{ channels: NotifyChannelView[] }> {
    return requestJson<{ channels: NotifyChannelView[] }>("/api/v1/notify/config");
  },

  getNotifyConfigRaw(): Promise<{ config: NotifyConfig }> {
    return requestJson<{ config: NotifyConfig }>("/api/v1/notify/config/raw");
  },

  putNotifyConfig(config: NotifyConfig): Promise<{ config: NotifyConfig }> {
    return requestJson<{ config: NotifyConfig }>("/api/v1/notify/config", jsonBody("PUT", config));
  },

  // ── Message rules (`rules:write`) ───────────────────────────────
  // The effective rules (built-in defaults ⊕ rules.json) for the editor, and a validate-first
  // whole-file write. Retuning thresholds is deployment-domain config, not vehicle control; a
  // refused write surfaces as `error.message` = `invalid_rules` for the view to map.
  getAlertRules(): Promise<{ config: AlertRulesConfig }> {
    return requestJson<{ config: AlertRulesConfig }>("/api/v1/rules/config");
  },

  putAlertRules(config: AlertRulesConfig): Promise<{ config: AlertRulesConfig }> {
    return requestJson<{ config: AlertRulesConfig }>(
      "/api/v1/rules/config",
      jsonBody("PUT", config),
    );
  },

  // ── Scheduled reports (`reports:write`) ─────────────────────────
  // The scheduled-report config (reports.json) for the editor, and a validate-first whole-file
  // write. SMTP secrets stay in env (the schedule records only the `smtpEnv` variable name); a
  // refused write surfaces as `error.message` = `invalid_reports` for the view to map.
  getReportsConfig(): Promise<{ config: ReportsConfig }> {
    return requestJson<{ config: ReportsConfig }>("/api/v1/reports/config");
  },

  putReportsConfig(config: ReportsConfig): Promise<{ config: ReportsConfig }> {
    return requestJson<{ config: ReportsConfig }>(
      "/api/v1/reports/config",
      jsonBody("PUT", config),
    );
  },

  // ── Device / formation config (`vehicles:write` / `formations:write`) ──
  // Read + write vehicles.json / formations.json. Writing config is operator-domain (not
  // vehicle control); the backend validates, writes atomically, and hot-reloads. A refused
  // write surfaces as `error.message` = a stable code (invalid_vehicles / invalid_formations /
  // unknown_device_in_formation, or a 409 vehicle_in_use / formation_in_use whose `detail`
  // lists what still refers to it) for the view to map.
  getVehicleConfig(): Promise<{ vehicles: DeviceConfig[] }> {
    return requestJson<{ vehicles: DeviceConfig[] }>("/api/v1/vehicles");
  },

  putVehicleConfig(vehicles: DeviceConfig[]): Promise<{ vehicles: DeviceConfig[] }> {
    return requestJson<{ vehicles: DeviceConfig[] }>(
      "/api/v1/vehicles",
      jsonBody("PUT", { vehicles }),
    );
  },

  getFormationConfig(): Promise<FormationConfigResponse> {
    return requestJson<FormationConfigResponse>("/api/v1/formation-config");
  },

  putFormationConfig(formations: FormationConfig[]): Promise<{ formations: FormationConfig[] }> {
    return requestJson<{ formations: FormationConfig[] }>(
      "/api/v1/formation-config",
      jsonBody("PUT", { formations }),
    );
  },
};
