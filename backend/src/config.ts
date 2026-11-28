import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { topicPatternProblem } from "./topics";

const ENV_FILENAMES = [".env.local", ".env"];

/**
 * The most rows a single `GET /api/alerts` may ask for through its `limit` param — the default
 * page is `MAX_ALERTS_PER_QUERY` (persistence), this is the hard ceiling a caller can raise it to.
 * 设备消息史 asks for up to 1000 over a 30-day window, 消息·消息史 for up to 10000; past this a
 * time window narrows the period instead, because one unbounded read is not a history browser.
 * Lives here (not in persistence) so the request schema can read it without importing the Mongo
 * layer — the same reason `maxHistoryPoints` is config, not a persistence constant.
 */
export const MAX_ALERTS_QUERY_LIMIT = 10_000;

const parseEnvValue = (rawValue: string): string => {
  const trimmed = rawValue.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1).replace(/\\n/g, "\n");
  }

  return trimmed;
};

const loadEnvFile = (filePath: string): void => {
  if (!fs.existsSync(filePath)) {
    return;
  }

  const content = fs.readFileSync(filePath, "utf8");
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) {
      continue;
    }

    const normalizedLine = line.startsWith("export ") ? line.slice(7) : line;
    const separatorIndex = normalizedLine.indexOf("=");
    if (separatorIndex <= 0) {
      continue;
    }

    const key = normalizedLine.slice(0, separatorIndex).trim();
    if (!key || process.env[key] !== undefined) {
      continue;
    }

    process.env[key] = parseEnvValue(normalizedLine.slice(separatorIndex + 1));
  }
};

const loadLocalEnvFiles = (): void => {
  const candidateDirectories = [process.cwd(), path.resolve(process.cwd(), "backend")];

  for (const directory of candidateDirectories) {
    for (const filename of ENV_FILENAMES) {
      loadEnvFile(path.join(directory, filename));
    }
  }
};

const resolveConfigRootPath = (): string => {
  if (process.env.CONFIG_ROOT_PATH) {
    return path.resolve(process.env.CONFIG_ROOT_PATH);
  }

  const candidates = [
    path.resolve(process.cwd(), "config-runtime"),
    path.resolve(process.cwd(), "../config-runtime"),
    path.resolve(__dirname, "../../config-runtime"),
    path.resolve(__dirname, "../../../config-runtime"),
  ];

  const existing = candidates.find((candidate) => fs.existsSync(candidate));
  if (existing) {
    return existing;
  }

  return path.basename(process.cwd()).toLowerCase() === "backend"
    ? path.resolve(process.cwd(), "../config-runtime")
    : path.resolve(process.cwd(), "config-runtime");
};

// Env values are strings; these zod helpers coerce + validate them and FAIL FAST
// on malformed input (e.g. PORT=abc) instead of silently reverting to a default —
// so a typo in a deployment env surfaces at startup rather than as odd behavior.
const BOOL_TRUE = new Set(["1", "true", "yes", "on"]);
const BOOL_FALSE = new Set(["0", "false", "no", "off"]);

const envBool = (fallback: boolean) =>
  z
    .string()
    .optional()
    .transform((value, ctx) => {
      if (value === undefined) return fallback;
      const normalized = value.trim().toLowerCase();
      if (normalized === "") return fallback;
      if (BOOL_TRUE.has(normalized)) return true;
      if (BOOL_FALSE.has(normalized)) return false;
      ctx.addIssue({
        code: "custom",
        message: `expected a boolean (true/false/1/0/yes/no/on/off)`,
      });
      return z.NEVER;
    });

const envInt = (fallback: number, min?: number) =>
  z
    .string()
    .optional()
    .transform((value, ctx) => {
      if (value === undefined || value.trim() === "") return fallback;
      const parsed = Number(value);
      if (!Number.isFinite(parsed)) {
        ctx.addIssue({ code: "custom", message: `expected a number, received "${value}"` });
        return z.NEVER;
      }
      return min !== undefined ? Math.max(parsed, min) : parsed;
    });

// Retention periods become TTL indexes: 0 would expire every document within a minute and a
// negative or fractional value is not a period. Rejected outright rather than clamped.
const envRetentionSeconds = (fallback: number) =>
  envInt(fallback).superRefine((value, ctx) => {
    if (!Number.isInteger(value) || value < 1) {
      ctx.addIssue({
        code: "custom",
        message: `expected a whole number of seconds >= 1, received ${value}`,
      });
    }
  });

const envStr = (fallback: string) =>
  z
    .string()
    .optional()
    .transform((value) => (value === undefined || value === "" ? fallback : value));

/**
 * A token lifetime: digits and one unit (s / m / h / d). jsonwebtoken would also take "1.5h" or
 * "2 days", but the session row and the cookie are timed by `durationToMs`, which reads only this
 * form — anything else would leave the token valid and its cookie and session expiring at once.
 */
const envDuration = (fallback: string) =>
  envStr(fallback).superRefine((value, ctx) => {
    if (!/^\d+[smhd]$/.test(value.trim()) || /^0+[smhd]$/.test(value.trim())) {
      ctx.addIssue({ code: "custom", message: `must look like 15m, 12h or 7d (got "${value}")` });
    }
  });

/** An IANA time zone the runtime knows; an unknown one would fail every report at query time. */
const envTimeZone = (fallback: string) =>
  envStr(fallback).superRefine((value, ctx) => {
    try {
      new Intl.DateTimeFormat("en", { timeZone: value });
    } catch {
      ctx.addIssue({ code: "custom", message: `unknown IANA time zone "${value}"` });
    }
  });

const configSchema = z.object({
  PORT: envInt(3000),
  NODE_ENV: envStr("development"),
  LOG_LEVEL: envStr("info"),
  METRICS_ENABLED: envBool(true),
  FLEET_NAME: envStr("智能车队"),
  MQTT_TOPIC_PATTERN: envStr("/fleet/{deviceId}/vehicle_info").superRefine((value, ctx) => {
    const problem = topicPatternProblem(value);
    if (problem) ctx.addIssue({ code: "custom", message: problem });
  }),
  MQTT_URL: envStr("mqtt://127.0.0.1:1883"),
  MQTT_USERNAME: envStr(""),
  MQTT_PASSWORD: envStr(""),
  // MQTT over TLS: only consulted when MQTT_URL is a TLS scheme (mqtts:// / tls://
  // / wss://). MQTT_CA_FILE points at a PEM the client should trust in addition to
  // the system store — set it when the broker uses a private / self-signed CA, so
  // the default `rejectUnauthorized: true` still holds. Leaving it empty with a
  // public-CA broker just uses the system trust store. MQTT_TLS_REJECT_UNAUTHORIZED
  // is an escape hatch for a lab with an untrusted cert; it defaults to true and
  // should stay true anywhere real.
  MQTT_CA_FILE: envStr(""),
  MQTT_TLS_REJECT_UNAUTHORIZED: envBool(true),
  MQTT_CLIENT_ID: z
    .string()
    .optional()
    .transform((value) =>
      value && value !== "" ? value : `fleet-dashboard-${Math.random().toString(16).slice(2, 10)}`,
    ),
  MONGO_URI: envStr("mongodb://127.0.0.1:27017/fleet_monitor"),
  MONGO_DB_NAME: envStr("fleet_monitor"),
  SEED_FILE: envStr(""),
  OFFLINE_AFTER_SECONDS: envInt(60),
  TELEMETRY_RETENTION_SECONDS: envRetentionSeconds(60 * 60 * 24 * 30),
  ALERTS_RETENTION_SECONDS: envRetentionSeconds(60 * 60 * 24 * 180),
  // The hourly telemetry summary the reports read (`telemetry_hourly`). Kept as long as alerts by
  // default, so a report over a period older than the raw telemetry window still has numbers.
  TELEMETRY_ROLLUP_RETENTION_SECONDS: envRetentionSeconds(60 * 60 * 24 * 180),
  // Audit trail. Kept longer than telemetry/alerts by default — a security
  // record is worth more the older the incident it explains.
  AUDIT_RETENTION_SECONDS: envRetentionSeconds(60 * 60 * 24 * 365),
  MAX_HISTORY_POINTS: envInt(500),
  MONGO_BUFFER_LIMIT: envInt(2000),
  // Upper bound on one hot-path MongoDB write (latest snapshot / telemetry / alert upsert), ms.
  // The ingest queue is serial; without a bound a stalled server stalls every frame behind it and
  // the live view freezes. A write that times out is buffered / retried like any other failure.
  MONGO_WRITE_TIMEOUT_MS: envInt(2000),
  // How many mutations may wait in the store's serial ingest queue before
  // the oldest *sheddable* (i.e. MQTT telemetry) ones are dropped. Sized so that a
  // few seconds of a stalled MongoDB is absorbed rather than shed: at 1 Hz, 1000
  // entries is ~2.5 minutes of a six-vehicle fleet, or ~10 s of a 100-vehicle one.
  INGEST_QUEUE_LIMIT: envInt(1000, 1),
  // Ceiling on devices held in memory. Devices declared in vehicles.json are
  // exempt (the operator named them); this bounds what arrives from the broker.
  MAX_DEVICES: envInt(1000, 1),
  // Forget an *undeclared* device after this long without a single frame.
  // 0 disables eviction. A day is well past any live-monitoring interest, and the
  // device's history stays in MongoDB either way.
  DEVICE_RETENTION_SECONDS: envInt(60 * 60 * 24, 0),
  // How far a vehicle's own `stamp` may sit from the time its MQTT frame arrived before the
  // backend stops trusting it and uses the arrival time instead. Guards against a vehicle
  // whose clock is unset, drifting or reset after a reboot.
  DEVICE_CLOCK_TOLERANCE_SECONDS: envInt(60, 1),
  CONFIG_WATCH_USE_POLLING: envBool(false),
  CONFIG_WATCH_DEBOUNCE_MS: envInt(1000, 100),
  // Outbound sends: per-attempt timeout and attempts including the first. Channels and routing live
  // in notify.json. The timeout keeps one unresponsive robot from hanging the send task.
  NOTIFY_TIMEOUT_MS: envInt(5_000, 100),
  NOTIFY_MAX_ATTEMPTS: envInt(3, 1),
  // The business time zone: report day/hour boundaries, schedules and notify silence windows.
  // Splitting days in UTC would move messages after a UTC+8 midnight into "yesterday".
  REPORT_TIMEZONE: envTimeZone("Asia/Shanghai"),
  // Report / list query bounds: the widest window a report or history query may span (days), and
  // how long one aggregation may run before the database gives up on it (ms) — below the edge's
  // 180 s report timeout, so a runaway query stops instead of computing for nobody.
  REPORT_MAX_RANGE_DAYS: envInt(366),
  REPORT_QUERY_TIMEOUT_MS: envInt(150_000),
  AUTH_ENABLED: envBool(true),
  JWT_SECRET: envStr(""),
  JWT_ACCESS_TTL: envDuration("15m"),
  JWT_REFRESH_TTL: envDuration("7d"),
  // Refresh horizon for a kiosk account: a wall display stays logged in for months
  // without a human. Access tokens stay short (JWT_ACCESS_TTL) so revocation latency is unchanged;
  // this only lengthens the *refresh* horizon + the session row's expiry for kiosk users.
  KIOSK_REFRESH_TTL: envDuration("180d"),
  BCRYPT_ROUNDS: envInt(10),
  ADMIN_USERNAME: envStr("admin"),
  ADMIN_PASSWORD: envStr(""),
  COOKIE_SECURE: envBool(false),
  CORS_ORIGINS: z
    .string()
    .optional()
    .transform((value) =>
      (value ?? "http://127.0.0.1:5173,http://localhost:5173")
        .split(",")
        .map((origin) => origin.trim())
        .filter(Boolean),
    ),
  DEBUG_INGEST_ENABLED: envBool(false),
  // Number of reverse-proxy hops to trust for the client IP. 0 (the default)
  // means X-Forwarded-For is ignored: a directly exposed backend must not let a
  // client pick its own rate-limit bucket by forging that header. The shipped
  // compose puts one nginx in front and sets 1.
  TRUST_PROXY: envInt(0, 0),
  // Coarse per-IP limit for the whole /api surface, on top of the tighter
  // credential limit on /api/auth. Generous by design: the dashboard's live data
  // arrives over one WebSocket, so a legitimate session issues few REST calls.
  RATE_LIMIT_WINDOW_MS: envInt(60_000, 1_000),
  RATE_LIMIT_MAX: envInt(600, 1),
  // The tighter credential limit on /api/auth. Defaults are the values that used
  // to be hardcoded in app.ts; they are configurable because 50-per-15-minutes is
  // a judgement call about brute-force risk versus a shared-NAT office, and
  // because a test suite that logs in per case has no way to raise a constant.
  AUTH_RATE_LIMIT_WINDOW_MS: envInt(15 * 60_000, 1_000),
  AUTH_RATE_LIMIT_MAX: envInt(50, 1),
  // Token refresh has its own per-IP bucket over the same window: no password is involved, but a
  // full page load refreshes once, so it needs room for an operator reloading through a shift
  // without spending the login attempts above.
  AUTH_REFRESH_RATE_LIMIT_MAX: envInt(300, 1),
  // Account-level login lockout, orthogonal to the per-IP AUTH_RATE_LIMIT above:
  // after this many consecutive failures a single account is locked for AUTH_LOCK_WINDOW_MS,
  // which stops it being brute-forced from a rotating set of source addresses (the per-IP
  // limiter only bounds one address). The window is long enough to make guessing impractical
  // and short enough that a genuine typo-locked operator recovers without a support ticket.
  AUTH_LOCK_THRESHOLD: envInt(5, 1),
  AUTH_LOCK_WINDOW_MS: envInt(15 * 60_000, 1_000),
});

/**
 * Validate a raw environment into the typed app config. Throws a ZodError with
 * per-field issues on malformed values. Exported for unit testing without the
 * module-level fail-fast side effect.
 */
export const parseConfig = (env: NodeJS.ProcessEnv) => {
  const e = configSchema.parse(env);
  return {
    port: e.PORT,
    nodeEnv: e.NODE_ENV,
    logLevel: e.LOG_LEVEL,
    metricsEnabled: e.METRICS_ENABLED,
    fleetName: e.FLEET_NAME,
    topicPattern: e.MQTT_TOPIC_PATTERN,
    mqttUrl: e.MQTT_URL,
    mqttUsername: e.MQTT_USERNAME,
    mqttPassword: e.MQTT_PASSWORD,
    mqttCaFile: e.MQTT_CA_FILE,
    mqttTlsRejectUnauthorized: e.MQTT_TLS_REJECT_UNAUTHORIZED,
    mqttClientId: e.MQTT_CLIENT_ID,
    mongoUri: e.MONGO_URI,
    mongoDbName: e.MONGO_DB_NAME,
    seedFile: e.SEED_FILE,
    offlineAfterSeconds: e.OFFLINE_AFTER_SECONDS,
    telemetryRetentionSeconds: e.TELEMETRY_RETENTION_SECONDS,
    alertsRetentionSeconds: e.ALERTS_RETENTION_SECONDS,
    telemetryRollupRetentionSeconds: e.TELEMETRY_ROLLUP_RETENTION_SECONDS,
    auditRetentionSeconds: e.AUDIT_RETENTION_SECONDS,
    maxHistoryPoints: e.MAX_HISTORY_POINTS,
    mongoBufferLimit: e.MONGO_BUFFER_LIMIT,
    mongoWriteTimeoutMs: e.MONGO_WRITE_TIMEOUT_MS,
    ingestQueueLimit: e.INGEST_QUEUE_LIMIT,
    maxDevices: e.MAX_DEVICES,
    deviceRetentionSeconds: e.DEVICE_RETENTION_SECONDS,
    deviceClockToleranceSeconds: e.DEVICE_CLOCK_TOLERANCE_SECONDS,
    configRootPath: resolveConfigRootPath(),
    configWatchUsePolling: e.CONFIG_WATCH_USE_POLLING,
    configWatchDebounceMs: e.CONFIG_WATCH_DEBOUNCE_MS,
    notifyTimeoutMs: e.NOTIFY_TIMEOUT_MS,
    notifyMaxAttempts: e.NOTIFY_MAX_ATTEMPTS,
    reportTimezone: e.REPORT_TIMEZONE,
    reportMaxRangeDays: e.REPORT_MAX_RANGE_DAYS,
    reportQueryTimeoutMs: e.REPORT_QUERY_TIMEOUT_MS,
    authEnabled: e.AUTH_ENABLED,
    jwtSecret: e.JWT_SECRET,
    jwtAccessTtl: e.JWT_ACCESS_TTL,
    jwtRefreshTtl: e.JWT_REFRESH_TTL,
    kioskRefreshTtl: e.KIOSK_REFRESH_TTL,
    bcryptRounds: e.BCRYPT_ROUNDS,
    adminUsername: e.ADMIN_USERNAME,
    adminPassword: e.ADMIN_PASSWORD,
    cookieSecure: e.COOKIE_SECURE,
    corsOrigins: e.CORS_ORIGINS,
    debugIngestEnabled: e.DEBUG_INGEST_ENABLED,
    trustProxy: e.TRUST_PROXY,
    rateLimitWindowMs: e.RATE_LIMIT_WINDOW_MS,
    rateLimitMax: e.RATE_LIMIT_MAX,
    authRateLimitWindowMs: e.AUTH_RATE_LIMIT_WINDOW_MS,
    authRateLimitMax: e.AUTH_RATE_LIMIT_MAX,
    authRefreshRateLimitMax: e.AUTH_REFRESH_RATE_LIMIT_MAX,
    authLockThreshold: e.AUTH_LOCK_THRESHOLD,
    authLockWindowMs: e.AUTH_LOCK_WINDOW_MS,
  };
};

export type AppConfig = ReturnType<typeof parseConfig>;

loadLocalEnvFiles();

const loadConfig = (): AppConfig => {
  try {
    return parseConfig(process.env);
  } catch (error) {
    const detail =
      error instanceof z.ZodError
        ? error.issues
            .map((issue) => `  ${issue.path.join(".") || "(env)"}: ${issue.message}`)
            .join("\n")
        : String(error);
    console.error(`[config] Invalid environment configuration:\n${detail}`);
    process.exit(1);
  }
};

export const config = loadConfig();

export const runtimePaths = {
  fleetFilePath: path.join(config.configRootPath, "fleet.json"),
  vehiclesFilePath: path.join(config.configRootPath, "vehicles.json"),
  formationsFilePath: path.join(config.configRootPath, "formations.json"),
  scenesFilePath: path.join(config.configRootPath, "scenes.json"),
  rulesFilePath: path.join(config.configRootPath, "rules.json"),
  codebookFilePath: path.join(config.configRootPath, "codebook.json"),
  notifyFilePath: path.join(config.configRootPath, "notify.json"),
  reportsFilePath: path.join(config.configRootPath, "reports.json"),
  sceneMapsPath: path.join(config.configRootPath, "scene-maps"),
};
