import http from "node:http";
import { config } from "./config";
import { logger } from "./logger";
import { auditProductionConfig } from "./startupChecks";
import { createRuntimeState } from "./runtimeState";
import { ConfigRegistry } from "./configRegistry";
import { Persistence } from "./persistence";
import { DashboardStore } from "./store";
import { AuthService } from "./auth/service";
import { RbacService } from "./rbac/service";
import { AuditService } from "./audit/service";
import { NotifyService, type AlertCreatedEvent } from "./notify/service";
import { ReportScheduler } from "./reports/scheduler";
import { buildTopicScheme } from "./topics";
import { createApp } from "./app";
import { createWebSocketBridge } from "./websocket";
import { connectMqtt } from "./mqtt";
import type { AlertDispositionPayload } from "@navfleet/shared";
import type { SocketEvent } from "./types";

// Composition root: build the dependency graph, wire HTTP + WebSocket + MQTT,
// then own the process lifecycle (startup, config hot-reload, graceful shutdown).
const state = createRuntimeState();
const persistence = new Persistence();
const configRegistry = new ConfigRegistry();
const store = new DashboardStore(persistence, configRegistry);
const authService = new AuthService(persistence);
const rbacService = new RbacService(persistence);
rbacService.setUserLookup(
  async (username) => (await authService.findByUsername(username)) !== null,
);
const auditService = new AuditService(persistence);
const resolveUserEmail = (username: string) => authService.recipientEmail(username);
const notifyService = new NotifyService({
  persistence,
  getNotifyConfig: () => configRegistry.getNotifyConfig(),
  resolveDevice: (deviceId) => store.getDevice(deviceId),
  resolveUserEmail,
  maxAttempts: config.notifyMaxAttempts,
  timeoutMs: config.notifyTimeoutMs,
  timezone: config.reportTimezone,
});
// Scheduled email reports. Reuses the report aggregation (via the store) and notify's email
// send + recipient resolution; driven by a ~60s poll below (no cron dependency). Zero schedules in
// reports.json ⇒ nothing is ever sent (the same zero-config red line as notify).
const reportScheduler = new ReportScheduler({
  getSchedules: () => configRegistry.getReportsConfig().schedules,
  getNotifyGroups: () => configRegistry.getNotifyConfig().groups,
  aggregateAlertStats: (range) => store.getAlertStats(range),
  aggregateAvailability: (params) => store.getAvailabilityReport(params),
  resolveUserEmail,
  nameOf: (deviceId) => store.getDevice(deviceId)?.deviceName || deviceId,
  timezone: config.reportTimezone,
  maxAttempts: config.notifyMaxAttempts,
  timeoutMs: config.notifyTimeoutMs,
});
const topicScheme = buildTopicScheme(config.topicPattern);

// Outbound notifications. A SECOND listener on the store's event bus, alongside
// the WebSocket bridge below — it taps `alert.created` (emitted once when an alert id first
// appears) and dispatches fire-and-forget. Un-awaited on purpose: `alert.created` fires inside
// the store's serial ingest queue, so awaiting a slow webhook here would stall all ingest;
// `dispatch` contains its own failures and never rejects. Escalation follows the message's
// disposition: a claim or ignore pauses it, a release or un-ignore restarts it, a clear ends it.
store.on("event", (event: SocketEvent) => {
  if (event.type === "alert.created") {
    void notifyService.dispatch(event.payload as AlertCreatedEvent);
  } else if (event.type === "alert.disposition") {
    const payload = event.payload as AlertDispositionPayload;
    const eventKey = `${payload.deviceId}:${payload.alertId}`;
    if (payload.disposition === "unhandled") notifyService.onAlertReopened(eventKey);
    else notifyService.onAlertAttended(eventKey);
  } else if (event.type === "alert.cleared") {
    const payload = event.payload as { deviceId: string; alertId: string };
    notifyService.onAlertResolved(`${payload.deviceId}:${payload.alertId}`);
  }
});

let wsClientCount = (): number => 0;
let wsSlowBroadcasts = (): number => 0;
const app = createApp({
  store,
  persistence,
  authService,
  rbacService,
  auditService,
  notifyService,
  config,
  state,
  wsClientCount: () => wsClientCount(),
  wsSlowBroadcasts: () => wsSlowBroadcasts(),
  collectDefaultMetrics: true,
});

const server = http.createServer(app);
const wsBridge = createWebSocketBridge(
  server,
  store,
  config,
  (username) => authService.findByUsername(username),
  (username, sessionId) => authService.isSessionActive(username, sessionId),
);
// A revoked session closes its open sockets now, not at the bridge's next periodic check.
authService.onSessionsInvalidated(() => void wsBridge.revalidate());
wsClientCount = wsBridge.clientCount;
wsSlowBroadcasts = wsBridge.slowBroadcastCount;

let shuttingDown = false;
/**
 * Kept so shutdown can end it. `connectMqtt` has always returned the client and the
 * return value was discarded here, so SIGTERM left the subscription open: the broker
 * kept delivering into a process that was closing its database.
 */
let mqttClient: ReturnType<typeof connectMqtt> | null = null;
/** The offline sweep, so it stops firing into a store that is being drained. */
let offlineSweep: NodeJS.Timeout | null = null;
/** The notification digest-flush poll, stopped on shutdown. */
let digestFlush: NodeJS.Timeout | null = null;
/** The scheduled-report poll, stopped on shutdown. */
let reportPoll: NodeJS.Timeout | null = null;
/** The write-behind buffer retry, stopped on shutdown (declared here so shutdown can clear it). */
let bufferFlush: NodeJS.Timeout | null = null;
let telemetryRollup: NodeJS.Timeout | null = null;

const shutdown = async (signal: string): Promise<void> => {
  if (shuttingDown) {
    return;
  }

  shuttingDown = true;
  logger.info({ signal }, "Shutting down fleet backend");
  const forceExitTimer = setTimeout(() => {
    logger.warn({ signal }, "Forcing fleet backend shutdown");
    process.exit(process.exitCode || 0);
  }, 5_000);
  forceExitTimer.unref();

  // The order below is the point of this sequence: stop what is coming *in* (HTTP, WebSocket,
  // MQTT, timers), let what is already in flight finish, then get it on disk, and only then close
  // the database it needs. A request accepted after MongoDB closed would fall back to the
  // in-memory stores and answer 200 for a change that is then lost.
  const httpClosed = new Promise<Error | undefined>((resolve) => {
    server.close((error) => resolve(error));
  });
  server.closeIdleConnections();
  wsBridge.close();
  if (offlineSweep) {
    clearInterval(offlineSweep);
    offlineSweep = null;
  }

  if (digestFlush) {
    clearInterval(digestFlush);
    digestFlush = null;
  }
  if (reportPoll) {
    clearInterval(reportPoll);
    reportPoll = null;
  }
  if (telemetryRollup) {
    clearInterval(telemetryRollup);
    telemetryRollup = null;
  }
  if (bufferFlush) {
    clearInterval(bufferFlush);
    bufferFlush = null;
  }
  // Cancel any pending escalation timers so they cannot fire into a closing process.
  notifyService.dispose();

  if (mqttClient) {
    try {
      await mqttClient.endAsync(false);
    } catch (error) {
      logger.warn({ err: error, signal }, "Failed to end the MQTT client cleanly");
    }
    mqttClient = null;
  }

  try {
    await configRegistry.closeWatcher();
  } catch (error) {
    logger.warn({ err: error, signal }, "Failed to stop config watcher cleanly");
  }

  try {
    await store.drain();
  } catch (error) {
    logger.warn({ err: error, signal }, "Failed to drain in-flight ingests");
  }

  // Buffered digests go out now, with the store drained (nothing more will join them) and MongoDB
  // still open for their send records. A digest's alerts do not fire again after a restart, so a
  // buffer left here was never sent at all.
  try {
    await notifyService.flushDigests(true);
  } catch (error) {
    logger.warn({ err: error, signal }, "Failed to flush notification digests");
  }

  try {
    await persistence.flushTelemetry();
    const { pending, dropped } = persistence.telemetryBufferStats();
    if (pending || dropped) {
      logger.warn({ signal, pending, dropped }, "Telemetry left unwritten at shutdown");
    }
  } catch (error) {
    logger.warn({ err: error, signal }, "Failed to flush buffered telemetry");
  }

  // Requests that were already running finish before the database they write to goes away.
  const httpError = await httpClosed;

  try {
    // Also cancels any pending MongoDB reconnect attempt.
    await persistence.close();
  } catch (error) {
    logger.warn({ err: error, signal }, "Failed to close MongoDB cleanly");
  }

  clearTimeout(forceExitTimer);
  if (httpError) {
    logger.error({ err: httpError, signal }, "HTTP server shutdown failed");
    process.exit(1);
    return;
  }
  logger.info({ signal }, "Fleet backend stopped");
  process.exit(process.exitCode || 0);
};

const start = async (): Promise<void> => {
  // Refuse an unsafe production configuration before anything starts listening.
  const issues = auditProductionConfig(config);
  for (const issue of issues) {
    logger[issue.level === "fatal" ? "fatal" : "warn"]({ setting: issue.setting }, issue.message);
  }
  if (issues.some((issue) => issue.level === "fatal")) {
    logger.fatal("Refusing to start with an unsafe production configuration");
    process.exit(1);
  }

  await store.initialize();

  // Refuse to start on a migration that errored: `store.initialize()` connects MongoDB, and
  // a failed migration there means the schema is half-applied. Serving it would be worse than
  // not starting. A plain "MongoDB unreachable" is not this — that stays a degraded, retrying
  // in-memory run, unchanged.
  if (persistence.migrationError) {
    logger.fatal(
      { err: persistence.migrationError, version: persistence.migrationError.version },
      "Schema migration failed; refusing to start",
    );
    process.exit(1);
  }

  await authService.initialize();
  // Load the RBAC state (custom roles + user groups) into the service cache once Mongo is up, so
  // the per-request capability resolver runs from memory. Empty on a fresh or Mongo-less run.
  await rbacService.init();
  state.storeReady = true;
  try {
    configRegistry.startWatching(async () => {
      await store.reloadConfig();
      wsBridge.broadcast({
        type: "fleet.snapshot",
        payload: store.snapshot(),
      });
    });
  } catch (error) {
    logger.error({ err: error }, "Failed to start config watcher");
  }
  mqttClient = connectMqtt({ store, topicScheme, config, state });
  offlineSweep = setInterval(() => {
    store.evaluateOfflineDevices().catch((error) => {
      logger.error({ err: error }, "Offline evaluation failed");
    });
  }, 15_000);
  offlineSweep.unref();

  // Flush ripe notification digests. This poll interval is the digest granularity:
  // a channel's `digestSeconds` is honoured to within one tick. Fire-and-forget; contained inside.
  digestFlush = setInterval(() => {
    notifyService.flushDigests().catch((error) => {
      logger.error({ err: error }, "Notify digest flush failed");
    });
  }, 15_000);
  digestFlush.unref();

  // Fire due scheduled reports. A 60s poll, not cron: due-ness is "past the local
  // send time and not yet sent today", which is immune to a tick landing a minute late. The first
  // tick marks any already-past times as handled without sending, so a restart never re-sends.
  reportPoll = setInterval(() => {
    try {
      reportScheduler.tick();
    } catch (error) {
      logger.error({ err: error }, "Scheduled report tick failed");
    }
  }, 60_000);
  reportPoll.unref();
  try {
    reportScheduler.tick();
  } catch (error) {
    logger.error({ err: error }, "Scheduled report tick failed");
  }

  // Retry the write-behind buffer on a timer. The write path only flushed *after a
  // successful write*, which never arrives while MongoDB is down — so a reconnect used to
  // sit on a full buffer until the next vehicle happened to report.
  bufferFlush = setInterval(() => {
    persistence.flushTelemetry().catch((error) => {
      logger.warn({ err: error }, "Scheduled telemetry flush failed");
    });
  }, 10_000);
  bufferFlush.unref();

  // Summarise closed telemetry hours for the reports (see reports/telemetryRollup). Each tick
  // works through what is pending within a time budget, so a backlog — first start on a database
  // that already holds weeks of frames — drains over a few minutes without blocking anything.
  const rollTelemetry = (): void => {
    store.rollupTelemetry().catch((error) => {
      logger.warn({ err: error }, "Telemetry rollup failed");
    });
  };
  telemetryRollup = setInterval(rollTelemetry, 60_000);
  telemetryRollup.unref();
  rollTelemetry();

  server.listen(config.port, () => {
    logger.info({ port: config.port }, "Fleet backend listening");
  });
};

["SIGINT", "SIGTERM"].forEach((signal) => {
  process.on(signal, () => {
    void shutdown(signal);
  });
});

// Last-resort safety nets: log instead of crashing on a stray rejection, and
// shut down cleanly on a truly unexpected exception.
process.on("unhandledRejection", (reason) => {
  logger.error({ err: reason }, "Unhandled promise rejection");
});
process.on("uncaughtException", (error) => {
  logger.fatal({ err: error }, "Uncaught exception; shutting down");
  void shutdown("uncaughtException");
});

// A failed start exits like a failed migration does. Left to the unhandled-rejection
// net below, it would only log, and the process would stay up without listening.
start().catch((error: unknown) => {
  logger.fatal({ err: error }, "Startup failed; exiting");
  process.exit(1);
});
