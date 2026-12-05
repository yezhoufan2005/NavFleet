import { describe, it, expect } from "vitest";
import { Persistence } from "../src/persistence";
import type { DeviceAlert, UserRole } from "../src/types";
import request from "supertest";
import { createTestApp, sessionCookie, storedAlert } from "./helpers/testApp";

/**
 * Message disposition API (claim / release / ignore / unignore). The role gate is pinned in
 * http-rbac; here we cover the router → persistence wiring: a successful write audits, broadcasts
 * and returns the disposition; a missing occurrence is 404; a version conflict is 409 with the
 * current holder; a malformed body is 400. Collaborators are stubbed — the persistence state
 * machine and optimistic lock are unit-tested in persistence-mongo.
 */
const OPERATOR = sessionCookie("operator", "op-1");
const REF = { deviceId: "agv-01", alertId: "err-1" };

describe("POST /api/alerts/claim", () => {
  it("claims an active occurrence, audits, broadcasts and returns the disposition", async () => {
    const context = createTestApp();
    context.persistence.claimAlert.mockResolvedValue({
      ok: true,
      alert: storedAlert({ claimedBy: "op-1", claimedAt: "2026-01-01T00:00:00.000Z", version: 1 }),
    });

    const response = await request(context.app)
      .post("/api/alerts/claim")
      .set("Cookie", OPERATOR)
      .send({ ...REF, version: 0 });

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      deviceId: "agv-01",
      alertId: "err-1",
      disposition: "investigating",
      claimedBy: "op-1",
      version: 1,
    });
    // eventKey is assembled server-side from the body, never taken from a path segment.
    expect(context.persistence.claimAlert).toHaveBeenCalledWith(
      "agv-01:err-1",
      "op-1",
      expect.any(Date),
      0,
      undefined,
    );
    expect(context.auditService.record).toHaveBeenCalledWith(
      expect.objectContaining({ actor: "op-1", action: "alert_claim", target: "agv-01:err-1" }),
    );
    expect(context.store.broadcastAlertDisposition).toHaveBeenCalledWith(
      expect.objectContaining({ deviceId: "agv-01", alertId: "err-1", claimedBy: "op-1" }),
    );
  });

  it("409s a version conflict with the current holder, neither auditing nor broadcasting", async () => {
    const context = createTestApp();
    context.persistence.claimAlert.mockResolvedValue({
      ok: false,
      error: "already_claimed",
      current: storedAlert({ claimedBy: "zhaoyun", version: 1 }),
    });

    const response = await request(context.app)
      .post("/api/alerts/claim")
      .set("Cookie", OPERATOR)
      .send(REF);

    expect(response.status).toBe(409);
    expect(response.body).toMatchObject({
      error: "already_claimed",
      current: { claimedBy: "zhaoyun", disposition: "investigating" },
    });
    expect(context.auditService.record).not.toHaveBeenCalled();
    expect(context.store.broadcastAlertDisposition).not.toHaveBeenCalled();
  });

  it("404s when no active occurrence matches", async () => {
    const context = createTestApp();
    context.persistence.claimAlert.mockResolvedValue({
      ok: false,
      error: "not_found",
      current: null,
    });

    const response = await request(context.app)
      .post("/api/alerts/claim")
      .set("Cookie", OPERATOR)
      .send(REF);

    expect(response.status).toBe(404);
  });

  it("400s a body missing deviceId/alertId, without touching persistence", async () => {
    const context = createTestApp();
    const response = await request(context.app)
      .post("/api/alerts/claim")
      .set("Cookie", OPERATOR)
      .send({ deviceId: "agv-01" });

    expect(response.status).toBe(400);
    expect(context.persistence.claimAlert).not.toHaveBeenCalled();
  });
});

describe("POST /api/alerts/release", () => {
  it("releases a claim (passes the actor and admin flag) and returns unhandled", async () => {
    const context = createTestApp();
    context.persistence.releaseAlert.mockResolvedValue({
      ok: true,
      alert: storedAlert({ version: 2 }),
    });

    const response = await request(context.app)
      .post("/api/alerts/release")
      .set("Cookie", OPERATOR)
      .send({ ...REF, version: 1 });

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ disposition: "unhandled", version: 2 });
    expect(context.persistence.releaseAlert).toHaveBeenCalledWith(
      "agv-01:err-1",
      "op-1",
      false,
      1,
      undefined,
    );
    expect(context.auditService.record).toHaveBeenCalledWith(
      expect.objectContaining({ action: "alert_release", target: "agv-01:err-1" }),
    );
  });

  it("403s when the caller is not the claimant", async () => {
    const context = createTestApp();
    context.persistence.releaseAlert.mockResolvedValue({
      ok: false,
      error: "not_claimant",
      current: storedAlert({ claimedBy: "zhaoyun", version: 1 }),
    });

    const response = await request(context.app)
      .post("/api/alerts/release")
      .set("Cookie", OPERATOR)
      .send(REF);

    expect(response.status).toBe(403);
    expect(context.store.broadcastAlertDisposition).not.toHaveBeenCalled();
  });
});

describe("POST /api/alerts/ignore", () => {
  it("ignores an occurrence with an optional reason and returns ignored", async () => {
    const context = createTestApp();
    context.persistence.ignoreAlert.mockResolvedValue({
      ok: true,
      alert: storedAlert({ ignoredBy: "op-1", ignoreReason: "噪声", version: 1 }),
    });

    const response = await request(context.app)
      .post("/api/alerts/ignore")
      .set("Cookie", OPERATOR)
      .send({ ...REF, reason: "噪声" });

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ disposition: "ignored", ignoredBy: "op-1" });
    expect(context.persistence.ignoreAlert).toHaveBeenCalledWith(
      "agv-01:err-1",
      "op-1",
      "噪声",
      expect.any(Date),
      undefined,
      false,
      undefined,
    );
    expect(context.auditService.record).toHaveBeenCalledWith(
      expect.objectContaining({ action: "alert_ignore", target: "agv-01:err-1" }),
    );
  });

  it("passes null when no reason is given", async () => {
    const context = createTestApp();
    context.persistence.ignoreAlert.mockResolvedValue({ ok: true, alert: storedAlert() });
    await request(context.app).post("/api/alerts/ignore").set("Cookie", OPERATOR).send(REF);
    expect(context.persistence.ignoreAlert).toHaveBeenCalledWith(
      "agv-01:err-1",
      "op-1",
      null,
      expect.any(Date),
      undefined,
      false,
      undefined,
    );
  });
});

describe("POST /api/alerts/unignore", () => {
  it("cancels an ignore and returns unhandled", async () => {
    const context = createTestApp();
    context.persistence.unignoreAlert.mockResolvedValue({
      ok: true,
      alert: storedAlert({ version: 2 }),
    });

    const response = await request(context.app)
      .post("/api/alerts/unignore")
      .set("Cookie", OPERATOR)
      .send(REF);

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ disposition: "unhandled" });
    expect(context.persistence.unignoreAlert).toHaveBeenCalledWith(
      "agv-01:err-1",
      "op-1",
      false,
      undefined,
      undefined,
    );
    expect(context.auditService.record).toHaveBeenCalledWith(
      expect.objectContaining({ action: "alert_unignore", target: "agv-01:err-1" }),
    );
  });

  it("404s an unknown occurrence", async () => {
    const context = createTestApp();
    context.persistence.unignoreAlert.mockResolvedValue({
      ok: false,
      error: "not_found",
      current: null,
    });
    const response = await request(context.app)
      .post("/api/alerts/unignore")
      .set("Cookie", OPERATOR)
      .send(REF);
    expect(response.status).toBe(404);
  });
});

describe("disposition authorization against the real persistence state machine", () => {
  const actors: {
    name: string;
    username: string;
    role: UserRole;
    grouped?: boolean;
    kiosk?: boolean;
  }[] = [
    { name: "claimant", username: "owner", role: "operator" },
    { name: "other operator", username: "other", role: "operator" },
    { name: "administrator", username: "admin", role: "admin" },
    { name: "plain viewer", username: "owner", role: "viewer" },
    { name: "group-granted claimant", username: "owner", role: "viewer", grouped: true },
    { name: "group-granted other viewer", username: "other", role: "viewer", grouped: true },
    { name: "group-granted kiosk", username: "owner", role: "viewer", grouped: true, kiosk: true },
    { name: "ignorer", username: "ignorer", role: "operator" },
  ];
  const at = new Date("2026-03-01T08:00:00.000Z");
  const liveAlert: DeviceAlert = {
    id: REF.alertId,
    title: "test",
    detail: "",
    source: "rule-engine",
    severity: "warning",
    ts: at.toISOString(),
  };
  for (const state of ["unhandled", "investigating", "ignored"] as const) {
    for (const actor of actors) {
      for (const action of ["claim", "release", "ignore", "unignore"] as const) {
        it(`${actor.name}: ${state} / ${action}`, async () => {
          const memory = new Persistence();
          await memory.upsertAlerts(REF.deviceId, [liveAlert]);
          if (state !== "unhandled") await memory.claimAlert("agv-01:err-1", "owner", at, 0);
          if (state === "ignored")
            await memory.ignoreAlert("agv-01:err-1", "ignorer", null, at, 1, true);
          const ctx = createTestApp();
          ctx.persistence.claimAlert.mockImplementation((...args) => memory.claimAlert(...args));
          ctx.persistence.releaseAlert.mockImplementation((...args) =>
            memory.releaseAlert(...args),
          );
          ctx.persistence.ignoreAlert.mockImplementation((...args) => memory.ignoreAlert(...args));
          ctx.persistence.unignoreAlert.mockImplementation((...args) =>
            memory.unignoreAlert(...args),
          );
          ctx.persistence.queryActiveDispositions.mockImplementation(() =>
            memory.queryActiveDispositions(),
          );
          const lookup = ctx.authService.findByUsername.getMockImplementation()!;
          ctx.authService.findByUsername.mockImplementation(async (name) => {
            const user = await lookup(name);
            return user ? { ...user, kiosk: actor.kiosk } : null;
          });
          if (actor.grouped) {
            ctx.persistence.loadRbacState.mockResolvedValue({
              roles: [
                {
                  id: "ack",
                  name: "Handling",
                  capabilities: ["alerts:ack"],
                  createdAt: at.toISOString(),
                  updatedAt: at.toISOString(),
                },
              ],
              groups: [
                {
                  id: "shift",
                  name: "Shift",
                  description: "",
                  roleIds: ["ack"],
                  memberUsernames: [actor.username],
                  createdAt: at.toISOString(),
                  updatedAt: at.toISOString(),
                },
              ],
            });
            await ctx.rbacService.init();
          }
          const cap = !actor.kiosk && (actor.grouped || actor.role !== "viewer");
          const owner = actor.role === "admin" || actor.username === "owner";
          const ignorer = actor.role === "admin" || actor.username === "ignorer";
          const expected = !cap
            ? 403
            : action === "claim"
              ? state === "unhandled"
                ? 200
                : 409
              : action === "release"
                ? state !== "investigating"
                  ? 409
                  : owner
                    ? 200
                    : 403
                : action === "ignore"
                  ? state === "ignored"
                    ? 409
                    : state === "investigating" && !owner
                      ? 403
                      : 200
                  : state !== "ignored"
                    ? 409
                    : ignorer
                      ? 200
                      : 403;
          const version = state === "ignored" ? 2 : state === "investigating" ? 1 : 0;
          const response = await request(ctx.app)
            .post(`/api/alerts/${action}`)
            .set("Cookie", sessionCookie(actor.role, actor.username))
            .send({ ...REF, version, actor: "owner", by: "owner", isAdmin: true });
          const body = response.body as { claimedBy?: string; ignoredBy?: string; error?: string };
          expect(response.status).toBe(expected);
          if (expected === 200) {
            expect(ctx.auditService.record).toHaveBeenCalledWith(
              expect.objectContaining({ actor: actor.username }),
            );
            if (action === "claim") expect(body.claimedBy).toBe(actor.username);
            if (action === "ignore") expect(body.ignoredBy).toBe(actor.username);
            if (action === "unignore")
              expect(response.body).toMatchObject({
                disposition: "investigating",
                claimedBy: "owner",
                claimedAt: at.toISOString(),
              });
          } else {
            expect(ctx.auditService.record).not.toHaveBeenCalled();
            expect(ctx.store.broadcastAlertDisposition).not.toHaveBeenCalled();
            if (cap && expected === 403)
              expect(body.error).toBe(action === "unignore" ? "not_ignorer" : "not_claimant");
          }
          const read = await request(ctx.app)
            .get("/api/v1/alerts/dispositions")
            .set("Cookie", sessionCookie(actor.role, actor.username));
          expect(read.status).toBe(200);
          expect((read.body as { items: unknown[] }).items).toHaveLength(1);
        });
      }
    }
  }

  it("does not treat a failed projection read as an empty active set", async () => {
    const ctx = createTestApp();
    ctx.persistence.queryActiveDispositions.mockRejectedValue(new Error("read unavailable"));
    const response = await request(ctx.app).get("/api/alerts/dispositions").set("Cookie", OPERATOR);
    expect(response.status).toBe(500);
    expect(response.body).not.toHaveProperty("items");
  });
});

describe("occurrence-bound optimistic writes", () => {
  it("409s an old occurrence even if the new occurrence restarted at version zero", async () => {
    const memory = new Persistence();
    const firstSeenAt = "2026-03-02T08:00:00.000Z";
    await memory.upsertAlerts(REF.deviceId, [
      {
        id: REF.alertId,
        title: "test",
        detail: "",
        severity: "warning",
        source: "rule-engine",
        ts: firstSeenAt,
        firstSeenAt,
      },
    ]);
    const ctx = createTestApp();
    ctx.persistence.claimAlert.mockImplementation((...args) => memory.claimAlert(...args));
    const stale = await request(ctx.app)
      .post("/api/alerts/claim")
      .set("Cookie", OPERATOR)
      .send({ ...REF, version: 0, firstSeenAt: "2026-03-01T08:00:00.000Z" });
    expect(stale.status).toBe(409);
    expect(stale.body).toMatchObject({
      error: "conflict",
      current: { firstSeenAt, version: 0, claimedBy: null },
    });
    expect(ctx.auditService.record).not.toHaveBeenCalled();
    const fresh = await request(ctx.app)
      .post("/api/alerts/claim")
      .set("Cookie", OPERATOR)
      .send({ ...REF, version: 0, firstSeenAt });
    expect(fresh.status).toBe(200);
    expect(fresh.body).toMatchObject({ firstSeenAt, version: 1, claimedBy: "op-1" });
  });

  it("rejects invalid occurrence timestamps before persistence", async () => {
    const ctx = createTestApp();
    const response = await request(ctx.app)
      .post("/api/alerts/claim")
      .set("Cookie", OPERATOR)
      .send({ ...REF, version: 0, firstSeenAt: "not-a-date" });
    expect(response.status).toBe(400);
    expect(ctx.persistence.claimAlert).not.toHaveBeenCalled();
  });
});
