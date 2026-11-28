import { describe, expect, it } from "vitest";
import { ZodError } from "zod";
import { parseConfig } from "../src/config";

describe("parseConfig", () => {
  it("applies documented defaults when env is empty", () => {
    const c = parseConfig({});
    expect(c.port).toBe(3000);
    expect(c.nodeEnv).toBe("development");
    expect(c.logLevel).toBe("info");
    expect(c.metricsEnabled).toBe(true);
    expect(c.authEnabled).toBe(true);
    expect(c.offlineAfterSeconds).toBe(60);
    expect(c.corsOrigins).toEqual(["http://127.0.0.1:5173", "http://localhost:5173"]);
    expect(c.mqttClientId).toMatch(/^fleet-dashboard-/);
  });

  it("parses explicit values", () => {
    const c = parseConfig({
      PORT: "8080",
      AUTH_ENABLED: "false",
      METRICS_ENABLED: "0",
      CORS_ORIGINS: "https://a.example, https://b.example ,",
      MAX_HISTORY_POINTS: "250",
    });
    expect(c.port).toBe(8080);
    expect(c.authEnabled).toBe(false);
    expect(c.metricsEnabled).toBe(false);
    expect(c.corsOrigins).toEqual(["https://a.example", "https://b.example"]);
    expect(c.maxHistoryPoints).toBe(250);
  });

  it("clamps the config-watch debounce to a 100ms floor", () => {
    expect(parseConfig({ CONFIG_WATCH_DEBOUNCE_MS: "10" }).configWatchDebounceMs).toBe(100);
    expect(parseConfig({ CONFIG_WATCH_DEBOUNCE_MS: "2000" }).configWatchDebounceMs).toBe(2000);
  });

  it("fails fast on a non-numeric number field", () => {
    expect(() => parseConfig({ PORT: "not-a-number" })).toThrow(ZodError);
  });

  it("fails fast on an unrecognized boolean field", () => {
    expect(() => parseConfig({ METRICS_ENABLED: "maybe" })).toThrow(ZodError);
  });

  it("fails fast on a retention period that is zero, negative or fractional", () => {
    for (const key of [
      "TELEMETRY_RETENTION_SECONDS",
      "ALERTS_RETENTION_SECONDS",
      "TELEMETRY_ROLLUP_RETENTION_SECONDS",
      "AUDIT_RETENTION_SECONDS",
    ]) {
      for (const value of ["0", "-60", "1.5"]) {
        expect(() => parseConfig({ [key]: value }), `${key}=${value}`).toThrow(ZodError);
      }
    }
    expect(parseConfig({ ALERTS_RETENTION_SECONDS: "86400" }).alertsRetentionSeconds).toBe(86400);
    // A zero that means "off" elsewhere is still accepted there.
    expect(parseConfig({ DEVICE_RETENTION_SECONDS: "0" }).deviceRetentionSeconds).toBe(0);
  });

  it("fails fast on a topic pattern the subscription cannot extract an id from", () => {
    expect(() => parseConfig({ MQTT_TOPIC_PATTERN: "/fleet/+/vehicle_info" })).toThrow(ZodError);
    expect(() => parseConfig({ MQTT_TOPIC_PATTERN: "/fleet/telemetry/{deviceId}" })).toThrow(
      ZodError,
    );
    expect(parseConfig({ MQTT_TOPIC_PATTERN: "/org/{deviceId}/vehicle_info" }).topicPattern).toBe(
      "/org/{deviceId}/vehicle_info",
    );
  });
});

describe("time zone and token lifetimes are checked at startup", () => {
  it("refuses an unknown REPORT_TIMEZONE instead of failing every report later", () => {
    expect(() => parseConfig({ REPORT_TIMEZONE: "Asia/Beijing" })).toThrow(ZodError);
    expect(parseConfig({ REPORT_TIMEZONE: "Europe/Berlin" }).reportTimezone).toBe("Europe/Berlin");
  });

  it("accepts only the duration form the cookies and sessions are timed by", () => {
    for (const value of ["1.5h", "2 days", "90", "0d"]) {
      expect(() => parseConfig({ JWT_REFRESH_TTL: value }), value).toThrow(ZodError);
      expect(() => parseConfig({ KIOSK_REFRESH_TTL: value }), value).toThrow(ZodError);
    }
    expect(() => parseConfig({ JWT_ACCESS_TTL: "30m", KIOSK_REFRESH_TTL: "90d" })).not.toThrow();
  });
});
