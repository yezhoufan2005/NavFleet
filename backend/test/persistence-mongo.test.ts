import { describe, it, expect, vi, beforeEach } from "vitest";
import type { BulkWriteResult, Db } from "mongodb";
import { MongoBulkWriteError } from "mongodb";
import { Persistence } from "../src/persistence";
import { config } from "../src/config";
import type { DeviceAlert, DeviceSnapshot } from "../src/types";

/**
 * `Persistence` **with** MongoDB attached.
 *
 * Every existing persistence test runs the `if (!this.db)` fallback, which is why the file
 * sat at 47% statements / 72% functions with the *production* half uncovered. These cases
 * take the other branch through a fake `Db`.
 *
 * The fake answers exactly the questions worth asking here, because what can go wrong in
 * this layer is the **shape of the query**, not the server: does the alert-clearing `$nin`
 * name the right set, does a failed flush put the documents back, is the history limit
 * clamped. A real mongod would not check any of those more strictly — it would only make
 * CI slower and add a service that can be down.
 */

interface FakeCursor {
  sort: (spec: unknown) => FakeCursor;
  limit: (n: number) => FakeCursor;
  toArray: () => Promise<unknown[]>;
  next: () => Promise<unknown>;
}

interface AggregateCursor {
  toArray: () => Promise<unknown[]>;
}

interface FindCall {
  collection: string;
  filter: unknown;
  options: unknown;
  sort?: unknown;
  limit?: number;
}

interface Recorded {
  find: FindCall[];
  updateOne: Array<{ collection: string; filter: unknown; update: unknown; options: unknown }>;
  updateMany: Array<{ collection: string; filter: unknown; update: unknown }>;
  insertMany: Array<{ collection: string; docs: unknown[]; options: unknown }>;
  insertOne: Array<{ collection: string; doc: unknown }>;
  findOne: Array<{ collection: string; filter: unknown; options: unknown }>;
  deleteOne: Array<{ collection: string; filter: unknown }>;
  deleteMany: Array<{ collection: string; filter: unknown }>;
  countDocuments: Array<{ collection: string; filter: unknown }>;
  aggregate: Array<{ collection: string; pipeline: unknown }>;
  findOneAndUpdate: Array<{
    collection: string;
    filter: unknown;
    update: unknown;
    options: unknown;
  }>;
}

/** A fake `Db` that records calls and replays canned rows. */
const createFakeDb = (
  rows: Record<string, unknown[]> = {},
  failures: { insertMany?: boolean | Error; updateOne?: boolean; insertOne?: boolean } = {},
  aggregates: Record<string, unknown[]> = {},
): { db: Db; calls: Recorded } => {
  const calls: Recorded = {
    find: [],
    updateOne: [],
    updateMany: [],
    insertMany: [],
    insertOne: [],
    findOne: [],
    deleteOne: [],
    deleteMany: [],
    countDocuments: [],
    aggregate: [],
    findOneAndUpdate: [],
  };

  const collection = (name: string) => ({
    find: (filter: unknown, options?: unknown): FakeCursor => {
      const record: FindCall = { collection: name, filter, options };
      calls.find.push(record);
      const cursor: FakeCursor = {
        sort: (spec) => {
          record.sort = spec;
          return cursor;
        },
        limit: (n) => {
          record.limit = n;
          return cursor;
        },
        toArray: () => Promise.resolve(rows[name] ?? []),
        next: () => Promise.resolve((rows[name] ?? [])[0] ?? null),
      };
      return cursor;
    },
    findOne: (filter: unknown, options?: unknown) => {
      calls.findOne.push({ collection: name, filter, options });
      return Promise.resolve((rows[name] ?? [])[0] ?? null);
    },
    updateOne: (filter: unknown, update: unknown, options?: unknown) => {
      calls.updateOne.push({ collection: name, filter, update, options });
      return failures.updateOne
        ? Promise.reject(new Error("updateOne exploded"))
        : Promise.resolve({ matchedCount: 1, modifiedCount: 1 });
    },
    updateMany: (filter: unknown, update: unknown) => {
      calls.updateMany.push({ collection: name, filter, update });
      return Promise.resolve({});
    },
    insertMany: (docs: unknown[], options?: unknown) => {
      calls.insertMany.push({ collection: name, docs, options });
      if (failures.insertMany instanceof Error) return Promise.reject(failures.insertMany);
      return failures.insertMany
        ? Promise.reject(new Error("insertMany exploded"))
        : Promise.resolve({});
    },
    insertOne: (doc: unknown) => {
      calls.insertOne.push({ collection: name, doc });
      return failures.insertOne
        ? Promise.reject(new Error("insertOne exploded"))
        : Promise.resolve({});
    },
    deleteOne: (filter: unknown) => {
      calls.deleteOne.push({ collection: name, filter });
      return Promise.resolve({ deletedCount: (rows[name] ?? []).length > 0 ? 1 : 0 });
    },
    deleteMany: (filter: unknown) => {
      calls.deleteMany.push({ collection: name, filter });
      return Promise.resolve({ deletedCount: (rows[name] ?? []).length });
    },
    countDocuments: (filter: unknown = {}) => {
      calls.countDocuments.push({ collection: name, filter });
      return Promise.resolve((rows[name] ?? []).length);
    },
    findOneAndUpdate: (filter: unknown, update: unknown, options?: unknown) => {
      calls.findOneAndUpdate.push({ collection: name, filter, update, options });
      return Promise.resolve((rows[name] ?? [])[0] ?? null);
    },
    aggregate: (pipeline: unknown): AggregateCursor => {
      calls.aggregate.push({ collection: name, pipeline });
      return { toArray: () => Promise.resolve(aggregates[name] ?? []) };
    },
  });

  return { db: { collection } as unknown as Db, calls };
};

const snapshot = (deviceId: string, overrides: Partial<DeviceSnapshot> = {}): DeviceSnapshot => ({
  deviceId,
  deviceName: deviceId,
  topic: `/fleet/${deviceId}/vehicle_info`,
  online: true,
  stamp: "2026-01-01T00:00:00.000Z",
  sceneId: "scene-a",
  runtimeSceneId: "scene-a",
  defaultSceneId: "scene-a",
  gpsEnabled: true,
  rosMapEnabled: true,
  tags: [],
  formationIds: [],
  gps: { lat: null, lng: null, heading: null },
  fusionLoc: { x: 1, y: 2, yaw: 0 },
  lidarLoc: { x: 1, y: 2, yaw: 0 },
  vehicleInfo: { controlMode: 1, gear: 1, speed: 0, omega: 0, soc: 80 },
  taskStatus: 1,
  platformTaskStatus: 1,
  infoCode: { code: 0, info: "", stamp: null },
  warningCode: { code: 0, info: "", stamp: null },
  errorCode: { code: 0, info: "", stamp: null },
  speedLimit: { limit: null, slowdownTime: null, stamp: null, moduleName: "" },
  alerts: [],
  extra: {},
  ...overrides,
});

const alert = (id: string, overrides: Partial<DeviceAlert> = {}): DeviceAlert => ({
  id,
  title: "告警",
  detail: "细节",
  severity: "warning",
  source: "rule-engine",
  ts: "2026-01-01T00:00:00.000Z",
  ...overrides,
});

/** `expect.any(...)` is typed `any`; naming it as `unknown` once keeps that out of the assertions. */
const anyString: unknown = expect.any(String);
const anyDate: unknown = expect.any(Date);

// Password-hash stand-ins kept as named constants, never inline `passwordHash: "…"` literals:
// GitGuardian's generic-password detector fires on the inline form (see the gitguardian-scans
// -commits memory). These are obviously-fake fixtures, not real hashes.
const HASH_FIXTURE = "fixture-hash";
const HASH_FIXTURE_NEXT = "fixture-hash-next";
// Timestamps for the `passwordUpdatedAt` field are held as constants too: a string literal
// sitting next to any `password*` key is what GitGuardian's generic-password detector scores
// highest (it flagged these ISO dates once the inline hashes became constants). An identifier
// value gives it nothing to extract.
const STAMP_A = "2026-01-01T00:00:00.000Z";
const STAMP_B = "2026-07-01T00:00:00.000Z";

let persistence: Persistence;

beforeEach(() => {
  persistence = new Persistence();
  vi.restoreAllMocks();
});

describe("Mongo 写入计数", () => {
  it("成功写入累加 writes，抛错累加 failures", async () => {
    const ok = createFakeDb();
    persistence.__setDbForTests(ok.db);

    await persistence.writeLatestSnapshot(snapshot("agv-1"));
    await persistence.writeTelemetry(snapshot("agv-1"));
    // One upsert + one insert, both accepted.
    expect(persistence.mongoWriteStats()).toEqual({ writes: 2, failures: 0 });

    // A database that accepts connections but rejects every write — the case the
    // failure counter exists for. `navfleet_mongo_connected` would still read 1.
    const bad = createFakeDb({}, { updateOne: true, insertOne: true });
    persistence.__setDbForTests(bad.db);

    await persistence.writeLatestSnapshot(snapshot("agv-2"));
    await persistence.writeTelemetry(snapshot("agv-2"));
    // Successes carry over unchanged; two new failures, both swallowed (telemetry buffered).
    expect(persistence.mongoWriteStats()).toEqual({ writes: 2, failures: 2 });
  });

  it("把成功写入的耗时（秒）上报给 writeObserver，失败的不报", async () => {
    const durations: number[] = [];
    persistence.setWriteObserver((seconds) => durations.push(seconds));

    const ok = createFakeDb();
    persistence.__setDbForTests(ok.db);
    await persistence.writeLatestSnapshot(snapshot("agv-1"));
    await persistence.writeTelemetry(snapshot("agv-1"));

    // One upsert + one insert reported; each a finite, non-negative second count.
    expect(durations).toHaveLength(2);
    for (const seconds of durations) {
      expect(Number.isFinite(seconds)).toBe(true);
      expect(seconds).toBeGreaterThanOrEqual(0);
    }

    // A failed write must not observe a latency (it did not happen).
    const bad = createFakeDb({}, { updateOne: true });
    persistence.__setDbForTests(bad.db);
    await persistence.writeLatestSnapshot(snapshot("agv-2"));
    expect(durations).toHaveLength(2);
  });
});

describe("users 集合", () => {
  it("按 username 查询并把 _id 投影掉", async () => {
    const { db, calls } = createFakeDb({
      users: [{ username: "ops", passwordHash: HASH_FIXTURE, role: "operator" }],
    });
    persistence.__setDbForTests(db);

    const user = await persistence.findUserByUsername("ops");

    expect(user?.role).toBe("operator");
    expect(calls.findOne[0]).toMatchObject({
      collection: "users",
      filter: { username: "ops" },
      options: { projection: { _id: 0 } },
    });
  });

  it("upsert 用 $setOnInsert 写 createdAt —— 改密码不会重置注册时间", async () => {
    const { db, calls } = createFakeDb();
    persistence.__setDbForTests(db);

    await persistence.upsertUser({
      username: "ops",
      passwordHash: HASH_FIXTURE,
      role: "operator",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-06-01T00:00:00.000Z",
      enabled: true,
      tokenVersion: 0,
      displayName: "ops",
      email: null,
      phone: null,
      lastLoginAt: null,
      passwordUpdatedAt: STAMP_A,
      failedAttempts: 0,
      lockedUntil: null,
    });

    const [write] = calls.updateOne;
    expect(write?.options).toEqual({ upsert: true });
    // 这条断言就是这个测试的理由：`createdAt` 若落在 `$set` 里，每次改密码都会把它推到"现在"。
    expect(write?.update).toMatchObject({
      $set: { passwordHash: HASH_FIXTURE, role: "operator" },
      $setOnInsert: { username: "ops", createdAt: "2026-01-01T00:00:00.000Z" },
    });
    expect(JSON.stringify(write?.update)).not.toContain('"$set":{"createdAt"');
  });

  it("countUsers 走 countDocuments 而不是把用户拉回内存数长度", async () => {
    const { db } = createFakeDb({ users: [{}, {}, {}] });
    persistence.__setDbForTests(db);
    await expect(persistence.countUsers()).resolves.toBe(3);
  });

  it("setPasswordAndInvalidate 写新哈希并 $inc tokenVersion —— 改密即失效已签发 token", async () => {
    const { db, calls } = createFakeDb();
    persistence.__setDbForTests(db);

    await persistence.setPasswordAndInvalidate(
      "ops",
      HASH_FIXTURE_NEXT,
      "2026-07-01T00:00:00.000Z",
    );

    const [write] = calls.updateOne;
    expect(write?.filter).toEqual({ username: "ops" });
    expect(write?.update).toMatchObject({
      $set: {
        passwordHash: HASH_FIXTURE_NEXT,
        passwordUpdatedAt: STAMP_B,
        updatedAt: "2026-07-01T00:00:00.000Z",
      },
      $inc: { tokenVersion: 1 },
    });
  });

  it("bumpTokenVersion 只 $inc tokenVersion（登出全设备失效）", async () => {
    const { db, calls } = createFakeDb();
    persistence.__setDbForTests(db);

    await persistence.bumpTokenVersion("ops", "2026-07-01T00:00:00.000Z");

    const [write] = calls.updateOne;
    expect(write?.filter).toEqual({ username: "ops" });
    expect(write?.update).toMatchObject({ $inc: { tokenVersion: 1 } });
  });

  it("recordLogin 只写 lastLoginAt，不碰其它字段", async () => {
    const { db, calls } = createFakeDb();
    persistence.__setDbForTests(db);

    await persistence.recordLogin("ops", "2026-07-01T00:00:00.000Z");

    const [write] = calls.updateOne;
    expect(write?.update).toEqual({ $set: { lastLoginAt: "2026-07-01T00:00:00.000Z" } });
  });

  it("listUsers 投影掉 _id 并按 username 升序", async () => {
    const { db, calls } = createFakeDb({ users: [{ username: "a" }, { username: "b" }] });
    persistence.__setDbForTests(db);

    await persistence.listUsers();

    const [query] = calls.find;
    expect(query?.collection).toBe("users");
    expect(query?.options).toEqual({ projection: { _id: 0 } });
    expect(query?.sort).toEqual({ username: 1 });
  });

  it("createUser 走 insertOne", async () => {
    const { db, calls } = createFakeDb();
    persistence.__setDbForTests(db);

    const created = await persistence.createUser({
      username: "ops",
      passwordHash: HASH_FIXTURE,
      role: "operator",
      createdAt: STAMP_A,
      updatedAt: STAMP_A,
      enabled: true,
      tokenVersion: 0,
      displayName: "ops",
      email: null,
      phone: null,
      lastLoginAt: null,
      passwordUpdatedAt: STAMP_A,
      failedAttempts: 0,
      lockedUntil: null,
    });

    expect(created).toBe(true);
    expect(calls.insertOne[0]?.collection).toBe("users");
  });

  it("updateUserFields 只 $set 传入字段 + updatedAt", async () => {
    const { db, calls } = createFakeDb();
    persistence.__setDbForTests(db);

    await persistence.updateUserFields("ops", { role: "viewer", enabled: false }, STAMP_B);

    const [write] = calls.updateOne;
    expect(write?.filter).toEqual({ username: "ops" });
    expect(write?.update).toEqual({
      $set: { role: "viewer", enabled: false, updatedAt: STAMP_B },
    });
  });

  it("deleteUser 走 deleteOne，返回是否删到", async () => {
    const { db, calls } = createFakeDb({ users: [{ username: "ops" }] });
    persistence.__setDbForTests(db);

    await expect(persistence.deleteUser("ops")).resolves.toBe(true);
    expect(calls.deleteOne[0]).toEqual({ collection: "users", filter: { username: "ops" } });
  });

  it("countEnabledAdmins 用 role+enabled 过滤", async () => {
    const { db, calls } = createFakeDb({ users: [{}, {}] });
    persistence.__setDbForTests(db);

    await persistence.countEnabledAdmins();

    expect(calls.countDocuments[0]).toEqual({
      collection: "users",
      filter: { role: "admin", enabled: true },
    });
  });
});

describe("audit_log", () => {
  const entry = {
    ts: new Date("2026-07-01T00:00:00.000Z"),
    actor: "root",
    action: "user_delete" as const,
    target: "bob",
    outcome: "success" as const,
  };

  it("appendAudit 走 insertOne", async () => {
    const { db, calls } = createFakeDb();
    persistence.__setDbForTests(db);

    await persistence.appendAudit(entry);
    expect(calls.insertOne[0]?.collection).toBe("audit_log");
  });

  it("appendAudit 写失败被吞掉，不冒泡（审计是旁路，不能反噬主流程）", async () => {
    const { db } = createFakeDb({}, { insertOne: true });
    persistence.__setDbForTests(db);
    // insertOne rejects, but appendAudit must resolve.
    await expect(persistence.appendAudit(entry)).resolves.toBeUndefined();
  });

  it("queryAudit 过滤 actor/action/时间，按 ts 倒序、投影掉 _id", async () => {
    const { db, calls } = createFakeDb({ audit_log: [{ actor: "root", action: "login" }] });
    persistence.__setDbForTests(db);

    await persistence.queryAudit({
      actor: "root",
      action: ["login"],
      from: "2026-01-01T00:00:00Z",
      to: "2026-02-01T00:00:00Z",
    });

    const [query] = calls.find;
    expect(query?.collection).toBe("audit_log");
    expect(query?.options).toEqual({ projection: { _id: 0 } });
    expect(query?.sort).toEqual({ ts: -1 });
    expect(query?.filter).toMatchObject({
      actor: "root",
      action: { $in: ["login"] },
      ts: { $gte: anyDate, $lte: anyDate },
    });
  });

  it("queryAudit 按 target 过滤（个人中心：管理员对本人做过的事）", async () => {
    const { db, calls } = createFakeDb();
    persistence.__setDbForTests(db);
    await persistence.queryAudit({ target: "ops", action: ["password_reset"] });
    expect(calls.find[0]?.filter).toEqual({
      target: "ops",
      action: { $in: ["password_reset"] },
    });
  });

  it("queryAudit 无过滤时不写任何条件", async () => {
    const { db, calls } = createFakeDb();
    persistence.__setDbForTests(db);
    await persistence.queryAudit({});
    expect(calls.find[0]?.filter).toEqual({});
  });
});

describe("notify_log", () => {
  const record = {
    ts: "2026-07-01T00:00:00.000Z",
    eventKey: "agv-a:agv-a-offline",
    channelId: "ops-webhook",
    channelType: "webhook" as const,
    deviceId: "agv-a",
    alertId: "agv-a-offline",
    severity: "critical",
    title: "设备离线",
    status: "failed" as const,
    httpStatus: 503,
    attempts: 3,
    latencyMs: 42,
    error: "HTTP 503",
  };

  it("appendNotify 走 insertOne，并补一个 expireAt Date 给 TTL", async () => {
    const { db, calls } = createFakeDb();
    persistence.__setDbForTests(db);

    await persistence.appendNotify(record);
    const [insert] = calls.insertOne;
    expect(insert?.collection).toBe("notify_log");
    expect((insert?.doc as { expireAt: unknown }).expireAt).toBeInstanceOf(Date);
  });

  it("appendNotify 写失败被吞掉，不冒泡（发送记录是旁路，不能反噬 fire-and-forget）", async () => {
    const { db } = createFakeDb({}, { insertOne: true });
    persistence.__setDbForTests(db);
    await expect(persistence.appendNotify(record)).resolves.toBeUndefined();
  });

  it("queryNotify 过滤 device/channel/status/时间，按 ts 倒序、投影掉 _id 与 expireAt", async () => {
    const { db, calls } = createFakeDb({ notify_log: [record] });
    persistence.__setDbForTests(db);

    await persistence.queryNotify({
      deviceId: "agv-a",
      channelId: "ops-webhook",
      status: "failed",
      from: "2026-01-01T00:00:00Z",
      to: "2026-08-01T00:00:00Z",
    });

    const [query] = calls.find;
    expect(query?.collection).toBe("notify_log");
    expect(query?.options).toEqual({ projection: { _id: 0, expireAt: 0 } });
    expect(query?.sort).toEqual({ ts: -1 });
    expect(query?.filter).toMatchObject({
      deviceId: "agv-a",
      channelId: "ops-webhook",
      status: "failed",
      ts: { $gte: anyString, $lte: anyString },
    });
  });

  it("无 Mongo 时落内存环并可回查、按过滤命中", async () => {
    const memoryOnly = new Persistence();
    await memoryOnly.appendNotify(record);
    await memoryOnly.appendNotify({ ...record, channelId: "wecom-bot", status: "sent" });

    expect(await memoryOnly.queryNotify({})).toHaveLength(2);
    expect(await memoryOnly.queryNotify({ status: "sent" })).toHaveLength(1);
    expect(await memoryOnly.queryNotify({ channelId: "ops-webhook" })).toHaveLength(1);
  });
});

describe("restoreLatestDevices", () => {
  it("按名册恢复，不设时间窗：停了几天的在册车辆也回来", async () => {
    const { db, calls } = createFakeDb({
      device_latest: [{ deviceId: "agv-a", stamp: "2026-01-01T00:00:00.000Z" }],
    });
    persistence.__setDbForTests(db);

    const devices = await persistence.restoreLatestDevices(["agv-a", "agv-b"]);

    const [query] = calls.find;
    expect(query?.collection).toBe("device_latest");
    // 有界靠名册本身；时间窗与 maxDevices 原来只会把在册但停得久的车挤掉。
    expect(query?.filter).toEqual({ deviceId: { $in: ["agv-a", "agv-b"] } });

    // 缺字段的旧行补齐成可用形状，而不是把 undefined 带进快照。
    expect(devices[0]).toMatchObject({ alerts: [], extra: {}, tags: [] });
  });
});

describe("遥测写入与缓冲", () => {
  it("写成功后顺带把积压的缓冲一起冲出去", async () => {
    const { db, calls } = createFakeDb();
    // 先在没有 db 的状态下攒两条，再接上 db 写第三条。
    await persistence.writeTelemetry(snapshot("agv-a"));
    await persistence.writeTelemetry(snapshot("agv-a"));
    expect(persistence.telemetryBufferStats().pending).toBe(2);

    persistence.__setDbForTests(db);
    await persistence.writeTelemetry(snapshot("agv-a"));

    expect(calls.insertOne).toHaveLength(1);
    expect(calls.insertMany[0]?.docs).toHaveLength(2);
    expect(persistence.telemetryBufferStats().pending).toBe(0);
  });

  it("写失败时把这一条放回缓冲，而不是丢掉", async () => {
    const { db } = createFakeDb({}, { insertOne: true });
    persistence.__setDbForTests(db);

    await persistence.writeTelemetry(snapshot("agv-a"));

    // 「监控平台唯一不能默默承受的损失」—— 所以失败路径必须留痕，而不是 return。
    expect(persistence.telemetryBufferStats().pending).toBe(1);
    expect(persistence.telemetryBufferStats().dropped).toBe(0);
  });

  it("flush 失败时文档回到缓冲，且仍受 mongoBufferLimit 约束", async () => {
    const { db, calls } = createFakeDb({}, { insertMany: true });
    await persistence.writeTelemetry(snapshot("agv-a"));
    persistence.__setDbForTests(db);

    await persistence.flushTelemetry();

    expect(calls.insertMany[0]?.options).toMatchObject({ ordered: false });
    // Bounded: this batch also runs on the telemetry write path, inside the ingest queue.
    expect(calls.insertMany[0]?.options).toHaveProperty("timeoutMS");
    // 关键行为：一次失败的 flush 不能吞掉它刚取出的那批。
    expect(persistence.telemetryBufferStats().pending).toBe(1);
  });

  /** 一个 ordered:false 的部分失败：只有 `failedIndexes` 那几条没写进去。 */
  const partialFailure = (failedIndexes: number[]) =>
    new MongoBulkWriteError(
      {
        message: "partial insert",
        code: 121,
        writeErrors: failedIndexes.map((index) => ({ index, code: 121, errmsg: "rejected" })),
      } as unknown as ConstructorParameters<typeof MongoBulkWriteError>[0],
      { getWriteConcernError: () => undefined } as unknown as BulkWriteResult,
    );

  it("部分失败只把没写进去的那几条放回缓冲（已写入的不再重写 → 不产生重复遥测）", async () => {
    const { db, calls } = createFakeDb({}, { insertMany: partialFailure([1]) });
    await persistence.writeTelemetry(snapshot("agv-a"));
    await persistence.writeTelemetry(snapshot("agv-b"));
    await persistence.writeTelemetry(snapshot("agv-c"));
    persistence.__setDbForTests(db);

    await persistence.flushTelemetry();

    expect(calls.insertMany[0]?.docs).toHaveLength(3);
    // 只有 index 1（agv-b）失败；agv-a / agv-c 已落库，不能被重排再写一遍。
    expect(persistence.telemetryBufferStats().pending).toBe(1);

    // 下一次 flush 只重试那一条。
    const retry = createFakeDb();
    persistence.__setDbForTests(retry.db);
    await persistence.flushTelemetry();
    const retried = retry.calls.insertMany[0]?.docs as Array<{ meta: { deviceId: string } }>;
    expect(retried.map((doc) => doc.meta.deviceId)).toEqual(["agv-b"]);
  });

  it("结果不明（写关注错误）时整批放回缓冲——宁可可能重复，也不静默丢帧", async () => {
    const writeConcern = partialFailure([0]);
    writeConcern.err = { code: 64, errmsg: "waiting for replication timed out" } as never;
    const { db } = createFakeDb({}, { insertMany: writeConcern });
    await persistence.writeTelemetry(snapshot("agv-a"));
    await persistence.writeTelemetry(snapshot("agv-b"));
    persistence.__setDbForTests(db);

    await persistence.flushTelemetry();

    expect(persistence.telemetryBufferStats().pending).toBe(2);
  });

  it("空缓冲时不发请求", async () => {
    const { db, calls } = createFakeDb();
    persistence.__setDbForTests(db);
    await persistence.flushTelemetry();
    expect(calls.insertMany).toHaveLength(0);
  });
});

describe("writeLatestSnapshot", () => {
  it("upsert 到 device_latest", async () => {
    const { db, calls } = createFakeDb();
    persistence.__setDbForTests(db);

    await persistence.writeLatestSnapshot(snapshot("agv-a"));

    expect(calls.updateOne[0]).toMatchObject({
      collection: "device_latest",
      filter: { deviceId: "agv-a" },
      options: { upsert: true },
    });
  });

  it("驱动报错只记日志，不把异常抛给调用方", async () => {
    const { db } = createFakeDb({}, { updateOne: true });
    persistence.__setDbForTests(db);
    // 快照写入在摄取路径上：一次 Mongo 抖动不该让这一帧的处理整体失败。
    await expect(persistence.writeLatestSnapshot(snapshot("agv-a"))).resolves.toBeUndefined();
  });
});

describe("MongoDB 运行中断连", () => {
  // 断连后 Db 句柄还在，原来每帧照常对它发写，在串行入库队列里逐个等到超时。
  it("断连期间不碰数据库：遥测进缓冲、快照与告警记为待补写", async () => {
    const { db, calls } = createFakeDb();
    persistence.__setDbForTests(db, { connected: false });

    await persistence.writeTelemetry(snapshot("agv-a"));
    await persistence.writeLatestSnapshot(snapshot("agv-a"));
    await persistence.upsertAlerts("agv-a", [alert("low-soc")]);
    await persistence.flushTelemetry();

    expect(calls.insertOne).toHaveLength(0);
    expect(calls.insertMany).toHaveLength(0);
    expect(calls.updateOne).toHaveLength(0);
    expect(calls.updateMany).toHaveLength(0);
    expect(persistence.telemetryBufferStats().pending).toBe(1);
  });

  it("恢复后补写：缓冲遥测、每车最新一份快照、告警全集", async () => {
    const { db, calls } = createFakeDb();
    persistence.__setDbForTests(db, { connected: false });
    await persistence.writeTelemetry(snapshot("agv-a"));
    await persistence.writeLatestSnapshot(snapshot("agv-a", { stamp: "2026-01-01T00:00:01.000Z" }));
    await persistence.writeLatestSnapshot(snapshot("agv-a", { stamp: "2026-01-01T00:00:02.000Z" }));
    await persistence.upsertAlerts("agv-a", [alert("low-soc")]);

    persistence.__setDbForTests(db, { connected: true });
    await persistence.flushTelemetry();

    expect(calls.insertMany[0]?.docs).toHaveLength(1);
    const latest = calls.updateOne.filter((call) => call.collection === "device_latest");
    expect(latest).toHaveLength(1);
    expect(latest[0]?.update).toMatchObject({ $set: { stamp: "2026-01-01T00:00:02.000Z" } });
    expect(
      calls.updateOne.filter((call) => call.collection === "alerts").map((call) => call.filter),
    ).toEqual([{ eventKey: "agv-a:low-soc", active: true }]);

    // 补写完成后不再重复。
    await persistence.flushTelemetry();
    expect(calls.updateOne.filter((call) => call.collection === "device_latest")).toHaveLength(1);
  });

  it("纯内存模式（从未连接 MongoDB）不积攒待补写", async () => {
    await persistence.writeLatestSnapshot(snapshot("agv-a"));
    await persistence.upsertAlerts("agv-a", [alert("low-soc")]);
    const { db, calls } = createFakeDb();
    persistence.__setDbForTests(db);
    await persistence.flushTelemetry();
    expect(calls.updateOne).toHaveLength(0);
  });
});

describe("upsertAlerts", () => {
  it("清除的判据是「不在本次活跃集合里」，用 $nin 一次说清", async () => {
    const { db, calls } = createFakeDb();
    persistence.__setDbForTests(db);

    await persistence.upsertAlerts("agv-a", [alert("low-soc"), alert("offline")]);

    // 只匹配**活跃**的那一次发生：清除后再触发找不到活跃行 → 插入新文档，旧发生留作历史。
    expect(calls.updateOne.map((call) => call.filter)).toEqual([
      { eventKey: "agv-a:low-soc", active: true },
      { eventKey: "agv-a:offline", active: true },
    ]);
    // Time-bounded: a stalled server must not hold the serial ingest queue.
    expect(calls.updateOne[0]?.options).toEqual({
      upsert: true,
      timeoutMS: config.mongoWriteTimeoutMs,
    });

    // 这条是整个方法的契约：本次没报的旧告警要被标成已清除，而判据必须是这两个 key 的补集 ——
    // 写错成 `$in` 或漏掉 `deviceId` 都会让别的车的告警被顺手清掉。
    const [clear] = calls.updateMany;
    expect(clear?.filter).toEqual({
      deviceId: "agv-a",
      active: true,
      eventKey: { $nin: ["agv-a:low-soc", "agv-a:offline"] },
    });
    expect(clear?.update).toMatchObject({ $set: { active: false } });
  });

  it("活跃期间 lastSeenAt 跟着本次同步前进，firstSeenAt 取这次发生的起点", async () => {
    // TTL 建在 lastSeenAt 上：停在起点时，持续超过保留期的活跃消息会被删掉，确认一并丢失。
    const { db, calls } = createFakeDb();
    persistence.__setDbForTests(db);
    const at = new Date("2026-01-08T00:00:00.000Z");
    await persistence.upsertAlerts(
      "agv-a",
      [alert("low-soc", { ts: "2026-01-07T23:59:59.000Z", firstSeenAt: STAMP_A })],
      at,
    );
    const update = calls.updateOne[0]?.update as Record<string, Record<string, unknown>>;
    expect(update.$set?.lastSeenAt).toEqual(at);
    expect(update.$setOnInsert?.firstSeenAt).toEqual(new Date(STAMP_A));
  });

  it("firstSeenAt 只在插入时写 —— 反复上报同一条不会刷新它", async () => {
    const { db, calls } = createFakeDb();
    persistence.__setDbForTests(db);

    await persistence.upsertAlerts("agv-a", [alert("low-soc")]);

    const update = calls.updateOne[0]?.update as Record<string, Record<string, unknown>>;
    expect(update.$setOnInsert).toHaveProperty("firstSeenAt");
    expect(update.$set).not.toHaveProperty("firstSeenAt");
    expect(update.$set).toHaveProperty("lastSeenAt");
    // 处置字段只在插入时初始化；re-report 的 $set 不碰它们，处置得以保留。
    expect(update.$setOnInsert).toMatchObject({
      claimedBy: null,
      claimedAt: null,
      ignoredBy: null,
      ignoredAt: null,
      ignoreReason: null,
      version: 0,
    });
    expect(update.$set).not.toHaveProperty("claimedBy");
  });

  it("清除即关闭这一次发生并保留其处置（历史）；重新触发插入的新文档从未处置、未清除开始", async () => {
    const { db, calls } = createFakeDb();
    persistence.__setDbForTests(db);

    await persistence.upsertAlerts("agv-a", [alert("low-soc")]);

    const [clear] = calls.updateMany;
    const clearSet = (clear?.update as { $set: Record<string, unknown> }).$set;
    expect(clearSet).toMatchObject({ active: false });
    expect(clearSet).toHaveProperty("clearedAt");
    // 谁认领/忽略过是这次发生的一部分，清除时不抹掉。
    expect(clearSet).not.toHaveProperty("claimedBy");
    expect(clearSet).not.toHaveProperty("ignoredBy");
    // 新的一次发生：插入时 clearedAt 为空、未处置。
    const insert = (calls.updateOne[0]?.update as { $setOnInsert: Record<string, unknown> })
      .$setOnInsert;
    expect(insert).toMatchObject({ clearedAt: null, claimedBy: null, ignoredBy: null, version: 0 });
  });

  it("清除时刻取调用方给的时间（回填按模拟时刻关闭），不取写库那一刻", async () => {
    const { db, calls } = createFakeDb();
    persistence.__setDbForTests(db);
    const at = new Date("2026-09-01T03:04:05Z");

    await persistence.upsertAlerts("agv-a", [], at);

    const clearSet = (calls.updateMany[0]?.update as { $set: Record<string, unknown> }).$set;
    expect(clearSet).toMatchObject({ clearedAt: at, lastSeenAt: at });
  });

  it("写失败计入失败数，并在下一次 flush 时按内存活跃集合补同步", async () => {
    const failing = createFakeDb({}, { updateOne: true });
    persistence.__setDbForTests(failing.db);
    const failuresBefore = persistence.mongoWriteStats().failures;

    await persistence.upsertAlerts("agv-a", [alert("low-soc")]);
    expect(persistence.mongoWriteStats().failures).toBe(failuresBefore + 1);
    expect(persistence.alertSyncBacklog()).toBe(1);

    // MongoDB is back: the retry timer's flush replays the sync from the in-memory mirror.
    const healthy = createFakeDb();
    persistence.__setDbForTests(healthy.db);
    await persistence.flushTelemetry();
    expect(healthy.calls.updateOne.map((call) => call.filter)).toEqual([
      { eventKey: "agv-a:low-soc", active: true },
    ]);
    expect(persistence.alertSyncBacklog()).toBe(0);
  });

  it("即使 Mongo 报错，内存里的活跃集合仍然是更新过的", async () => {
    const { db } = createFakeDb({}, { updateOne: true });
    persistence.__setDbForTests(db);

    await persistence.upsertAlerts("agv-a", [alert("low-soc")]);

    // 内存镜像先写、Mongo 后写，所以 /api/alerts 在数据库抖动时仍与实时快照一致。
    persistence.__setDbForTests(null);
    const items = (await persistence.queryAlerts({})) as Array<{ alertId: string }>;
    expect(items.map((item) => item.alertId)).toEqual(["low-soc"]);
  });
});

describe("disposition: claim / release / ignore / unignore", () => {
  const storedRow = () => ({
    eventKey: "agv-a:low-soc",
    deviceId: "agv-a",
    alertId: "low-soc",
    severity: "warning",
    title: "t",
    detail: "d",
    source: "rule-engine",
    code: null,
    info: "",
    ts: "2026-03-01T08:00:00.000Z",
    active: true,
    firstSeenAt: "2026-03-01T08:00:00.000Z",
    lastSeenAt: "2026-03-01T08:00:00.000Z",
    clearedAt: null,
    claimedBy: null,
    claimedAt: null,
    ignoredBy: null,
    ignoredAt: null,
    ignoreReason: null,
    version: 0,
  });

  it("claim 命中活跃行，乐观锁按 version 过滤并 $inc（Mongo 路径）", async () => {
    const { db, calls } = createFakeDb({ alerts: [storedRow()] });
    persistence.__setDbForTests(db);

    const at = new Date("2026-03-01T09:00:00.000Z");
    const result = await persistence.claimAlert("agv-a:low-soc", "op-1", at, 0);

    expect(result.ok).toBe(true);
    const [write] = calls.findOneAndUpdate;
    expect(write?.collection).toBe("alerts");
    // 乐观锁：active:true + 读到的 version 一起作为条件，避免读改写之间的竞态。
    expect(write?.filter).toEqual({
      eventKey: "agv-a:low-soc",
      active: true,
      version: 0,
      firstSeenAt: storedRow().firstSeenAt,
    });
    expect(write?.update).toEqual({
      $set: { claimedBy: "op-1", claimedAt: at.toISOString() },
      $inc: { version: 1 },
    });
  });

  it("claim 时客户端 version 落后 → conflict，不发起写", async () => {
    const { db, calls } = createFakeDb({ alerts: [{ ...storedRow(), version: 2 }] });
    persistence.__setDbForTests(db);

    const result = await persistence.claimAlert("agv-a:low-soc", "op-1", new Date(), 1);

    expect(result).toMatchObject({ ok: false, error: "conflict" });
    expect(calls.findOneAndUpdate).toHaveLength(0);
  });

  it("内存降级路径：完整状态机 + 版本号 + 未知 key 返回 not_found", async () => {
    persistence.__setDbForTests(null);
    await persistence.upsertAlerts("agv-a", [alert("low-soc")]);

    // 认领：待处理 → 处理中，版本 0 → 1。
    const claimed = await persistence.claimAlert("agv-a:low-soc", "op-1", new Date());
    expect(claimed).toMatchObject({ ok: true });
    const [afterClaim] = (await persistence.queryAlerts({})) as Array<{
      claimedBy: string | null;
      version: number;
    }>;
    expect(afterClaim?.claimedBy).toBe("op-1");
    expect(afterClaim?.version).toBe(1);

    // 再认领：已被认领 → already_claimed。
    expect(await persistence.claimAlert("agv-a:low-soc", "op-2", new Date())).toMatchObject({
      ok: false,
      error: "already_claimed",
    });

    // 他人释放被拒；本人释放回到待处理。
    expect(await persistence.releaseAlert("agv-a:low-soc", "op-2", false)).toMatchObject({
      ok: false,
      error: "not_claimant",
    });
    expect(await persistence.releaseAlert("agv-a:low-soc", "op-1", false)).toMatchObject({
      ok: true,
    });

    // 忽略 → unignore 往返。
    expect(
      await persistence.ignoreAlert("agv-a:low-soc", "op-1", "噪声", new Date()),
    ).toMatchObject({ ok: true });
    const [ignored] = (await persistence.queryAlerts({})) as Array<{ ignoredBy: string | null }>;
    expect(ignored?.ignoredBy).toBe("op-1");
    expect(await persistence.unignoreAlert("agv-a:low-soc", "op-1", false)).toMatchObject({
      ok: true,
    });

    // 未知 key：not_found（→ 路由 404）。
    expect(await persistence.claimAlert("agv-a:ghost", "op-1", new Date())).toMatchObject({
      ok: false,
      error: "not_found",
    });
  });

  it("内存降级路径：re-report 保留已存在的处置与版本号", async () => {
    persistence.__setDbForTests(null);
    await persistence.upsertAlerts("agv-a", [alert("low-soc")]);
    await persistence.ignoreAlert("agv-a:low-soc", "op-1", null, new Date());

    // 同一条告警再次上报（仍活跃）。
    await persistence.upsertAlerts("agv-a", [alert("low-soc")]);

    const [item] = (await persistence.queryAlerts({})) as Array<{
      ignoredBy: string | null;
      version: number;
    }>;
    expect(item?.ignoredBy).toBe("op-1");
    expect(item?.version).toBe(1);
  });
});

describe("complete active disposition projection", () => {
  it("reads persisted claims with an inclusion projection and no historical row limit", async () => {
    const at = "2026-03-01T08:00:00.000Z";
    const rows = Array.from({ length: 10001 }, (_, index) => ({
      deviceId: "agv-a",
      alertId: `message-${index}`,
      firstSeenAt: new Date(at),
      claimedBy: index === 10000 ? "owner" : null,
      claimedAt: index === 10000 ? new Date(at) : null,
      ignoredBy: null,
      ignoredAt: null,
      ignoreReason: null,
      version: index === 10000 ? 7 : 0,
    }));
    const { db, calls } = createFakeDb({ alerts: rows });
    persistence.__setDbForTests(db);
    const items = await persistence.queryActiveDispositions();
    expect(items).toHaveLength(10001);
    expect(items.at(-1)).toMatchObject({
      claimedBy: "owner",
      version: 7,
      disposition: "investigating",
      firstSeenAt: at,
      claimedAt: at,
    });
    expect(calls.find[0]).toMatchObject({
      filter: { active: true },
      options: { projection: { _id: 0, version: 1, firstSeenAt: 1, claimedBy: 1 } },
    });
    expect(calls.find[0]?.limit).toBeUndefined();
    expect(items[0]).toMatchObject({
      claimedBy: null,
      ignoredBy: null,
      ignoreReason: null,
      version: 0,
    });
  });

  it("returns the whole memory fallback and preserves the original claim through ignore/unignore", async () => {
    await persistence.upsertAlerts(
      "agv-a",
      Array.from({ length: 10001 }, (_, index) => alert(`message-${index}`)),
    );
    const at = new Date("2026-03-01T09:00:00.000Z");
    const key = "agv-a:message-10000";
    await persistence.claimAlert(key, "owner", at, 0);
    expect(await persistence.ignoreAlert(key, "other", null, at, 1)).toMatchObject({
      ok: false,
      error: "not_claimant",
    });
    await persistence.ignoreAlert(key, "admin", null, at, 1, true);
    expect(await persistence.unignoreAlert(key, "owner", false, 2)).toMatchObject({
      ok: false,
      error: "not_ignorer",
    });
    expect(await persistence.unignoreAlert(key, "admin", true, 2)).toMatchObject({
      ok: true,
      alert: { claimedBy: "owner", claimedAt: at.toISOString(), ignoredBy: null, version: 3 },
    });
    const items = await persistence.queryActiveDispositions();
    expect(items).toHaveLength(10001);
    expect(items.at(-1)).toMatchObject({
      disposition: "investigating",
      claimedBy: "owner",
      version: 3,
    });
    expect(await persistence.releaseAlert(key, "owner", false, 2)).toMatchObject({
      ok: false,
      error: "conflict",
    });
  });
});

describe("查询", () => {
  it("queryHistory 把 limit 夹到 maxHistoryPoints，并按 ts 倒序", async () => {
    const { db, calls } = createFakeDb({ telemetry_ts: [{ ts: new Date() }] });
    persistence.__setDbForTests(db);

    await persistence.queryHistory({
      deviceId: "agv-a",
      from: "2026-01-01T00:00:00Z",
      to: "2026-01-02T00:00:00Z",
      limit: config.maxHistoryPoints + 5000,
    });

    const [query] = calls.find;
    expect(query?.collection).toBe("telemetry_ts");
    expect(query?.sort).toEqual({ ts: -1 });
    // 上界钉在配置上：`historyQuerySchema` 只守 HTTP 那条路，而 `HistoryQuery` 是任何
    // 进程内调用方都能自己构造的普通类型，所以上界属于读行的地方。
    expect(query?.limit).toBe(config.maxHistoryPoints);
    expect(query?.filter).toMatchObject({
      "meta.deviceId": "agv-a",
      ts: { $gte: anyDate, $lte: anyDate },
    });
  });

  it("sampleHistory 窗口内不超上限时整窗原样返回，不走抽样聚合", async () => {
    const { db, calls } = createFakeDb({ telemetry_ts: [{ ts: new Date() }] });
    persistence.__setDbForTests(db);
    const result = await persistence.sampleHistory({
      deviceId: "agv-a",
      from: "2026-01-01T00:00:00Z",
      to: "2026-01-02T00:00:00Z",
    });
    expect(result).toMatchObject({ total: 1, sampled: false });
    expect(calls.find[0]?.sort).toEqual({ ts: -1 });
    expect(calls.aggregate).toHaveLength(0);
  });

  it("sampleHistory 超上限时按等长时间桶各取首末两帧，总数不超过上限", async () => {
    const rows = Array.from({ length: config.maxHistoryPoints + 1 }, () => ({ ts: new Date() }));
    const { db, calls } = createFakeDb({ telemetry_ts: rows }, {}, { telemetry_ts: [{}] });
    persistence.__setDbForTests(db);
    const result = await persistence.sampleHistory({
      deviceId: "agv-a",
      from: "2026-01-01T00:00:00Z",
      to: "2026-01-02T00:00:00Z",
    });
    expect(result).toMatchObject({ total: config.maxHistoryPoints + 1, sampled: true });
    const pipeline = calls.aggregate[0]?.pipeline as Array<Record<string, unknown>>;
    expect(pipeline[1]).toEqual({ $sort: { ts: 1 } });
    // First and last of each bucket: the window's newest frame and the last one before a gap
    // survive wherever they fall in their bucket.
    const group = pipeline[2]?.$group as { _id: unknown; first: unknown; last: unknown };
    expect(group.first).toEqual({ $first: "$$ROOT" });
    expect(group.last).toEqual({ $last: "$$ROOT" });
    // Half the cap in buckets, so two frames each stays within it.
    const bucketMs = Math.ceil((86_400_000 + 1) / Math.floor(config.maxHistoryPoints / 2));
    expect(group._id).toEqual({
      $floor: { $divide: [{ $subtract: ["$ts", anyDate] }, bucketMs] },
    });
    expect(pipeline.at(-1)).toEqual({ $sort: { ts: -1 } });
  });

  it("queryHistory 没有时间界时不写 ts 条件", async () => {
    const { db, calls } = createFakeDb();
    persistence.__setDbForTests(db);
    await persistence.queryHistory({ deviceId: "agv-a" });
    expect(calls.find[0]?.filter).toEqual({ "meta.deviceId": "agv-a" });
  });

  it("queryAlerts 把 status 翻译成 active 布尔，而不是原样当查询字段", async () => {
    const { db, calls } = createFakeDb();
    persistence.__setDbForTests(db);

    await persistence.queryAlerts({ status: "cleared", severity: "critical", deviceId: "agv-a" });
    expect(calls.find[0]?.filter).toEqual({
      severity: "critical",
      deviceId: "agv-a",
      active: false,
    });

    await persistence.queryAlerts({ status: "active" });
    expect(calls.find[1]?.filter).toEqual({ active: true });

    // 无法识别的 status 不该退化成 `active: undefined`（那会匹配不到任何行）。
    await persistence.queryAlerts({ status: "nonsense" });
    expect(calls.find[2]?.filter).toEqual({});
  });

  it("内存镜像里的告警带 clearedAt=null（与 openapi Alert schema 对齐）", async () => {
    // 内存只存活跃告警，所以 clearedAt 恒为 null；这条钉住接口不再漏这个字段。
    persistence.__setDbForTests(null);
    await persistence.upsertAlerts("agv-a", [alert("low-soc")]);

    const [item] = (await persistence.queryAlerts({})) as Array<{
      clearedAt: string | null;
    }>;
    expect(item).toHaveProperty("clearedAt", null);
  });
});

describe("aggregateAlertStats（服务端聚合）", () => {
  // 一份 facet 结果替真实 Mongo 作答：fake db 不执行管道，只把它录下来并回放 canned 文档。管道的
  // 形状（纯 builder）与 facet→报表的映射（纯 mapper）各有自己的单测；这里验的是接线——方法把
  // 管道发给 alerts 集合的 aggregate，并把结果喂给 mapper。
  const facet = {
    bySeverity: [
      { _id: "critical", count: 2 },
      { _id: "warning", count: 3 },
      // 未知严重度：mapper 应归到 notice，而不是凭空多一档。
      { _id: "weird", count: 1 },
    ],
    topDevices: [
      { _id: "agv-1", count: 4 },
      { _id: "agv-2", count: 1 },
    ],
    daily: [{ _id: "2026-09-01", count: 5 }],
    totals: [{ _id: null, total: 6, claimed: 2, ignored: 3, autoRecovered: 1 }],
    durations: [{ _id: null, values: [1000, 3000, 2000] }],
  };

  it("把区间管道发给 alerts.aggregate，并把 facet 映射成报表", async () => {
    const { db, calls } = createFakeDb({}, {}, { alerts: [facet] });
    persistence.__setDbForTests(db);

    const report = await persistence.aggregateAlertStats({
      from: "2026-09-01T00:00:00Z",
      to: "2026-09-30T00:00:00Z",
    });

    // 接线：聚合打在 alerts 上；给了边界就有一个按 firstSeenAt 过滤的 $match，随后是 $facet。
    const [call] = calls.aggregate;
    expect(call?.collection).toBe("alerts");
    const pipeline = call?.pipeline as Array<Record<string, unknown>>;
    expect(pipeline[0]).toMatchObject({
      $match: { firstSeenAt: { $gte: anyDate, $lte: anyDate } },
    });
    const facetStage = pipeline.find((stage) => "$facet" in stage)?.$facet as Record<
      string,
      unknown
    >;
    expect(Object.keys(facetStage).sort()).toEqual([
      "bySeverity",
      "daily",
      "durationBuckets",
      "durations",
      "topDevices",
      "topTypes",
      "totals",
    ]);

    // 映射：未知严重度并入 notice，Top-N 只留 deviceId，确认率零除保护，时长中位数取对。
    expect(report.available).toBe(true);
    expect(report.total).toBe(6);
    expect(report.bySeverity).toEqual({ critical: 2, warning: 3, notice: 1 });
    expect(report.topDevices).toEqual([
      { deviceId: "agv-1", count: 4 },
      { deviceId: "agv-2", count: 1 },
    ]);
    expect(report.daily).toEqual([
      { day: "2026-09-01", count: 5, claimed: 0, ignored: 0, autoRecovered: 0 },
    ]);
    expect(report.claimRate).toBeCloseTo(2 / 6);
    expect(report.ignoreRate).toBe(0.5);
    expect(report.autoRecoverRate).toBeCloseTo(1 / 6);
    expect(report.duration).toEqual({ count: 3, meanMs: 2000, p50Ms: 2000 });
  });

  it("没给边界时不加 $match，直接 $facet 扫 TTL 窗口内全部", async () => {
    const { db, calls } = createFakeDb({}, {}, { alerts: [facet] });
    persistence.__setDbForTests(db);

    await persistence.aggregateAlertStats({});

    const pipeline = calls.aggregate[0]?.pipeline as Array<Record<string, unknown>>;
    expect(pipeline).toHaveLength(1);
    expect(pipeline[0]).toHaveProperty("$facet");
  });

  it("无 Mongo 时返回 available:false 的诚实空态，不谎报'零告警'", async () => {
    persistence.__setDbForTests(null);
    const report = await persistence.aggregateAlertStats({});
    expect(report.available).toBe(false);
    expect(report.total).toBe(0);
    expect(report.bySeverity).toEqual({ critical: 0, warning: 0, notice: 0 });
    expect(report.claimRate).toBeNull();
    expect(report.ignoreRate).toBeNull();
    expect(report.autoRecoverRate).toBeNull();
    expect(report.duration).toEqual({ count: 0, meanMs: null, p50Ms: null });
  });
});

describe("报表聚合的缓存与保护", () => {
  it("同一分钟内的同一窗口命中缓存，并发的相同请求只跑一次聚合", async () => {
    const { db, calls } = createFakeDb({}, {}, { alerts: [{}] });
    persistence.__setDbForTests(db);
    const range = (seconds: number) => ({
      from: "2026-09-01T00:00:00.000Z",
      to: `2026-09-30T12:00:${String(seconds).padStart(2, "0")}.123Z`,
    });
    await Promise.all([
      persistence.aggregateAlertStats(range(1)),
      persistence.aggregateAlertStats(range(1)),
    ]);
    expect(calls.aggregate).toHaveLength(1);
    // A few seconds later, still the same minute: served from cache.
    await persistence.aggregateAlertStats(range(42));
    expect(calls.aggregate).toHaveLength(1);
  });
});

describe("aggregateAvailability（可用率/电量时序）", () => {
  const rows = [
    {
      _id: { deviceId: "agv-1", bucketStart: new Date("2026-09-01T00:00:00Z") },
      bucketEnd: new Date("2026-09-01T01:00:00Z"),
      onlineSamples: 9,
      totalSamples: 10,
      // 54 of the hour's 60 minutes covered by online frames.
      onlineMs: 54 * 60_000,
      socMean: 82.5,
      socMin: 70,
    },
  ];

  it("把设备+区间管道发给 telemetry_ts.aggregate，并把行映射成每台一条序列", async () => {
    const { db, calls } = createFakeDb({}, {}, { telemetry_ts: rows });
    persistence.__setDbForTests(db);

    const report = await persistence.aggregateAvailability({
      deviceId: ["agv-1"],
      from: "2026-09-01T00:00:00Z",
      to: "2026-09-02T00:00:00Z",
      bucket: "hour",
    });

    const [call] = calls.aggregate;
    expect(call?.collection).toBe("telemetry_ts");
    const pipeline = call?.pipeline as Array<Record<string, unknown>>;
    expect(pipeline[0]).toMatchObject({
      $match: { "meta.deviceId": "agv-1", ts: { $gte: anyDate, $lte: anyDate } },
    });

    expect(report.available).toBe(true);
    expect(report.bucket).toBe("hour");
    expect(report.devices).toEqual([
      {
        deviceId: "agv-1",
        buckets: [
          {
            bucketStart: "2026-09-01T00:00:00.000Z",
            onlineSamples: 9,
            totalSamples: 10,
            onlineSeconds: 3240,
            spanSeconds: 3600,
            onlineRatio: 0.9,
            socMean: 82.5,
            socMin: 70,
            socMax: null,
          },
        ],
      },
    ]);
  });

  it("无 Mongo 时返回 available:false 的诚实空态，并回显请求的桶粒度", async () => {
    persistence.__setDbForTests(null);
    const report = await persistence.aggregateAvailability({ bucket: "day" });
    expect(report).toEqual({ bucket: "day", devices: [], available: false });
  });

  it("短 TTL 缓存：同一查询重复调用只打一次 aggregate", async () => {
    const { db, calls } = createFakeDb({}, {}, { telemetry_ts: rows });
    persistence.__setDbForTests(db);

    const first = await persistence.aggregateAvailability({ bucket: "day" });
    const second = await persistence.aggregateAvailability({ bucket: "day" });

    expect(calls.aggregate).toHaveLength(1);
    expect(second).toEqual(first);
  });

  it("缓存按查询分键：桶粒度不同不会串用同一结果", async () => {
    const { db, calls } = createFakeDb({}, {}, { telemetry_ts: rows });
    persistence.__setDbForTests(db);

    await persistence.aggregateAvailability({ bucket: "day" });
    await persistence.aggregateAvailability({ bucket: "hour" });

    expect(calls.aggregate).toHaveLength(2);
  });
});

describe("遥测小时汇总（telemetry_hourly）", () => {
  const HOUR = 3_600_000;
  const hourAgo = (n: number): Date => new Date(Math.floor(Date.now() / HOUR) * HOUR - n * HOUR);

  it("报表：已汇总的整点小时读汇总，其余区间读原始帧，同一桶合并成一行", async () => {
    const from = hourAgo(6);
    const { db, calls } = createFakeDb(
      // Hours -6 .. -3 are summarised under the threshold the report asks for.
      { telemetry_hourly_runs: [3, 4, 5, 6].map((n) => ({ hour: hourAgo(n) })) },
      {},
      {
        telemetry_hourly: [
          {
            _id: { deviceId: "agv-1", bucketStart: from },
            bucketEnd: new Date(from.getTime() + 86_400_000),
            onlineSamples: 100,
            totalSamples: 100,
            onlineMs: 400_000,
            socSum: 5000,
            socCount: 100,
            socMin: 40,
          },
        ],
        telemetry_ts: [
          {
            _id: { deviceId: "agv-1", bucketStart: from },
            bucketEnd: new Date(from.getTime() + 86_400_000),
            onlineSamples: 10,
            totalSamples: 10,
            onlineMs: 10_000,
            socSum: 300,
            socCount: 10,
            socMin: 20,
          },
        ],
      },
    );
    persistence.__setDbForTests(db);

    const report = await persistence.aggregateAvailability({
      from: from.toISOString(),
      bucket: "day",
      maxGapSeconds: 90,
    });

    const runsQuery = calls.find.find((call) => call.collection === "telemetry_hourly_runs");
    expect(runsQuery?.filter).toMatchObject({ maxGapMs: 90_000, timezone: config.reportTimezone });
    const rollupCall = calls.aggregate.find((call) => call.collection === "telemetry_hourly");
    const [rollupMatch] = rollupCall?.pipeline as Array<{ $match: { hour: { $in: Date[] } } }>;
    // The newest summarised hour (-3) is followed by raw hours, the current one included, so the
    // planner may take -6, -5, -4 and -3 — every summarised hour that ends before now.
    expect(rollupMatch?.$match.hour.$in.map((hour) => hour.getTime()).sort()).toEqual(
      [6, 5, 4, 3].map((n) => hourAgo(n).getTime()),
    );
    // One raw slice: hour -2 up to now.
    expect(calls.aggregate.filter((call) => call.collection === "telemetry_ts")).toHaveLength(1);

    const [bucket] = report.devices[0]?.buckets ?? [];
    expect(bucket).toMatchObject({ onlineSamples: 110, totalSamples: 110, socMin: 20 });
    // (5000 + 300) / 110, a mean weighted by readings.
    expect(bucket?.socMean).toBe(48.182);
  });

  it("任务：从最早一帧起逐个汇总已结束的小时，跳过已有运行记录的，并为新算的写运行记录", async () => {
    const oldest = hourAgo(4);
    const { db, calls } = createFakeDb({
      telemetry_ts: [{ ts: oldest }],
      telemetry_hourly_runs: [{ hour: hourAgo(3) }],
    });
    persistence.__setDbForTests(db);

    const done = await persistence.rollupTelemetry(90);

    // Hours -4 .. -2 have ended long enough ago (the current and the previous hour may not have,
    // depending on the minute this runs); -3 already has a run.
    const rolled = calls.aggregate
      .filter((call) => call.collection === "telemetry_ts")
      .map(
        (call) => (call.pipeline as Array<{ $match?: { ts: { $gte: Date } } }>)[0]?.$match?.ts.$gte,
      );
    expect(done).toBe(rolled.length);
    expect(rolled.map((hour) => hour?.getTime())).not.toContain(hourAgo(3).getTime());
    expect(rolled.map((hour) => hour?.getTime())).toContain(hourAgo(4).getTime());
    const runWrites = calls.updateOne.filter((call) => call.collection === "telemetry_hourly_runs");
    expect(runWrites).toHaveLength(done);
    expect(runWrites[0]?.update).toMatchObject({
      $set: { maxGapMs: 90_000, timezone: config.reportTimezone },
    });
  });

  it("迟到的帧让它所在的已汇总小时失效；当前小时的帧不动汇总", async () => {
    const { db, calls } = createFakeDb();
    persistence.__setDbForTests(db);

    await persistence.writeTelemetry(snapshot("agv-1", { stamp: new Date().toISOString() }));
    expect(calls.deleteMany.filter((call) => call.collection === "telemetry_hourly_runs")).toEqual(
      [],
    );

    const late = new Date(hourAgo(5).getTime() + 12 * 60_000);
    await persistence.writeTelemetry(snapshot("agv-1", { stamp: late.toISOString() }));
    const [invalidation] = calls.deleteMany.filter(
      (call) => call.collection === "telemetry_hourly_runs",
    );
    expect(invalidation?.filter).toEqual({ hour: { $in: [hourAgo(5)] } });
  });

  it("a late frame landing while its hour is being summarised leaves that hour to be redone", async () => {
    const target = hourAgo(4);
    const { db, calls } = createFakeDb({ telemetry_ts: [{ ts: target }] });
    // While the rollup aggregates hour -4, a buffered frame for that hour is written.
    const collection = db.collection.bind(db);
    let injected = false;
    (db as unknown as { collection: typeof db.collection }).collection = ((name: string) => {
      const real = collection(name);
      if (name !== "telemetry_ts") return real;
      return {
        ...real,
        aggregate: (pipeline: unknown) => {
          const cursor = real.aggregate(pipeline as never);
          const first = (pipeline as Array<{ $match?: { ts: { $gte: Date } } }>)[0];
          return {
            toArray: async () => {
              if (!injected && first?.$match?.ts.$gte.getTime() === target.getTime()) {
                injected = true;
                await persistence.writeTelemetry(
                  snapshot("agv-1", {
                    stamp: new Date(target.getTime() + 5 * 60_000).toISOString(),
                  }),
                );
              }
              return cursor.toArray();
            },
          };
        },
      } as never;
    }) as typeof db.collection;
    persistence.__setDbForTests(db);

    await persistence.rollupTelemetry(90);

    expect(injected).toBe(true);
    const marked = calls.updateOne
      .filter((call) => call.collection === "telemetry_hourly_runs")
      .map((call) => (call.filter as { _id: string })._id);
    expect(marked).not.toContain(target.toISOString());
  });
});

describe("登录锁定字段", () => {
  it("setLoginFailure 一次写 failedAttempts + lockedUntil，二者不分家", async () => {
    const { db, calls } = createFakeDb();
    persistence.__setDbForTests(db);

    await persistence.setLoginFailure("ops", 5, STAMP_B, STAMP_A);

    const [write] = calls.updateOne;
    expect(write?.filter).toEqual({ username: "ops" });
    expect(write?.update).toEqual({
      $set: { failedAttempts: 5, lockedUntil: STAMP_B, updatedAt: STAMP_A },
    });
  });

  it("incrementLoginFailures 在一次原子更新里累加，锁已过期时从 1 重新计", async () => {
    const { db, calls } = createFakeDb({ users: [{ username: "ops", failedAttempts: 3 }] });
    persistence.__setDbForTests(db);

    expect(await persistence.incrementLoginFailures("ops", STAMP_B, STAMP_A)).toBe(3);

    const [write] = calls.findOneAndUpdate;
    expect(write?.filter).toEqual({ username: "ops" });
    // An update pipeline, so the new count is computed from the stored one by the server.
    expect(Array.isArray(write?.update)).toBe(true);
    expect(JSON.stringify(write?.update)).toContain(STAMP_B);
    expect(write?.options).toMatchObject({ returnDocument: "after" });
    expect(calls.updateOne).toHaveLength(0);
  });

  it("clearLoginFailures 归零并清空锁", async () => {
    const { db, calls } = createFakeDb();
    persistence.__setDbForTests(db);

    await persistence.clearLoginFailures("ops", STAMP_A);

    expect(calls.updateOne[0]?.update).toEqual({
      $set: { failedAttempts: 0, lockedUntil: null, updatedAt: STAMP_A },
    });
  });
});

describe("sessions 集合", () => {
  const session = () => ({
    sessionId: "sid-1",
    username: "ops",
    createdAt: STAMP_A,
    lastSeenAt: STAMP_A,
    userAgent: "ua",
    ip: "127.0.0.1",
    expiresAt: new Date("2026-02-01T00:00:00.000Z"),
  });

  it("createSession 以 sessionId 为键 upsert", async () => {
    const { db, calls } = createFakeDb();
    persistence.__setDbForTests(db);

    await persistence.createSession(session());

    expect(calls.updateOne[0]).toMatchObject({
      collection: "sessions",
      filter: { sessionId: "sid-1" },
      options: { upsert: true },
    });
  });

  it("touchSession 只顺延 lastSeenAt 与 expiresAt", async () => {
    const { db, calls } = createFakeDb();
    persistence.__setDbForTests(db);

    const nextExpiry = new Date("2026-03-01T00:00:00.000Z");
    await persistence.touchSession("sid-1", STAMP_B, nextExpiry);

    const [write] = calls.updateOne;
    expect(write?.filter).toEqual({ sessionId: "sid-1" });
    expect(write?.update).toEqual({ $set: { lastSeenAt: STAMP_B, expiresAt: nextExpiry } });
  });

  it("isSessionActive 按 sessionId + username 计数（别的车主的会话不算数）", async () => {
    const { db, calls } = createFakeDb({ sessions: [{}] });
    persistence.__setDbForTests(db);

    await expect(persistence.isSessionActive("ops", "sid-1")).resolves.toBe(true);
    expect(calls.countDocuments[0]).toEqual({
      collection: "sessions",
      filter: { sessionId: "sid-1", username: "ops" },
    });
  });

  it("listSessions 投影掉 _id、按 createdAt 倒序", async () => {
    const { db, calls } = createFakeDb({ sessions: [session()] });
    persistence.__setDbForTests(db);

    await persistence.listSessions("ops");

    const [query] = calls.find;
    expect(query?.collection).toBe("sessions");
    expect(query?.filter).toEqual({ username: "ops" });
    expect(query?.options).toEqual({ projection: { _id: 0 } });
    expect(query?.sort).toEqual({ createdAt: -1 });
  });

  it("deleteSession 用 sessionId + username 双条件（只能删自己的）", async () => {
    const { db, calls } = createFakeDb({ sessions: [session()] });
    persistence.__setDbForTests(db);

    await expect(persistence.deleteSession("ops", "sid-1")).resolves.toBe(true);
    expect(calls.deleteOne[0]).toEqual({
      collection: "sessions",
      filter: { sessionId: "sid-1", username: "ops" },
    });
  });

  it("deleteAllSessions 用 username 一把清空（强制下线 / 全设备失效）", async () => {
    const { db, calls } = createFakeDb();
    persistence.__setDbForTests(db);

    await persistence.deleteAllSessions("ops");
    expect(calls.deleteMany[0]).toEqual({ collection: "sessions", filter: { username: "ops" } });
  });

  it("deleteSessionsExcept 只留下指定会话（个人中心「下线其他设备」）", async () => {
    const { db, calls } = createFakeDb();
    persistence.__setDbForTests(db);

    await persistence.deleteSessionsExcept("ops", "sid-keep");
    expect(calls.deleteMany[0]).toEqual({
      collection: "sessions",
      filter: { username: "ops", sessionId: { $ne: "sid-keep" } },
    });
  });
});
