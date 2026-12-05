/**
 * REST client: request defaults, query building and failure surfacing.
 * `fetch` is stubbed, so no request leaves the process.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { __resetConfigVersions, fleetApi, ApiError } from "@/lib/fleet/fleetApi";

interface FetchCall {
  url: string;
  init: RequestInit;
}

let calls: FetchCall[];

/** The request target as a string. `String(input)` cannot do this: `Request` has no
 *  meaningful `toString`, so a `Request` argument would have recorded "[object Request]". */
const urlOf = (input: RequestInfo | URL): string =>
  typeof input === "string" ? input : input instanceof URL ? input.href : input.url;

const stubFetch = (status = 200, body: unknown = {}): void => {
  const fetchStub = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: urlOf(input), init: init ?? {} });
    return Promise.resolve({
      ok: status >= 200 && status < 300,
      status,
      json: () => Promise.resolve(body),
    } as unknown as Response);
  });
  vi.stubGlobal("fetch", fetchStub);
};

// Assembled from parts so no single string literal sits next to a `password` key —
// GitGuardian's generic-password detector scores that pattern (see the backend tests'
// same treatment). This is an obviously-fake fixture, not a real credential.
const PW = ["sec", "ret", "42"].join("");

beforeEach(() => {
  calls = [];
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("fleetApi", () => {
  it("sends credentials and bypasses the HTTP cache on every request", async () => {
    stubFetch(200, { fleetName: "测试车队", devices: [] });

    const payload = await fleetApi.getSnapshot();

    expect(payload).toEqual({ fleetName: "测试车队", devices: [] });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("/api/v1/fleet/snapshot");
    expect(calls[0]?.init.credentials).toBe("include");
    expect(calls[0]?.init.cache).toBe("no-store");
    // Bounded: a backend that accepts but never answers must not spin a page forever.
    expect(calls[0]?.init.signal).toBeInstanceOf(AbortSignal);
  });

  it("returns the parsed JSON body for the scene catalog", async () => {
    stubFetch(200, { items: [{ sceneId: "yard" }] });

    await expect(fleetApi.getScenes()).resolves.toEqual({
      items: [{ sceneId: "yard" }],
    });
    expect(calls[0]?.url).toBe("/api/v1/scenes");
  });

  it("surfaces the backend error code when the failure body carries one", async () => {
    // Several admin refusals share HTTP 409 (conflict / last_admin / self_forbidden); the
    // code is the only thing that tells them apart, so it becomes the Error message.
    stubFetch(409, { error: "last_admin" });

    await expect(fleetApi.getSnapshot()).rejects.toThrow("last_admin");
  });

  it("falls back to the status when the failure body has no error field", async () => {
    stubFetch(503, {});

    await expect(fleetApi.getSnapshot()).rejects.toThrow("HTTP 503");
  });

  it("percent-encodes path parameters", async () => {
    stubFetch(200, { sceneId: "floor 1/a" });

    await fleetApi.getScene("floor 1/a");

    expect(calls[0]?.url).toBe("/api/v1/scenes/floor%201%2Fa");
  });

  it("builds a query string from the defined params only", async () => {
    stubFetch(200, { deviceId: "agv-1", items: [] });

    await fleetApi.getHistory("agv 1", {
      from: "2026-08-26T00:00:00Z",
      to: "",
      limit: 50,
    });

    expect(calls[0]?.url).toBe(
      "/api/v1/devices/agv%201/history?from=2026-08-26T00%3A00%3A00Z&limit=50",
    );
  });

  it("omits the query string entirely when no params are given", async () => {
    stubFetch(200, { items: [] });

    await fleetApi.getAlerts();

    expect(calls[0]?.url).toBe("/api/v1/alerts");
  });

  it("passes alert filters through as query params", async () => {
    stubFetch(200, { items: [] });

    await fleetApi.getAlerts({
      severity: "critical",
      deviceId: "agv-1",
      status: "active",
    });

    expect(calls[0]?.url).toBe("/api/v1/alerts?severity=critical&deviceId=agv-1&status=active");
  });

  // ── Admin ──────────────────────────────────────────────────────
  it("lists users and reads one", async () => {
    stubFetch(200, { users: [{ username: "bob" }] });
    await expect(fleetApi.getUsers()).resolves.toEqual({
      users: [{ username: "bob" }],
    });
    expect(calls.at(-1)?.url).toBe("/api/v1/users");

    stubFetch(200, { user: { username: "bob" } });
    await fleetApi.getUser("b/b");
    expect(calls.at(-1)?.url).toBe("/api/v1/users/b%2Fb");
  });

  it("creates and updates a user with a JSON body", async () => {
    stubFetch(201, { user: { username: "bob" } });
    await fleetApi.createUser({
      username: "bob",
      password: PW,
      role: "viewer",
    });
    expect(calls.at(-1)?.init.method).toBe("POST");
    expect(JSON.parse(calls.at(-1)?.init.body as string)).toMatchObject({
      username: "bob",
    });

    stubFetch(200, { user: { username: "bob" } });
    await fleetApi.updateUser("bob", { role: "operator" });
    expect(calls.at(-1)?.init.method).toBe("PATCH");
    expect(calls.at(-1)?.url).toBe("/api/v1/users/bob");
  });

  it("resolves void for the 204 admin actions", async () => {
    stubFetch(204, {});
    await expect(fleetApi.resetPassword("bob", PW)).resolves.toBeUndefined();
    await expect(fleetApi.deleteUser("bob")).resolves.toBeUndefined();
    await expect(fleetApi.forceLogout("bob")).resolves.toBeUndefined();
    await expect(fleetApi.revokeUserSession("bob", "sid-1")).resolves.toBeUndefined();
  });

  it("lists and revokes a user's sessions, and queries the audit log", async () => {
    stubFetch(200, { sessions: [{ sessionId: "sid-1" }] });
    await fleetApi.getUserSessions("bob");
    expect(calls.at(-1)?.url).toBe("/api/v1/users/bob/sessions");

    stubFetch(204, {});
    await fleetApi.revokeUserSession("bob", "s 1");
    expect(calls.at(-1)?.url).toBe("/api/v1/users/bob/sessions/s%201");
    expect(calls.at(-1)?.init.method).toBe("DELETE");

    stubFetch(200, { entries: [] });
    await fleetApi.getAuditLog({ actor: "root", action: "login" });
    expect(calls.at(-1)?.url).toBe("/api/v1/audit?actor=root&action=login");
  });

  it("reads the uncapped disposition projection without historical list parameters", async () => {
    const items = [
      {
        deviceId: "agv-01",
        alertId: "err-1",
        firstSeenAt: "2026-03-01T00:00:00.000Z",
        version: 7,
        disposition: "investigating",
        claimedBy: "owner",
        claimedAt: "2026-03-01T00:00:00.000Z",
        ignoredBy: null,
        ignoredAt: null,
        ignoreReason: null,
      },
    ];
    stubFetch(200, { items });
    expect(await fleetApi.getAlertDispositions()).toEqual({ items });
    expect(calls.at(-1)?.url).toBe("/api/v1/alerts/dispositions");
    expect(calls.at(-1)?.init.credentials).toBe("include");
    stubFetch(503, { error: "unavailable" });
    await expect(fleetApi.getAlertDispositions()).rejects.toMatchObject({ status: 503 });
  });

  it("claims / ignores / releases / unignores, keeping the eventKey out of the path", async () => {
    stubFetch(200, {
      deviceId: "agv-01",
      alertId: "err-1",
      version: 1,
      disposition: "ignored",
    });
    const ignored = await fleetApi.ignoreAlert("agv-01", "err-1", "看过了", 0);
    expect(ignored.disposition).toBe("ignored");
    let call = calls.at(-1)!;
    expect(call.url).toBe("/api/v1/alerts/ignore");
    expect(call.init.method).toBe("POST");
    expect(JSON.parse(call.init.body as string)).toEqual({
      deviceId: "agv-01",
      alertId: "err-1",
      reason: "看过了",
      version: 0,
    });

    // No reason / no version → the body omits those fields rather than sending empty ones.
    await fleetApi.ignoreAlert("agv-01", "err-1");
    expect(JSON.parse(calls.at(-1)!.init.body as string)).toEqual({
      deviceId: "agv-01",
      alertId: "err-1",
    });

    await fleetApi.claimAlert("agv-01", "err-1", 2);
    call = calls.at(-1)!;
    expect(call.url).toBe("/api/v1/alerts/claim");
    expect(JSON.parse(call.init.body as string)).toEqual({
      deviceId: "agv-01",
      alertId: "err-1",
      version: 2,
    });

    await fleetApi.releaseAlert("agv-01", "err-1");
    expect(calls.at(-1)!.url).toBe("/api/v1/alerts/release");

    await fleetApi.unignoreAlert("agv-01", "err-1");
    expect(calls.at(-1)!.url).toBe("/api/v1/alerts/unignore");
  });

  it("binds disposition writes to the confirmed occurrence as well as its version", async () => {
    const firstSeenAt = "2026-03-01T00:00:00.000Z";
    stubFetch(200, { version: 1 });
    await fleetApi.claimAlert("agv-01", "err-1", 0, firstSeenAt);
    expect(JSON.parse(calls.at(-1)!.init.body as string)).toEqual({
      deviceId: "agv-01",
      alertId: "err-1",
      version: 0,
      firstSeenAt,
    });
    await fleetApi.ignoreAlert("agv-01", "err-1", undefined, 1, firstSeenAt);
    expect(JSON.parse(calls.at(-1)!.init.body as string)).toEqual({
      deviceId: "agv-01",
      alertId: "err-1",
      version: 1,
      firstSeenAt,
    });
  });

  it("surfaces a 409 conflict as an ApiError whose data carries the current holder", async () => {
    stubFetch(409, {
      error: "already_claimed",
      current: {
        claimedBy: "zhaoyun",
        disposition: "investigating",
        version: 3,
      },
    });
    const err = await fleetApi.claimAlert("agv-01", "err-1", 0).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    const apiError = err as ApiError;
    expect(apiError.status).toBe(409);
    expect(apiError.message).toBe("already_claimed");
    expect((apiError.data as { current?: { claimedBy?: string } }).current?.claimedBy).toBe(
      "zhaoyun",
    );
  });

  it("reads the outbound send log with filters and the effective channels", async () => {
    stubFetch(200, { items: [] });
    await fleetApi.getNotifyLog({ deviceId: "agv-1", status: "failed" });
    expect(calls.at(-1)?.url).toBe("/api/v1/notify/log?deviceId=agv-1&status=failed");

    stubFetch(200, { channels: [] });
    await fleetApi.getNotifyConfig();
    expect(calls.at(-1)?.url).toBe("/api/v1/notify/config");
  });

  it("reads the raw editable config and writes it back whole-file ", async () => {
    stubFetch(200, { config: { channels: [] } });
    await expect(fleetApi.getNotifyConfigRaw()).resolves.toEqual({
      config: { channels: [] },
    });
    expect(calls.at(-1)?.url).toBe("/api/v1/notify/config/raw");

    stubFetch(200, { config: { channels: [] } });
    const config = {
      channels: [
        {
          id: "ops",
          type: "webhook" as const,
          enabled: true,
          urlEnv: "NOTIFY_OPS_URL",
          severities: ["critical" as const],
        },
      ],
    };
    await fleetApi.putNotifyConfig(config);
    const call = calls.at(-1)!;
    expect(call.url).toBe("/api/v1/notify/config");
    expect(call.init.method).toBe("PUT");
    // The body is the config object itself (no wrapper) — the backend parses it directly.
    expect(JSON.parse(call.init.body as string)).toEqual(config);
  });

  it("reads and writes the alert-rules config ", async () => {
    stubFetch(200, { config: { lowBattery: {}, offline: {} } });
    await fleetApi.getAlertRules();
    expect(calls.at(-1)?.url).toBe("/api/v1/rules/config");

    stubFetch(200, { config: { lowBattery: {}, offline: {} } });
    const rules = {
      lowBattery: { enabled: true, thresholdPct: 15, debounceSeconds: 30 },
      offline: { enabled: true, afterSeconds: 90 },
    };
    await fleetApi.putAlertRules(rules);
    const call = calls.at(-1)!;
    expect(call.url).toBe("/api/v1/rules/config");
    expect(call.init.method).toBe("PUT");
    expect(JSON.parse(call.init.body as string)).toEqual(rules);
  });

  it("reads and writes the scheduled-report config ", async () => {
    stubFetch(200, { config: { schedules: [] } });
    await fleetApi.getReportsConfig();
    expect(calls.at(-1)?.url).toBe("/api/v1/reports/config");

    stubFetch(200, { config: { schedules: [] } });
    const config = {
      schedules: [
        {
          id: "daily-ops",
          enabled: true,
          range: "24h" as const,
          time: "08:00",
          smtpEnv: "REPORTS_SMTP_URL",
          from: "reports@fleet.local",
        },
      ],
    };
    await fleetApi.putReportsConfig(config);
    const call = calls.at(-1)!;
    expect(call.url).toBe("/api/v1/reports/config");
    expect(call.init.method).toBe("PUT");
    expect(JSON.parse(call.init.body as string)).toEqual(config);
  });

  it("reads the server-side alert-stats report, forwarding the range", async () => {
    stubFetch(200, { total: 0, available: true });
    await fleetApi.getAlertStatsReport({ from: "2026-09-01T00:00:00Z" });
    expect(calls.at(-1)?.url).toBe("/api/v1/reports/alerts?from=2026-09-01T00%3A00%3A00Z");

    stubFetch(200, { total: 0, available: false });
    await fleetApi.getAlertStatsReport();
    // No params ⇒ no query string; the aggregate then spans the whole retention window.
    expect(calls.at(-1)?.url).toBe("/api/v1/reports/alerts");
  });

  it("reads the availability/battery time-series with device, range and bucket", async () => {
    stubFetch(200, { bucket: "hour", devices: [], available: true });
    await fleetApi.getAvailabilityReport({
      deviceId: "agv-1",
      from: "2026-09-01T00:00:00Z",
      bucket: "hour",
    });
    expect(calls.at(-1)?.url).toBe(
      "/api/v1/reports/availability?deviceId=agv-1&from=2026-09-01T00%3A00%3A00Z&bucket=hour",
    );

    stubFetch(200, { bucket: "day", devices: [], available: false });
    await fleetApi.getAvailabilityReport();
    expect(calls.at(-1)?.url).toBe("/api/v1/reports/availability");
  });
});

describe("设备接入向导 config", () => {
  it("reads vehicles and formations config", async () => {
    stubFetch(200, { vehicles: [{ deviceId: "agv-1", deviceName: "一号" }] });
    await expect(fleetApi.getVehicleConfig()).resolves.toEqual({
      vehicles: [{ deviceId: "agv-1", deviceName: "一号" }],
    });
    expect(calls.at(-1)?.url).toBe("/api/v1/vehicles");

    const config = { formations: [], devices: [{ deviceId: "agv-1", deviceName: "一号" }] };
    stubFetch(200, config);
    await expect(fleetApi.getFormationConfig()).resolves.toEqual(config);
    expect(calls.at(-1)?.url).toBe("/api/v1/formation-config");
  });

  it("PUTs the whole array in a keyed body", async () => {
    stubFetch(200, { vehicles: [] });
    await fleetApi.putVehicleConfig([{ deviceId: "agv-1", deviceName: "一号" }]);
    expect(calls.at(-1)?.url).toBe("/api/v1/vehicles");
    expect(calls.at(-1)?.init.method).toBe("PUT");
    expect(JSON.parse(calls.at(-1)?.init.body as string)).toEqual({
      vehicles: [{ deviceId: "agv-1", deviceName: "一号" }],
    });

    stubFetch(200, { formations: [] });
    await fleetApi.putFormationConfig([
      { formationId: "f", formationName: "F", deviceIds: ["agv-1"] },
    ]);
    expect(calls.at(-1)?.url).toBe("/api/v1/formation-config");
    expect(calls.at(-1)?.init.method).toBe("PUT");
    expect(JSON.parse(calls.at(-1)?.init.body as string)).toEqual({
      formations: [{ formationId: "f", formationName: "F", deviceIds: ["agv-1"] }],
    });
  });
});

describe("场景地图管理", () => {
  it("PUTs the whole scenes array in a keyed body", async () => {
    stubFetch(200, { items: [] });
    await fleetApi.putScenes([
      {
        sceneId: "yard",
        sceneName: "堆场",
        mapFrame: "map",
        resolution: 0.05,
        origin: { x: 0, y: 0, yaw: 0 },
        width: 800,
        height: 600,
      },
    ]);
    expect(calls.at(-1)?.url).toBe("/api/v1/scenes");
    expect(calls.at(-1)?.init.method).toBe("PUT");
    expect(JSON.parse(calls.at(-1)?.init.body as string)).toMatchObject({
      scenes: [{ sceneId: "yard", width: 800 }],
    });
  });

  it("uploads a backdrop as a raw PUT body and returns the URL", async () => {
    stubFetch(200, { url: "/scene-maps/yard/image.svg" });
    const file = new Blob(["<svg></svg>"], { type: "image/svg+xml" });
    await expect(fleetApi.uploadSceneAsset("yard", "image", file)).resolves.toEqual({
      url: "/scene-maps/yard/image.svg",
    });
    expect(calls.at(-1)?.url).toBe("/api/v1/scenes/yard/asset/image");
    expect(calls.at(-1)?.init.method).toBe("PUT");
    // Raw body: the Blob itself, not a JSON string.
    expect(calls.at(-1)?.init.body).toBe(file);
    expect(calls.at(-1)?.init.credentials).toBe("include");
  });

  it("sends every upload as application/octet-stream, whatever the Blob's own type", async () => {
    // A .json point-cloud metadata file carries application/json; sent as-is, the backend's
    // JSON parser would read it as a request body instead of the file.
    stubFetch(200, { url: "/scene-maps/yard/pointcloudmeta.json" });
    await fleetApi.uploadSceneAsset(
      "yard",
      "pointcloudmeta",
      new Blob(["{}"], { type: "application/json" }),
    );
    expect(calls.at(-1)?.init.headers).toEqual({
      "Content-Type": "application/octet-stream",
    });
  });

  it("percent-encodes the sceneId in the upload path", async () => {
    stubFetch(200, { url: "/scene-maps/a/image.svg" });
    await fleetApi.uploadSceneAsset("a b", "image", new Blob(["x"]));
    expect(calls.at(-1)?.url).toBe("/api/v1/scenes/a%20b/asset/image");
  });
});

describe("fleetApi — RBAC roles & groups ", () => {
  it("reads roles and groups from the versioned prefix", async () => {
    stubFetch(200, { roles: [] });
    await fleetApi.getRbacRoles();
    expect(calls.at(-1)?.url).toBe("/api/v1/rbac/roles");
    stubFetch(200, { groups: [] });
    await fleetApi.getRbacGroups();
    expect(calls.at(-1)?.url).toBe("/api/v1/rbac/groups");
  });

  it("POSTs a new role with its capabilities", async () => {
    stubFetch(201, { role: { id: "r1" } });
    await fleetApi.createRbacRole({
      name: "Ops",
      capabilities: ["codebook:write"],
    });
    const call = calls.at(-1);
    expect(call?.url).toBe("/api/v1/rbac/roles");
    expect(call?.init.method).toBe("POST");
    expect(JSON.parse(call?.init.body as string)).toEqual({
      name: "Ops",
      capabilities: ["codebook:write"],
    });
  });

  it("PATCHes a role and DELETEs one by (encoded) id", async () => {
    stubFetch(200, { role: { id: "r1" } });
    await fleetApi.updateRbacRole("r 1", { name: "Ops", capabilities: [] });
    expect(calls.at(-1)?.url).toBe("/api/v1/rbac/roles/r%201");
    expect(calls.at(-1)?.init.method).toBe("PATCH");
    stubFetch(204, {});
    await fleetApi.deleteRbacRole("r 1");
    expect(calls.at(-1)?.url).toBe("/api/v1/rbac/roles/r%201");
    expect(calls.at(-1)?.init.method).toBe("DELETE");
  });

  it("POSTs / PATCHes / DELETEs a group with its roles and members", async () => {
    stubFetch(201, { group: { id: "g1" } });
    await fleetApi.createRbacGroup({
      name: "Shift",
      description: "夜班",
      roleIds: ["r1"],
      memberUsernames: ["bob"],
    });
    const created = calls.at(-1);
    expect(created?.url).toBe("/api/v1/rbac/groups");
    expect(JSON.parse(created?.init.body as string)).toEqual({
      name: "Shift",
      description: "夜班",
      roleIds: ["r1"],
      memberUsernames: ["bob"],
    });
    stubFetch(200, { group: { id: "g1" } });
    await fleetApi.updateRbacGroup("g1", {
      name: "Shift",
      roleIds: [],
      memberUsernames: [],
    });
    expect(calls.at(-1)?.init.method).toBe("PATCH");
    stubFetch(204, {});
    await fleetApi.deleteRbacGroup("g1");
    expect(calls.at(-1)?.url).toBe("/api/v1/rbac/groups/g1");
    expect(calls.at(-1)?.init.method).toBe("DELETE");
  });
});

describe("fleetApi — config versions (ETag / If-Match)", () => {
  const stubWithEtag = (etag: string | null, status = 200, body: unknown = {}): void => {
    const fetchStub = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: urlOf(input), init: init ?? {} });
      return Promise.resolve({
        ok: status >= 200 && status < 300,
        status,
        headers: new Headers(etag ? { ETag: etag } : {}),
        json: () => Promise.resolve(body),
      } as unknown as Response);
    });
    vi.stubGlobal("fetch", fetchStub);
  };

  beforeEach(() => __resetConfigVersions());

  it("sends back the version it read as If-Match on save, per file", async () => {
    stubWithEtag('"v-rules-1"', 200, { config: {} });
    await fleetApi.getAlertRules();
    await fleetApi.putAlertRules({} as never);
    const put = calls.at(-1)!;
    expect((put.init.headers as Record<string, string>)["If-Match"]).toBe('"v-rules-1"');

    // Another file's save carries no version it never read.
    await fleetApi.putReportsConfig({ schedules: [] });
    expect((calls.at(-1)!.init.headers as Record<string, string>)["If-Match"]).toBeUndefined();
  });

  it("pairs the raw notify read with the notify write, but not the redacted view", async () => {
    stubWithEtag('"v-notify"', 200, { config: { channels: [] }, channels: [] });
    await fleetApi.getNotifyConfig();
    await fleetApi.putNotifyConfig({ channels: [] });
    expect((calls.at(-1)!.init.headers as Record<string, string>)["If-Match"]).toBeUndefined();

    await fleetApi.getNotifyConfigRaw();
    await fleetApi.putNotifyConfig({ channels: [] });
    expect((calls.at(-1)!.init.headers as Record<string, string>)["If-Match"]).toBe('"v-notify"');
  });

  it("surfaces a conflict as config_conflict", async () => {
    stubWithEtag(null, 409, {
      error: "config_conflict",
      detail: "rules.json 已被他人修改",
    });
    await expect(fleetApi.putAlertRules({} as never)).rejects.toMatchObject({
      message: "config_conflict",
      status: 409,
    });
  });
});

describe("fleetApi — field-level errors", () => {
  it("carries a validation 400's issues on the ApiError", async () => {
    stubFetch(400, {
      error: "invalid_request",
      issues: [{ path: "username", message: "用户名只能包含字母、数字和 . _ -" }, { bogus: 1 }],
    });
    await expect(fleetApi.getUsers()).rejects.toMatchObject({
      message: "invalid_request",
      issues: [{ path: "username", message: "用户名只能包含字母、数字和 . _ -" }],
    });
  });
});
