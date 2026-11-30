import { CodeState, DeviceAlert, DeviceSnapshot, FleetSnapshot } from "./types";
import {
  AlertRulesConfig,
  DEFAULT_ALERT_RULES,
  asText,
  buildOfflineAlert,
  createDefaultCode,
  dedupeAlerts,
  evaluateRuleAlerts,
  hasGps,
  hasPose,
  normalizeSeverity,
  offlineAlertId,
  parseDeviceTask,
  parseTimestampMs,
  toIsoString,
  toNumeric,
  isRecord,
} from "@navfleet/shared";
import { buildTopicScheme, TopicScheme } from "./topics";

// The offline-alert helpers moved to `@navfleet/shared` so the rule engine
// has one home both this backend and the two frontends reach. Re-exported here because the
// store's offline sweep and the normalize tests import them from `./normalize`.
export { buildOfflineAlert, offlineAlertId };
// `asText` / `hasGps` stay importable from here for the routes and the store that already do.
export { asText, hasGps };

type UnknownRecord = Record<string, unknown>;

/** Thrown for a frame that names no device, neither in its body nor in its topic. */
export class MissingDeviceIdError extends Error {
  constructor() {
    super("frame names no device: no deviceId in the payload and none in the topic");
    this.name = "MissingDeviceIdError";
  }
}

/**
 * Whether a record has the shape of an already-normalized snapshot (camelCase fields). Only a
 * caller that is replaying such snapshots (the startup restore, a whole-fleet seed) may treat it
 * as one; a vehicle can send camelCase too, and its alerts must still be evaluated.
 */
const isNormalizedSnapshotRecord = (value: UnknownRecord): boolean =>
  "runtimeSceneId" in value ||
  "defaultSceneId" in value ||
  "fusionLoc" in value ||
  "vehicleInfo" in value ||
  "infoCode" in value ||
  "speedLimit" in value;

// Cache topic schemes per pattern. The pattern is the one MQTT is subscribed with
// (MQTT_TOPIC_PATTERN), so the id is read from a topic exactly as the subscription matched it;
// fleet.json's `topicPattern` is only shown in the console.
const topicSchemeCache = new Map<string, TopicScheme>();
const schemeForPattern = (pattern: string): TopicScheme => {
  let scheme = topicSchemeCache.get(pattern);
  if (!scheme) {
    scheme = buildTopicScheme(pattern);
    topicSchemeCache.set(pattern, scheme);
  }
  return scheme;
};

const resolveDeviceIdFromTopic = (topic: string, topicPattern: string): string => {
  if (!topic) {
    return "";
  }
  return topicPattern ? schemeForPattern(topicPattern).extractDeviceId(topic) : "";
};

/**
 * One report-code channel. What a frame leaves out is inherited only for the *same* code: a new
 * code with no text or stamp of its own must not borrow the previous code's words or onset.
 *
 * - Text: code 0 has none. Otherwise a frame that carries `info` speaks for it, an empty string
 *   included; only a frame that omits it for the same code keeps the old text. (`info: ""` used
 *   to fall through to the inherited text, so stale words survived every later frame.)
 * - Stamp: the frame's own `stamp` for this code, shifted like the frame's (see
 *   `DeviceTime`); else, for the same code, the inherited one; else the frame's stamp.
 */
const normalizeCode = (
  rawCode: unknown,
  fallback: CodeState | undefined,
  time: DeviceTime,
): CodeState => {
  const source = isRecord(rawCode) ? rawCode : {};
  const code = Number(toNumeric(source.code, fallback?.code ?? 0) ?? 0);
  const sameCode = code === fallback?.code;
  const info =
    code === 0 ? "" : "info" in source ? asText(source.info) : sameCode ? fallback?.info || "" : "";
  const stamp = source.stamp
    ? time.at(source.stamp)
    : sameCode
      ? fallback?.stamp || null
      : time.frameStamp;
  return { code, info, stamp };
};

const createDefaultDevice = (deviceId: string): DeviceSnapshot => ({
  deviceId,
  deviceName: deviceId,
  topic: `/fleet/${deviceId}/vehicle_info`,
  online: true,
  stamp: new Date().toISOString(),
  sceneId: "",
  runtimeSceneId: "",
  defaultSceneId: "",
  gpsEnabled: true,
  rosMapEnabled: true,
  tags: [],
  formationIds: [],
  gps: { lat: null, lng: null, heading: null },
  fusionLoc: { x: null, y: null, yaw: null },
  lidarLoc: { x: null, y: null, yaw: null },
  vehicleInfo: {
    controlMode: null,
    gear: null,
    speed: null,
    omega: null,
    soc: null,
  },
  taskStatus: null,
  platformTaskStatus: null,
  task: null,
  infoCode: createDefaultCode(),
  warningCode: createDefaultCode(),
  errorCode: createDefaultCode(),
  speedLimit: {
    limit: null,
    slowdownTime: null,
    stamp: null,
    moduleName: "",
  },
  alerts: [],
  extra: {},
});

const buildRawAlerts = (raw: UnknownRecord, time: DeviceTime, deviceId: string): DeviceAlert[] => {
  const sourceValue = Array.isArray(raw.alerts)
    ? raw.alerts
    : Array.isArray(raw.alarmList)
      ? raw.alarmList
      : [];
  return sourceValue.filter(isRecord).map((item, index) => ({
    id: asText(item.id || `${deviceId}-alert-${index + 1}`),
    title: asText(item.title || `设备告警 ${index + 1}`),
    detail: asText(item.detail || item.info || ""),
    severity: normalizeSeverity(item.severity || item.level),
    source: asText(item.source || "device-alert"),
    ts: item.ts || item.timestamp ? time.at(item.ts || item.timestamp) : time.frameStamp,
    active: true,
    code: Number(toNumeric(item.code, 0) ?? 0),
    info: item.info ? asText(item.info) : "",
  }));
};

const buildCodeAlerts = (snapshot: DeviceSnapshot): DeviceAlert[] => {
  const codeItems = [
    {
      id: `${snapshot.deviceId}-info-code-${snapshot.infoCode.code}`,
      title: "提示报码",
      severity: "notice" as const,
      source: "info_code",
      payload: snapshot.infoCode,
    },
    {
      id: `${snapshot.deviceId}-warning-code-${snapshot.warningCode.code}`,
      title: "预警报码",
      severity: "warning" as const,
      source: "warning_code",
      payload: snapshot.warningCode,
    },
    {
      id: `${snapshot.deviceId}-error-code-${snapshot.errorCode.code}`,
      title: "告警报码",
      severity: "critical" as const,
      source: "error_code",
      payload: snapshot.errorCode,
    },
  ];

  return codeItems
    .filter((item) => item.payload.code !== 0)
    .map((item) => ({
      id: item.id,
      title: item.title,
      detail: item.payload.info || "",
      severity: item.severity,
      source: item.source,
      ts: item.payload.stamp || snapshot.stamp,
      active: true,
      code: item.payload.code,
      info: item.payload.info || "",
    }));
};

/**
 * The fleet membership a rule's scope is matched against: the tags and formations the
 * deployment gives a vehicle (`vehicles.json`, `formations.json`). A frame carries neither,
 * and the snapshot built here is the raw one, decorated with config only afterwards — so
 * without this a rule scoped by tag or formation matches no vehicle at all. Absent = the
 * snapshot's own (raw) membership.
 */
export type RuleMembership = (
  snapshot: DeviceSnapshot,
) => Pick<DeviceSnapshot, "tags" | "formationIds">;

/**
 * The rule alerts for a snapshot, under the given rules (defaults when the store passes
 * none). A thin adapter over the shared evaluator. `rules` is how a deployment's
 * `rules.json` reaches ingest — see `ConfigRegistry.getAlertRules`.
 */
const buildRuleAlerts = (
  snapshot: DeviceSnapshot,
  rules: AlertRulesConfig = DEFAULT_ALERT_RULES,
  membership?: RuleMembership,
): DeviceAlert[] =>
  evaluateRuleAlerts(membership ? { ...snapshot, ...membership(snapshot) } : snapshot, rules);

/**
 * When a frame arrived and how far its own `stamp` may sit from that before it is not
 * trusted. Only live MQTT telemetry carries one: the seed file and the debug ingest
 * endpoint replay history on purpose, so their stamps are taken as given.
 */
export interface DeviceClockCheck {
  receivedAt: number;
  toleranceMs: number;
  /** Called when the device's stamp was replaced by `receivedAt`; `skewMs` = device − arrival. */
  onUntrusted?: (event: { deviceId: string; skewMs: number }) => void;
}

/**
 * The times a frame is recorded under. A device stamp further than the tolerance from the
 * arrival time — a clock that was never set, has drifted, or went back to 1970 after a
 * reboot — would put the frame at the wrong place in history, make a vehicle with a fast
 * clock look fresh long after it stopped reporting, and one with a slow clock look offline
 * while it is talking. The arrival time is the best time the backend has for it.
 *
 * Every other time in the frame (a report code's onset, the speed limit's, a self-reported
 * alert's) comes from the same clock, so it is shifted by the same offset: correcting only
 * the frame stamp left a 1970 onset on the alert, whose history row the retention TTL then
 * deleted within a minute.
 */
interface DeviceTime {
  /** The frame's own (trusted) stamp. */
  frameStamp: string;
  /** Another device time from this frame, on the same corrected clock. */
  at(value: unknown): string;
}

const deviceTime = (
  value: unknown,
  clock: DeviceClockCheck | undefined,
  deviceId: string,
): DeviceTime => {
  const iso = toIsoString(value);
  const deviceMs = Date.parse(iso);
  if (!clock || Math.abs(deviceMs - clock.receivedAt) <= clock.toleranceMs) {
    return { frameStamp: iso, at: (other) => toIsoString(other) };
  }
  const offsetMs = clock.receivedAt - deviceMs;
  clock.onUntrusted?.({ deviceId, skewMs: -offsetMs });
  return {
    frameStamp: new Date(clock.receivedAt).toISOString(),
    at: (other) => {
      const ms = parseTimestampMs(other);
      // Shifted, but never past arrival: a code stamped after its own frame is not later news.
      return new Date(
        ms === null ? clock.receivedAt : Math.min(ms + offsetMs, clock.receivedAt),
      ).toISOString();
    },
  };
};

/** Sources of the alerts the backend derives itself; anything else was reported by the vehicle. */
const DERIVED_ALERT_SOURCES = new Set(["info_code", "warning_code", "error_code", "rule-engine"]);

type CaptureMetricTelemetry = (
  deviceId: string,
  metrics: Pick<DeviceSnapshot["vehicleInfo"], "speed" | "soc">,
) => void;

export interface NormalizeDeviceOptions {
  captureMetricTelemetry?: CaptureMetricTelemetry;
  /**
   * Take `alerts` as given instead of evaluating codes and rules: the record is a snapshot this
   * backend produced (startup restore, a whole-fleet seed). Never for a vehicle's own frame.
   */
  snapshotAlerts?: boolean;
  /**
   * The frame carries no alert list of its own (a status frame): keep the alerts the vehicle
   * reported earlier rather than reading their absence as "cleared".
   */
  keepReportedAlerts?: boolean;
}

export const normalizeDevice = (
  rawInput: UnknownRecord,
  existingDevice: DeviceSnapshot | null = null,
  topicHint = "",
  rules: AlertRulesConfig = DEFAULT_ALERT_RULES,
  clock?: DeviceClockCheck,
  membership?: RuleMembership,
  options: NormalizeDeviceOptions = {},
): DeviceSnapshot => {
  const payloadRecord = isRecord(rawInput.payload) ? rawInput.payload : null;
  const raw: UnknownRecord = payloadRecord
    ? {
        ...payloadRecord,
        topic: rawInput.topic || payloadRecord.topic,
      }
    : rawInput;

  const topic = asText(raw.topic || topicHint || existingDevice?.topic || "");
  const deviceId = asText(raw.deviceId || raw.id || raw.device_id || existingDevice?.deviceId);
  // A frame that names no vehicle cannot be attributed to one. Inventing an id for it used to
  // add a new device per frame (`device-<timestamp>`) until MAX_DEVICES was full.
  if (!deviceId) {
    throw new MissingDeviceIdError();
  }

  const base = createDefaultDevice(deviceId);
  const fusionLoc = isRecord(raw.fusion_loc)
    ? raw.fusion_loc
    : isRecord(raw.fusionLoc)
      ? raw.fusionLoc
      : {};
  const lidarLoc = isRecord(raw.lidar_loc)
    ? raw.lidar_loc
    : isRecord(raw.lidarLoc)
      ? raw.lidarLoc
      : {};
  const vehicleInfo = isRecord(raw.vehicle_info)
    ? raw.vehicle_info
    : isRecord(raw.vehicleInfo)
      ? raw.vehicleInfo
      : {};
  const metrics = { speed: toNumeric(vehicleInfo.speed), soc: toNumeric(vehicleInfo.soc) };
  options.captureMetricTelemetry?.(deviceId, metrics);
  const speedLimit = isRecord(raw.speed_limit)
    ? raw.speed_limit
    : isRecord(raw.speedLimit)
      ? raw.speedLimit
      : {};
  const gps = isRecord(raw.gps) ? raw.gps : isRecord(raw.location) ? raw.location : {};
  const time = deviceTime(
    raw.stamp || raw.lastSeen || raw.last_seen || raw.ts || raw.timestamp || Date.now(),
    clock,
    deviceId,
  );
  const stamp = time.frameStamp;
  const runtimeSceneId = asText(
    raw.scene_id ||
      raw.sceneId ||
      (isRecord(raw.scenePose) ? raw.scenePose.sceneId : undefined) ||
      raw.runtimeSceneId ||
      existingDevice?.runtimeSceneId ||
      "",
  );

  const snapshot: DeviceSnapshot = {
    ...base,
    ...existingDevice,
    deviceId,
    deviceName: asText(
      raw.deviceName || raw.device_name || raw.name || existingDevice?.deviceName || deviceId,
      // The `||` chain already ends in `deviceId`, so this second argument is reached only
      // when an *earlier* member is truthy and not a scalar — a vehicle publishing
      // `"deviceName": {}`. Falling back to the id beats falling back to an empty name.
      deviceId,
    ),
    topic: topic || existingDevice?.topic || `/fleet/${deviceId}/vehicle_info`,
    // A frame arriving at all is liveness: unless it says otherwise, the device is online.
    // Inheriting a stale `false` here left a device that had resumed reporting stuck offline —
    // the silence-based offline monitor only ever *sets* `online:false` (never clears it), so a
    // fresh telemetry frame is the only signal that can bring it back, and it carries no `online`
    // field. Defaulting to `true` is the symmetric counterpart to "silence ⇒ offline". A restored
    // snapshot carries an explicit boolean `online`, and a status frame is normalised with one
    // too (`parseOnline`), so both take the first branch and are unaffected by this default.
    online: typeof raw.online === "boolean" ? raw.online : true,
    stamp,
    sceneId: runtimeSceneId || existingDevice?.sceneId || "",
    runtimeSceneId,
    defaultSceneId: asText(raw.defaultSceneId || existingDevice?.defaultSceneId || ""),
    gpsEnabled:
      typeof raw.gpsEnabled === "boolean" ? raw.gpsEnabled : (existingDevice?.gpsEnabled ?? true),
    rosMapEnabled:
      typeof raw.rosMapEnabled === "boolean"
        ? raw.rosMapEnabled
        : (existingDevice?.rosMapEnabled ?? true),
    tags: Array.isArray(raw.tags)
      ? raw.tags.map((tag) => String(tag))
      : existingDevice?.tags
        ? [...existingDevice.tags]
        : [],
    gps: {
      lat: toNumeric(
        gps.lat ?? raw.latitude ?? raw.gps_lat ?? raw.lat,
        existingDevice?.gps.lat ?? null,
      ),
      lng: toNumeric(
        gps.lng ?? raw.longitude ?? raw.gps_lng ?? raw.lng,
        existingDevice?.gps.lng ?? null,
      ),
      heading: toNumeric(
        gps.heading ?? raw.heading ?? gps.yaw,
        existingDevice?.gps.heading ?? null,
      ),
    },
    fusionLoc: {
      x: toNumeric(fusionLoc.x ?? raw.x, existingDevice?.fusionLoc.x ?? null),
      y: toNumeric(fusionLoc.y ?? raw.y, existingDevice?.fusionLoc.y ?? null),
      yaw: toNumeric(fusionLoc.yaw ?? raw.yaw, existingDevice?.fusionLoc.yaw ?? null),
    },
    lidarLoc: {
      x: toNumeric(lidarLoc.x, existingDevice?.lidarLoc.x ?? null),
      y: toNumeric(lidarLoc.y, existingDevice?.lidarLoc.y ?? null),
      yaw: toNumeric(lidarLoc.yaw, existingDevice?.lidarLoc.yaw ?? null),
    },
    vehicleInfo: {
      controlMode: toNumeric(
        vehicleInfo.control_mode ?? vehicleInfo.controlMode,
        existingDevice?.vehicleInfo.controlMode ?? null,
      ),
      gear: toNumeric(vehicleInfo.gear, existingDevice?.vehicleInfo.gear ?? null),
      speed: metrics.speed ?? existingDevice?.vehicleInfo.speed ?? null,
      omega: toNumeric(vehicleInfo.omega, existingDevice?.vehicleInfo.omega ?? null),
      soc: metrics.soc ?? existingDevice?.vehicleInfo.soc ?? null,
    },
    taskStatus: toNumeric(raw.task_status ?? raw.taskStatus, existingDevice?.taskStatus ?? null),
    task: parseDeviceTask(raw, existingDevice?.task, (value) => time.at(value)),
    platformTaskStatus: toNumeric(
      raw.platform_task_status ?? raw.platformTaskStatus,
      existingDevice?.platformTaskStatus ?? null,
    ),
    infoCode: normalizeCode(raw.info_code || raw.infoCode, existingDevice?.infoCode, time),
    warningCode: normalizeCode(
      raw.warning_code || raw.warningCode,
      existingDevice?.warningCode,
      time,
    ),
    errorCode: normalizeCode(raw.error_code || raw.errorCode, existingDevice?.errorCode, time),
    speedLimit: {
      limit: toNumeric(speedLimit.limit, existingDevice?.speedLimit.limit ?? null),
      slowdownTime: toNumeric(
        speedLimit.slowdown_time ?? speedLimit.slowdownTime,
        existingDevice?.speedLimit.slowdownTime ?? null,
      ),
      stamp: speedLimit.stamp
        ? time.at(speedLimit.stamp)
        : (existingDevice?.speedLimit.stamp ?? null),
      moduleName: asText(
        speedLimit.module_name ||
          speedLimit.moduleName ||
          existingDevice?.speedLimit.moduleName ||
          "",
      ),
    },
    alerts: [],
    extra: {
      ...(existingDevice?.extra || {}),
      ...(isRecord(raw.extra) ? raw.extra : {}),
    },
  };

  // A vehicle that localises with its lidar alone sends no fused pose: the fused pose is then its
  // lidar pose, from this frame. Deciding on the snapshot (which inherits the previous fused pose
  // when the frame omits one) copied the lidar pose once, on the first frame, and kept that copy
  // forever — on the map the vehicle stood still while its lidar pose moved.
  const frameFusion = {
    x: toNumeric(fusionLoc.x ?? raw.x, null),
    y: toNumeric(fusionLoc.y ?? raw.y, null),
    yaw: toNumeric(fusionLoc.yaw ?? raw.yaw, null),
  };
  const frameLidar = { x: toNumeric(lidarLoc.x, null), y: toNumeric(lidarLoc.y, null), yaw: null };
  if (
    (!hasPose(frameFusion) && hasPose(frameLidar)) ||
    (!hasPose(snapshot.fusionLoc) && hasPose(snapshot.lidarLoc))
  ) {
    snapshot.fusionLoc = { ...snapshot.lidarLoc };
  }

  if (raw.vehicleModel !== undefined) {
    snapshot.extra.vehicleModel = raw.vehicleModel;
  }

  if (Array.isArray(raw.alerts) && options.snapshotAlerts) {
    snapshot.alerts = dedupeAlerts(
      raw.alerts.filter(isRecord).map((alert, index) => ({
        id: asText(alert.id || `${deviceId}-alert-${index + 1}`),
        title: asText(alert.title || "设备告警"),
        detail: asText(alert.detail || ""),
        severity: normalizeSeverity(alert.severity),
        source: asText(alert.source || "snapshot"),
        ts: toIsoString(alert.ts || stamp),
        active: typeof alert.active === "boolean" ? alert.active : true,
        code: Number(toNumeric(alert.code, 0) ?? 0),
        info: alert.info ? asText(alert.info) : "",
        ...(alert.firstSeenAt ? { firstSeenAt: toIsoString(alert.firstSeenAt) } : {}),
      })),
    );
  } else {
    const reported =
      options.keepReportedAlerts && existingDevice
        ? existingDevice.alerts.filter((alert) => !DERIVED_ALERT_SOURCES.has(alert.source))
        : buildRawAlerts(raw, time, deviceId);
    snapshot.alerts = dedupeAlerts([
      ...reported,
      ...buildCodeAlerts(snapshot),
      ...buildRuleAlerts(snapshot, rules, membership),
    ]);
  }
  snapshot.alerts = carryAlertOnsets(existingDevice?.alerts ?? [], snapshot.alerts);

  return snapshot;
};

/**
 * Give each alert its occurrence's onset (`firstSeenAt`): kept from the previous snapshot while
 * the same alert stays present, its own `ts` when it is new.
 */
export const carryAlertOnsets = (
  previous: readonly DeviceAlert[],
  next: DeviceAlert[],
): DeviceAlert[] => {
  const onsets = new Map(previous.map((alert) => [alert.id, alert.firstSeenAt ?? alert.ts]));
  return next.map((alert) => ({
    ...alert,
    firstSeenAt: onsets.get(alert.id) ?? alert.firstSeenAt ?? alert.ts,
  }));
};

export const mergeDevice = (
  existingDevice: DeviceSnapshot | null | undefined,
  incomingDevice: DeviceSnapshot,
): DeviceSnapshot => {
  if (!existingDevice) {
    return incomingDevice;
  }

  return {
    ...existingDevice,
    ...incomingDevice,
    gps: { ...existingDevice.gps, ...incomingDevice.gps },
    fusionLoc: { ...existingDevice.fusionLoc, ...incomingDevice.fusionLoc },
    lidarLoc: { ...existingDevice.lidarLoc, ...incomingDevice.lidarLoc },
    vehicleInfo: { ...existingDevice.vehicleInfo, ...incomingDevice.vehicleInfo },
    infoCode: { ...existingDevice.infoCode, ...incomingDevice.infoCode },
    warningCode: { ...existingDevice.warningCode, ...incomingDevice.warningCode },
    errorCode: { ...existingDevice.errorCode, ...incomingDevice.errorCode },
    speedLimit: { ...existingDevice.speedLimit, ...incomingDevice.speedLimit },
    extra: { ...existingDevice.extra, ...incomingDevice.extra },
    alerts: incomingDevice.alerts,
  };
};

export interface NormalizePayloadOptions {
  captureMetricTelemetry?: CaptureMetricTelemetry;
  /**
   * Whether this source is allowed to submit a **whole-fleet** payload, i.e. one that
   * replaces the in-memory fleet instead of merging into it.
   *
   * Off by default, and that default is the fix. `replace` used to be decided
   * by the *shape of the payload* rather than by who sent it, so a fleet-shaped frame
   * arriving on a telemetry topic emptied both device maps before repopulating them from
   * that one frame. No vehicle publishes that shape — it only ever comes from the seed
   * file or the debug ingest endpoint — so the capability now travels with the caller.
   */
  allowReplace?: boolean;

  /**
   * The alert rules ingest evaluates against. Absent = the built-in
   * defaults; the store passes `ConfigRegistry.getAlertRules()` so a deployment's
   * `rules.json` (retuned threshold, a disabled or scoped rule) governs what alerts a
   * live frame raises.
   */
  rules?: AlertRulesConfig;

  /** Check a single-device frame's stamp against its arrival time (see `DeviceClockCheck`). */
  clock?: DeviceClockCheck;

  /** The configured membership rule scopes match against (see `RuleMembership`). */
  membership?: RuleMembership;
}

export const normalizePayload = (
  input: unknown,
  existingDevices: Map<string, DeviceSnapshot>,
  fleetName: string,
  topicPattern: string,
  options: NormalizePayloadOptions = {},
): { replace: boolean; fleetName: string; topicPattern: string; devices: DeviceSnapshot[] } => {
  if (!isRecord(input) && !Array.isArray(input)) {
    throw new Error("payload must be a JSON object");
  }

  const rules = options.rules ?? DEFAULT_ALERT_RULES;
  const { membership, captureMetricTelemetry } = options;
  // A whole-fleet payload (seed file, debug ingest) may carry snapshots this backend produced.
  const normalizeFleetItem = (item: UnknownRecord): DeviceSnapshot =>
    normalizeDevice(item, null, "", rules, undefined, membership, {
      captureMetricTelemetry,
      snapshotAlerts: isNormalizedSnapshotRecord(isRecord(item.payload) ? item.payload : item),
    });

  const rejectReplace = (shape: string): never => {
    throw new Error(
      `whole-fleet payload (${shape}) is not accepted from this source; ` +
        "only the seed file and the debug ingest endpoint may replace the fleet",
    );
  };
  const allowReplace = options.allowReplace === true;

  if (Array.isArray(input)) {
    if (!allowReplace) rejectReplace("bare array");
    return {
      replace: true,
      fleetName,
      topicPattern,
      devices: input.filter(isRecord).map(normalizeFleetItem),
    };
  }

  if (Array.isArray(input.devices)) {
    if (!allowReplace) rejectReplace("object with a devices array");
    return {
      replace: true,
      fleetName,
      topicPattern,
      devices: input.devices.filter(isRecord).map(normalizeFleetItem),
    };
  }

  if (input.topic && input.payload !== undefined) {
    const payloadBody =
      typeof input.payload === "string"
        ? (JSON.parse(String(input.payload)) as UnknownRecord)
        : (input.payload as UnknownRecord);
    if (Array.isArray(payloadBody.devices)) {
      if (!allowReplace) rejectReplace("wrapped payload with a devices array");
      return {
        replace: true,
        fleetName,
        topicPattern,
        devices: payloadBody.devices.filter(isRecord).map(normalizeFleetItem),
      };
    }

    const deviceId = asText(
      payloadBody.deviceId || resolveDeviceIdFromTopic(asText(input.topic), topicPattern),
    );
    return {
      replace: false,
      fleetName,
      topicPattern,
      devices: [
        normalizeDevice(
          { ...payloadBody, deviceId },
          existingDevices.get(deviceId) || null,
          asText(input.topic),
          rules,
          options.clock,
          membership,
          { captureMetricTelemetry },
        ),
      ],
    };
  }

  const deviceId = asText(
    input.deviceId || resolveDeviceIdFromTopic(asText(input.topic || ""), topicPattern),
  );
  return {
    replace: false,
    fleetName,
    topicPattern,
    devices: [
      normalizeDevice(
        { ...input, deviceId },
        existingDevices.get(deviceId) || null,
        asText(input.topic || ""),
        rules,
        options.clock,
        membership,
        { captureMetricTelemetry },
      ),
    ],
  };
};

export const buildFleetSnapshot = (
  devices: DeviceSnapshot[],
  fleetName: string,
  topicPattern: string,
  formations: FleetSnapshot["formations"] = [],
  updatedAt = new Date().toISOString(),
): FleetSnapshot => ({
  fleetName,
  topicPattern,
  updatedAt,
  devices: [...devices].sort((left, right) => Date.parse(right.stamp) - Date.parse(left.stamp)),
  formations,
});
