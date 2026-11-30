import { describe, it, expect } from "vitest";
import request from "supertest";
import type { DeviceConfig, FormationConfig } from "@navfleet/shared";
import { createTestApp, sessionCookie } from "./helpers/testApp";
import { ConfigConflictError } from "../src/configRegistry";

/**
 * Vehicle and formation config API. Covers capability isolation, validate-before-write, audit,
 * and formation membership restricted to configured devices.
 */
const ADMIN = sessionCookie("admin", "admin-1");

const VEHICLE: DeviceConfig = {
  deviceId: "agv-x1",
  deviceName: "X1 巡检车",
  gpsEnabled: true,
  rosMapEnabled: true,
  tags: ["巡检"],
};
const FORMATION: FormationConfig = {
  formationId: "f-alpha",
  formationName: "编队 Alpha",
  deviceIds: ["agv-x1"],
};

describe("GET /api/vehicles", () => {
  it("lists the configured vehicles for an admin", async () => {
    const context = createTestApp();
    context.store.listVehicleConfigs.mockReturnValue([VEHICLE]);

    const response = await request(context.app).get("/api/vehicles").set("Cookie", ADMIN);

    expect(response.status).toBe(200);
    expect((response.body as { vehicles: unknown[] }).vehicles).toEqual([VEHICLE]);
  });
});

describe("PUT /api/vehicles", () => {
  it("validates, writes, audits, and returns the vehicles", async () => {
    const context = createTestApp();
    context.store.writeVehicles.mockResolvedValue([VEHICLE]);

    const response = await request(context.app)
      .put("/api/vehicles")
      .set("Cookie", ADMIN)
      .send({ vehicles: [VEHICLE] });

    expect(response.status).toBe(200);
    expect((response.body as { vehicles: unknown[] }).vehicles).toEqual([VEHICLE]);
    expect(context.store.writeVehicles).toHaveBeenCalledWith([VEHICLE], undefined);
    expect(context.auditService.record).toHaveBeenCalledWith(
      expect.objectContaining({ actor: "admin-1", action: "vehicles_write" }),
    );
  });

  it("400s an invalid vehicles payload without writing or auditing", async () => {
    const context = createTestApp();

    const response = await request(context.app)
      .put("/api/vehicles")
      .set("Cookie", ADMIN)
      .send({ vehicles: [{ ...VEHICLE, deviceId: "" }] });

    expect(response.status).toBe(400);
    expect((response.body as { error: string }).error).toBe("invalid_vehicles");
    expect(context.store.writeVehicles).not.toHaveBeenCalled();
    expect(context.auditService.record).not.toHaveBeenCalled();
  });

  it("400s a negative maxLoadKg (invalid_vehicles)", async () => {
    const context = createTestApp();

    const response = await request(context.app)
      .put("/api/vehicles")
      .set("Cookie", ADMIN)
      .send({ vehicles: [{ ...VEHICLE, maxLoadKg: -5 }] });

    expect(response.status).toBe(400);
    expect((response.body as { error: string }).error).toBe("invalid_vehicles");
    expect(context.store.writeVehicles).not.toHaveBeenCalled();
  });

  it("400s a vehicle whose defaultSceneId names no configured scene", async () => {
    const context = createTestApp(); // getScenes defaults to [scene-a]

    const response = await request(context.app)
      .put("/api/vehicles")
      .set("Cookie", ADMIN)
      .send({ vehicles: [{ ...VEHICLE, defaultSceneId: "ghost" }] });

    expect(response.status).toBe(400);
    expect((response.body as { error: string }).error).toBe("unknown_scene_in_vehicle");
    expect(context.store.writeVehicles).not.toHaveBeenCalled();
  });

  it("accepts identity/spec metadata and a valid defaultSceneId", async () => {
    const context = createTestApp();
    const rich: DeviceConfig = {
      ...VEHICLE,
      defaultSceneId: "scene-a",
      vendor: "北醒",
      model: "AGV-200",
      serialNumber: "SN-0001",
      category: "巡检",
      maxLoadKg: 200,
      commissionedAt: "2026-01-15",
      notes: "一号线主力",
    };
    context.store.writeVehicles.mockResolvedValue([rich]);

    const response = await request(context.app)
      .put("/api/vehicles")
      .set("Cookie", ADMIN)
      .send({ vehicles: [rich] });

    expect(response.status).toBe(200);
    expect(context.store.writeVehicles).toHaveBeenCalledWith([rich], undefined);
  });
});

describe("formation-only capability", () => {
  it("can read the member catalog and save formations without gaining vehicle config access", async () => {
    const context = createTestApp();
    const username = "formation-editor";
    const editor = sessionCookie("viewer", username);
    const role = await context.rbacService.createRole({
      name: "Formation editor",
      capabilities: ["formations:write"],
    });
    if (!role.ok) throw new Error(role.error);
    const group = await context.rbacService.createGroup({
      name: "Formation editors",
      roleIds: [role.value.id],
      memberUsernames: [username],
    });
    if (!group.ok) throw new Error(group.error);

    const unreported = {
      ...VEHICLE,
      deviceId: "registered-only",
      deviceName: "待接入设备",
      notes: "配置备注",
    };
    context.store.listVehicleConfigs.mockReturnValue([VEHICLE, unreported]);
    context.store.listFormationConfigs.mockReturnValue([FORMATION]);
    context.store.getConfigVersion.mockImplementation((key) =>
      key === "formations" ? "formations-version" : "vehicles-version",
    );

    const api = request(context.app);
    const read = await api.get("/api/v1/formation-config").set("Cookie", editor);
    expect(read.status).toBe(200);
    expect(read.headers.etag).toBe('"formations-version"');
    expect(read.body).toEqual({
      formations: [FORMATION],
      devices: [
        { deviceId: VEHICLE.deviceId, deviceName: VEHICLE.deviceName },
        { deviceId: unreported.deviceId, deviceName: unreported.deviceName },
      ],
    });

    const formations = [{ ...FORMATION, deviceIds: [VEHICLE.deviceId, unreported.deviceId] }];
    context.store.writeFormations.mockResolvedValue(formations);
    const saved = await api
      .put("/api/v1/formation-config")
      .set("Cookie", editor)
      .set("If-Match", read.headers.etag!)
      .send({ formations });
    expect(saved.status).toBe(200);
    expect(saved.headers.etag).toBe(read.headers.etag);
    expect(saved.body).toEqual({ formations });
    expect(context.store.writeFormations).toHaveBeenCalledWith(formations, "formations-version");

    const readVehicles = await api.get("/api/v1/vehicles").set("Cookie", editor);
    const writeVehicles = await api.put("/api/v1/vehicles").set("Cookie", editor).send([VEHICLE]);
    for (const response of [readVehicles, writeVehicles]) {
      expect(response.status).toBe(403);
      expect(response.body).toEqual({ error: "forbidden", requiredCapability: "vehicles:write" });
    }
    expect(context.store.writeVehicles).not.toHaveBeenCalled();
  });
});

describe("PUT /api/formation-config", () => {
  it("validates, writes, audits when every device is configured", async () => {
    const context = createTestApp();
    context.store.listVehicleConfigs.mockReturnValue([VEHICLE]);
    context.store.writeFormations.mockResolvedValue([FORMATION]);

    const response = await request(context.app)
      .put("/api/formation-config")
      .set("Cookie", ADMIN)
      .send({ formations: [FORMATION] });

    expect(response.status).toBe(200);
    expect(context.store.writeFormations).toHaveBeenCalledWith([FORMATION], undefined);
    expect(context.auditService.record).toHaveBeenCalledWith(
      expect.objectContaining({ actor: "admin-1", action: "formations_write" }),
    );
  });

  it("400s an invalid formations payload", async () => {
    const context = createTestApp();

    const response = await request(context.app)
      .put("/api/formation-config")
      .set("Cookie", ADMIN)
      .send({ formations: [{ ...FORMATION, deviceIds: [] }] });

    expect(response.status).toBe(400);
    expect((response.body as { error: string }).error).toBe("invalid_formations");
    expect(context.store.writeFormations).not.toHaveBeenCalled();
  });

  it("400s a formation that references an unconfigured vehicle", async () => {
    const context = createTestApp();
    context.store.listVehicleConfigs.mockReturnValue([]); // agv-x1 not configured

    const response = await request(context.app)
      .put("/api/formation-config")
      .set("Cookie", ADMIN)
      .send({ formations: [FORMATION] });

    expect(response.status).toBe(400);
    expect((response.body as { error: string }).error).toBe("unknown_device_in_formation");
    expect(context.store.writeFormations).not.toHaveBeenCalled();
    expect(context.auditService.record).not.toHaveBeenCalled();
  });

  it("400s a formation whose sceneId names no configured scene", async () => {
    const context = createTestApp(); // getScenes defaults to [scene-a]
    context.store.listVehicleConfigs.mockReturnValue([VEHICLE]);

    const response = await request(context.app)
      .put("/api/formation-config")
      .set("Cookie", ADMIN)
      .send({ formations: [{ ...FORMATION, sceneId: "ghost" }] });

    expect(response.status).toBe(400);
    expect((response.body as { error: string }).error).toBe("unknown_scene_in_formation");
    expect(context.store.writeFormations).not.toHaveBeenCalled();
  });
});

describe("config writes — optimistic concurrency (ETag / If-Match)", () => {
  it("sends the file version as an ETag and passes If-Match through to the write", async () => {
    const context = createTestApp();
    context.store.getConfigVersion.mockReturnValue("abc123");
    const read = await request(context.app).get("/api/v1/vehicles").set("Cookie", ADMIN);
    expect(read.headers.etag).toBe('"abc123"');

    await request(context.app)
      .put("/api/v1/vehicles")
      .set("Cookie", ADMIN)
      .set("If-Match", '"abc123"')
      .send([VEHICLE]);
    expect(context.store.writeVehicles).toHaveBeenCalledWith([VEHICLE], "abc123");
  });

  it("answers 409 config_conflict when the file changed since it was read", async () => {
    const context = createTestApp();
    context.store.writeVehicles.mockRejectedValue(new ConfigConflictError("vehicles.json"));
    const response = await request(context.app)
      .put("/api/v1/vehicles")
      .set("Cookie", ADMIN)
      .set("If-Match", '"stale"')
      .send([VEHICLE]);
    expect(response.status).toBe(409);
    expect((response.body as { error: string }).error).toBe("config_conflict");
  });
});
