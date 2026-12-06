/**
 * Scheduled report polling with reports.json timing and no cron dependency. A due schedule
 * is past its local send time and not handled today; exact-minute matching would miss jitter.
 * Timing state is in-memory: first sight of an already-past time skips rather than backfills,
 * preventing restart duplicates at the cost of a possible missed report near restart.
 * Missing configuration means no schedules. SMTP credentials come from smtpEnv; missing
 * endpoints or resolved recipients are logged and skipped, never fabricated as success.
 */

import type {
  AlertStatsReport,
  AvailabilityReport,
  NotifyConfig,
  ReportRangePreset,
  ReportScheduleConfig,
} from "@navfleet/shared";
import { resolveRecipients } from "../notify/recipients";
import { buildReportEmail } from "./reportEmail";
import { sendEmail, type EmailMessage } from "../notify/email";
import type { AttemptOutcome } from "../notify/retry";
import { moduleLogger } from "../logger";
import { localParts } from "../localTime";

const logger = moduleLogger("reports-scheduler");

export interface ReportSchedulerDeps {
  /**
   * Effective schedules from configRegistry.getReportsConfig().
   */
  getSchedules: () => readonly ReportScheduleConfig[];
  /**
   * Recipient groups from notify.json, distinct from RBAC membership groups.
   */
  getNotifyGroups: () => NotifyConfig["groups"];
  aggregateAlertStats: (range: { from: string; to: string }) => Promise<AlertStatsReport>;
  aggregateAvailability: (params: {
    from: string;
    to: string;
    bucket: "hour" | "day";
  }) => Promise<AvailabilityReport>;
  resolveUserEmail: (username: string) => Promise<string | null>;
  /**
   * Device name resolver from the live fleet snapshot.
   */
  nameOf: (deviceId: string) => string;
  /**
   * Environment-name to SMTP-value resolver; defaults to process.env.
   */
  readSmtpUrl?: (envName: string) => string | undefined;
  /**
   * IANA time zone for calendar days and send times.
   */
  timezone: string;
  maxAttempts: number;
  timeoutMs: number;
  /**
   * Injectable millisecond clock, defaulting to Date.now.
   */
  now?: () => number;
  /**
   * Injectable sender so tests never contact SMTP.
   */
  sendEmailImpl?: (
    smtpUrl: string,
    message: EmailMessage,
    options: { maxAttempts: number; timeoutMs: number },
  ) => Promise<AttemptOutcome>;
}

const RANGE_HOURS: Record<ReportRangePreset, number> = {
  "24h": 24,
  "7d": 24 * 7,
  "30d": 24 * 30,
};

export class ReportScheduler {
  private readonly deps: ReportSchedulerDeps;
  private readonly clock: () => number;
  private readonly readSmtpUrl: (envName: string) => string | undefined;
  /**
   * Schedule id to last handled local day, including a skipped past time at first sight.
   */
  private readonly lastFired = new Map<string, string>();
  /**
   * Remember time/weekday per schedule. New timing, creation or re-enabling does not
   * backfill an already-past send time on first sight.
   */
  private readonly seenTiming = new Map<string, string>();

  constructor(deps: ReportSchedulerDeps) {
    this.deps = deps;
    this.clock = deps.now ?? (() => Date.now());
    this.readSmtpUrl = deps.readSmtpUrl ?? ((name) => process.env[name]);
  }

  /**
   * Called on each poll (index.ts, ~60s). Fires every schedule that is now due. Synchronous: the
   * per-schedule generate+send is dispatched fire-and-forget via {@link fire}, so a slow SMTP
   * never holds up the tick or the schedules behind it.
   */
  tick(): void {
    const nowMs = this.clock();
    const schedules = this.deps.getSchedules();
    for (const schedule of schedules) {
      if (!schedule.enabled) {
        // Re-enabling one later in the day counts as first sight too.
        this.seenTiming.delete(schedule.id);
        continue;
      }
      const timing = `${schedule.time}|${schedule.weekday ?? ""}`;
      const firstSight = this.seenTiming.get(schedule.id) !== timing;
      this.seenTiming.set(schedule.id, timing);
      const local = localParts(nowMs, this.deps.timezone);
      // Weekly schedules only run on the configured weekday; daily ones have no restriction.
      if (typeof schedule.weekday === "number" && schedule.weekday !== local.weekday) {
        continue;
      }
      // Past the local send time and not yet handled on this local date.
      const due = local.hm >= schedule.time && this.lastFired.get(schedule.id) !== local.date;
      if (!due) continue;

      // On first sight, mark an already-past time handled without sending,
      // so creating a morning schedule in the afternoon does not send an unexpected catch-up.
      if (firstSight) {
        this.lastFired.set(schedule.id, local.date);
        continue;
      }
      // Reserve the day before asynchronous generation/send to prevent duplicate ticks.
      this.lastFired.set(schedule.id, local.date);
      void this.fire(schedule, nowMs);
    }
  }

  /** Generate + send one schedule's report. Never throws (a bad schedule must not kill the loop). */
  private async fire(schedule: ReportScheduleConfig, nowMs: number): Promise<void> {
    try {
      const recipients = await resolveRecipients(
        { recipients: schedule.recipients, groups: schedule.groups },
        this.deps.getNotifyGroups(),
        this.deps.resolveUserEmail,
      );
      if (recipients.length === 0) {
        logger.warn({ schedule: schedule.id }, "定时报表无收件人，跳过（不发）");
        return;
      }
      const smtpUrl = this.readSmtpUrl(schedule.smtpEnv);
      if (!smtpUrl) {
        logger.warn(
          { schedule: schedule.id, smtpEnv: schedule.smtpEnv },
          "定时报表 SMTP 环境变量未配置，跳过（不发）",
        );
        return;
      }

      const to = new Date(nowMs).toISOString();
      const from = new Date(nowMs - RANGE_HOURS[schedule.range] * 3_600_000).toISOString();
      const [availability, alertStats] = await Promise.all([
        this.deps.aggregateAvailability({ from, to, bucket: "day" }),
        this.deps.aggregateAlertStats({ from, to }),
      ]);

      const content = buildReportEmail({
        scheduleId: schedule.id,
        range: schedule.range,
        generatedAt: to,
        timeZone: this.deps.timezone,
        availability,
        alertStats,
        nameOf: this.deps.nameOf,
      });

      const message: EmailMessage = {
        from: schedule.from,
        to: recipients,
        subject: content.subject,
        text: content.text,
        html: content.html,
        attachments: content.attachments,
      };
      const send = this.deps.sendEmailImpl ?? sendEmail;
      const outcome = await send(smtpUrl, message, {
        maxAttempts: this.deps.maxAttempts,
        timeoutMs: this.deps.timeoutMs,
      });
      if (outcome.ok) {
        logger.info(
          { schedule: schedule.id, recipients: recipients.length, attempts: outcome.attempts },
          "定时报表已发送",
        );
      } else {
        logger.warn(
          { schedule: schedule.id, attempts: outcome.attempts, err: outcome.error },
          "定时报表发送失败",
        );
      }
    } catch (error) {
      logger.warn({ schedule: schedule.id, err: error }, "定时报表生成/发送异常");
    }
  }
}
