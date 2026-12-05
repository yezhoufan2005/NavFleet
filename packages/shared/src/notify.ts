/**
 * Shared outbound-notification contracts: configuration, redacted channel views and send records.
 * Routing, body construction, retries and delivery stay in `backend/src/notify/` because they
 * require server-only I/O. The default has no channels and sends nothing.
 * Endpoint URLs and SMTP connection strings can contain secrets, so config stores only `urlEnv`
 * names. The backend resolves their values at send time; secrets must not enter the hot-reloaded
 * config directory or the console's redacted channel view.
 */

import { SEVERITIES } from "./severity";
import type { Severity } from "./index";
import type { RuleScope } from "./alertRules";

/** HTTP channels POST JSON through fetch; email uses SMTP through nodemailer. */
export type NotifyChannelType = "webhook" | "wecom" | "dingtalk" | "email";

/** Closed channel catalog for validation and UI iteration, in display order. */
export const NOTIFY_CHANNEL_TYPES: readonly NotifyChannelType[] = [
  "webhook",
  "wecom",
  "dingtalk",
  "email",
];

/** Shared severity catalog for channel subscription defaults and validation. */
export const NOTIFY_SEVERITIES: readonly Severity[] = SEVERITIES;

/**
 * Email recipients are literal addresses or username references resolved by the backend;
 * users without email addresses are skipped. HTTP channels use endpoint URLs instead.
 */
export interface NotifyRecipient {
  email?: string;
  user?: string;
}

/**
 * Silence in the deployment timezone: matching messages neither send nor create a send record.
 * Days are Sunday=0 through Saturday=6; missing/empty means every day. `to <= from` spans
 * midnight, so 22:00–06:00 covers the overnight period.
 */
export interface NotifySilenceWindow {
  days?: number[];
  from: string;
  to: string;
}

/**
 * Escalate a still-active, unhandled critical message after `afterSeconds` to `channelId`.
 * Claiming or ignoring pauses escalation; returning to unhandled restarts the full delay.
 * Clearing cancels it. Lower severities do not escalate.
 */
export interface NotifyEscalation {
  afterSeconds: number;
  channelId: string;
}

/**
 * One channel in notify.json. Scope matches rule scopes; missing/empty means the whole fleet.
 * Email recipients can be inline or reference named groups; SMTP secrets still use `urlEnv`.
 * Digest buffers selected severities, but critical is always immediate. Re-notification suppresses
 * repeat sends per event/channel. Missing policy knobs leave delivery immediate and unrestricted
 * by those policies; no configured channels still means no outbound sends.
 */
export interface NotifyChannelConfig {
  /** Deployment-unique ID links configuration, send records and the redacted view. */
  id: string;
  type: NotifyChannelType;
  /** Disabled channels neither send nor create send records. */
  enabled: boolean;
  /**
   * Environment variable name, never the endpoint/SMTP value. An unset or empty value leaves
   * the channel unconfigured: skipped without a failed-send record, visible as `configured: false`.
   */
  urlEnv: string;
  /** Parsed subscriptions; an explicit empty array opts out of every severity. */
  severities: Severity[];
  /** Missing/empty scope includes the whole fleet. */
  scope?: RuleScope;
  /** Email sender address, not a credential. */
  from?: string;
  /** Inline email recipients. */
  recipients?: NotifyRecipient[];
  /** Named recipient groups from `NotifyConfig.groups`. */
  groups?: string[];
  /** Digest window in seconds; missing/zero sends immediately. */
  digestSeconds?: number;
  /** Defaults to non-critical severities; critical is always immediate. */
  digestSeverities?: Severity[];
  /** Repeat-send suppression window; missing/zero disables suppression. */
  renotifySeconds?: number;
  /** Matching windows silence this channel. */
  silenceWindows?: NotifySilenceWindow[];
  /** Critical-message escalation policy. */
  escalation?: NotifyEscalation;
}

export interface NotifyConfig {
  channels: NotifyChannelConfig[];
  /** Named email recipient lists shared by channels and scheduled reports. */
  groups?: Record<string, NotifyRecipient[]>;
}

/** No channels is the zero-configuration, no-send boundary. */
export const DEFAULT_NOTIFY_CONFIG: NotifyConfig = { channels: [] };

/**
 * Delivery outcome after the retry policy: HTTP or SMTP success, or exhausted failure.
 * An unconfigured channel is configuration state, not a send attempt, and creates no record.
 * Historical simulation can also persist explicitly simulated send outcomes without delivery.
 */
export type NotifySendStatus = "sent" | "failed";

/** One notify_log row, shown by the outbound log and observability surfaces. */
export interface NotifySendRecord {
  /** ISO-8601 send time. */
  ts: string;
  /** `${deviceId}:${alertId}`, matching `StoredAlert.eventKey` for linking back to the message. */
  eventKey: string;
  channelId: string;
  channelType: NotifyChannelType;
  deviceId: string;
  alertId: string;
  severity: string;
  title: string;
  status: NotifySendStatus;
  /** Last HTTP response status; null without an HTTP response, including SMTP delivery. */
  httpStatus: number | null;
  /** Attempts including retries. */
  attempts: number;
  /** Last attempt duration in milliseconds, or null when absent. */
  latencyMs: number | null;
  /** Failure summary; null on success. */
  error: string | null;
}

/**
 * Redacted effective-channel view: replaces `urlEnv` with `configured` and never includes
 * the endpoint value. Operators can inspect readiness without seeing a secret-bearing URL.
 */
export interface NotifyChannelView {
  id: string;
  type: NotifyChannelType;
  enabled: boolean;
  severities: Severity[];
  scope?: RuleScope;
  /** Whether the endpoint variable contains a non-empty value. */
  configured: boolean;
}
