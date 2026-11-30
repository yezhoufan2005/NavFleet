import express from "express";
import { parseFormations, parseVehicles, type FormationConfigResponse } from "@navfleet/shared";
import { requireCapability } from "../auth/middleware";
import type { DashboardStore } from "../store";
import type { AuditService } from "../audit/service";
import { expectedConfigVersion, parseOrRespond, sendConfigVersion } from "./helpers";

/** Vehicle and formation configuration management, gated by capability for each file. */
export const buildDeviceConfigRouter = (
  store: DashboardStore,
  audit: AuditService,
): express.Router => {
  const router = express.Router();

  const unwrap = (body: unknown, key: "vehicles" | "formations"): unknown =>
    body && typeof body === "object" && !Array.isArray(body) && key in body
      ? (body as Record<string, unknown>)[key]
      : body;

  router.get("/vehicles", requireCapability("vehicles:write"), (_request, response) => {
    sendConfigVersion(response, store.getConfigVersion("vehicles"));
    response.json({ vehicles: store.listVehicleConfigs() });
  });

  router.put("/vehicles", requireCapability("vehicles:write"), async (request, response) => {
    const raw = unwrap(request.body, "vehicles");
    const vehicles = parseOrRespond(response, "invalid_vehicles", () => parseVehicles(raw));
    if (vehicles === undefined) return;
    // Removing a vehicle something still names (a formation, a rule or channel scope) is refused
    // inside the serialized write, as a 409 `vehicle_in_use` listing who refers to it.
    // A vehicle's defaultSceneId must name a configured scene, or it resolves to a dangling id.
    const vehicleSceneIds = new Set(store.getScenes().map((scene) => scene.sceneId));
    const badVehicle = vehicles.find(
      (vehicle) => vehicle.defaultSceneId && !vehicleSceneIds.has(vehicle.defaultSceneId),
    );
    if (badVehicle) {
      response.status(400).json({
        error: "unknown_scene_in_vehicle",
        detail: `vehicle ${badVehicle.deviceId} references unknown scene ${badVehicle.defaultSceneId}`,
      });
      return;
    }
    const saved = await store.writeVehicles(raw, expectedConfigVersion(request));
    void audit.record({
      actor: request.user!.username,
      action: "vehicles_write",
      requestId: request.requestId,
      detail: { vehicleCount: saved.length },
    });
    sendConfigVersion(response, store.getConfigVersion("vehicles"));
    response.json({ vehicles: saved });
  });

  router.get("/formation-config", requireCapability("formations:write"), (_request, response) => {
    sendConfigVersion(response, store.getConfigVersion("formations"));
    // Use configured identities so devices that have yet to report are eligible too.
    const payload: FormationConfigResponse = {
      formations: store.listFormationConfigs(),
      devices: store
        .listVehicleConfigs()
        .map(({ deviceId, deviceName }) => ({ deviceId, deviceName })),
    };
    response.json(payload);
  });

  router.put(
    "/formation-config",
    requireCapability("formations:write"),
    async (request, response) => {
      const raw = unwrap(request.body, "formations");
      const formations = parseOrRespond(response, "invalid_formations", () => parseFormations(raw));
      if (formations === undefined) return;
      // Referential integrity as a clean 400 (writeFormations re-checks as the authority): every
      // deviceId a formation names must be a configured vehicle, or a cold start could not load it.
      const knownDevices = new Set(store.listVehicleConfigs().map((vehicle) => vehicle.deviceId));
      for (const formation of formations) {
        const missing = formation.deviceIds.find((deviceId) => !knownDevices.has(deviceId));
        if (missing !== undefined) {
          response.status(400).json({
            error: "unknown_device_in_formation",
            detail: `formation ${formation.formationId} references unknown deviceId ${missing}`,
          });
          return;
        }
      }
      // A formation's sceneId must name a configured scene, or it resolves to a dangling id.
      const sceneIds = new Set(store.getScenes().map((scene) => scene.sceneId));
      const badFormation = formations.find(
        (formation) => formation.sceneId && !sceneIds.has(formation.sceneId),
      );
      if (badFormation) {
        response.status(400).json({
          error: "unknown_scene_in_formation",
          detail: `formation ${badFormation.formationId} references unknown scene ${badFormation.sceneId}`,
        });
        return;
      }
      // Removing a formation a rule or channel scope names: 409 `formation_in_use`, from the write.
      const saved = await store.writeFormations(raw, expectedConfigVersion(request));
      void audit.record({
        actor: request.user!.username,
        action: "formations_write",
        requestId: request.requestId,
        detail: { formationCount: saved.length },
      });
      sendConfigVersion(response, store.getConfigVersion("formations"));
      response.json({ formations: saved });
    },
  );

  return router;
};
