/**
 * Pure scheduled-report content builder: no database, clock lookup or sending.
 * Keep HTML escaping, duration-weighted online summary, sample-weighted charge and CSV escaping
 * testable independently of the scheduler. The CSV uses the same shared builder as console export.
 */

import { buildAvailabilityCsv, REPORT_RANGE_LABELS, summarizeAvailability } from "@navfleet/shared";
import type { AlertStatsReport, AvailabilityReport, ReportRangePreset } from "@navfleet/shared";
import { formatInstantInZone } from "../localTime";
import type { EmailAttachment } from "../notify/email";

/**
 * Resolve device names from ids; callers fall back to id when no live name is known.
 */
export type DeviceNameOf = (deviceId: string) => string;

export interface ReportEmailInput {
  scheduleId: string;
  range: ReportRangePreset;
  /**
   * Caller-supplied generation timestamp for deterministic rendering.
   */
  generatedAt: string;
  /**
   * Deployment IANA time zone, shared with aggregation. Localize subject/file dates and
   * the report cutoff together so UTC text does not suggest a different reporting day.
   */
  timeZone: string;
  availability: AvailabilityReport;
  alertStats: AlertStatsReport;
  nameOf: DeviceNameOf;
}

export interface ReportEmailContent {
  subject: string;
  text: string;
  html: string;
  attachments: EmailAttachment[];
}

/**
 * Escape configurable text before embedding it in HTML email.
 */
const escapeHtml = (value: string): string =>
  value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

const pct = (ratio: number | null): string =>
  ratio === null ? "--" : `${(ratio * 100).toFixed(1)}%`;

/**
 * Generation day in the explicit time zone, formatted as an ISO-style calendar date.
 */
const formatDayInZone = (at: Date, timeZone: string): string =>
  new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(at);

/**
 * HTML summary and CSV details with a plain-text fallback. Even an unavailable-history
 * report explains the limitation instead of implying zero activity; the scheduler decides
 * whether configuration and recipients permit sending.
 */
export const buildReportEmail = (input: ReportEmailInput): ReportEmailContent => {
  const { range, generatedAt, timeZone, availability, alertStats, nameOf } = input;
  const rangeLabel = REPORT_RANGE_LABELS[range];
  const generatedAtDate = new Date(generatedAt);
  const day = formatDayInZone(generatedAtDate, timeZone);
  const generatedAtLabel = formatInstantInZone(generatedAtDate, timeZone);
  const subject = `NavFleet 车队报表 · ${rangeLabel} · ${day}`;

  const noHistory = !availability.available && !alertStats.available;
  const { onlineRatio, socMean } = summarizeAvailability(availability);
  const rate = (value: number | null): string =>
    !alertStats.available || value === null ? "--" : `${Math.round(value * 100)}%`;

  // Total counts all three message tiers, not just critical. With no history,
  // show -- rather than a misleading zero; all disposition rates use the same total.
  const kpis: [string, string][] = [
    ["平均在线率", pct(onlineRatio)],
    ["平均电量", pct(socMean === null ? null : socMean / 100)],
    ["消息总数", alertStats.available ? String(alertStats.total) : "--"],
    ["认领率", rate(alertStats.claimRate)],
    ["忽略率", rate(alertStats.ignoreRate)],
    ["自动恢复率", rate(alertStats.autoRecoverRate)],
  ];

  const topDevices = alertStats.topDevices.slice(0, 5);

  const textLines = [
    `NavFleet 车队报表（${rangeLabel}，截至 ${generatedAtLabel}）`,
    "",
    ...kpis.map(([label, value]) => `${label}：${value}`),
  ];
  if (topDevices.length > 0) {
    textLines.push("", "消息最多的设备：");
    for (const device of topDevices) {
      textLines.push(`  ${nameOf(device.deviceId)}：${device.count} 条`);
    }
  }
  if (noHistory) {
    textLines.push("", "注意：本部署未连接历史后端（MongoDB），无历史数据，以上指标不可用。");
  }
  textLines.push("", "在线率与电量明细见附件 CSV。");
  const text = textLines.join("\n");

  const kpiRows = kpis
    .map(
      ([label, value]) =>
        `<tr><td style="padding:4px 12px 4px 0;color:#555">${escapeHtml(label)}</td>` +
        `<td style="padding:4px 0;font-weight:600">${escapeHtml(value)}</td></tr>`,
    )
    .join("");
  const topRows = topDevices
    .map((device) => `<li>${escapeHtml(nameOf(device.deviceId))}：${device.count} 条</li>`)
    .join("");
  const html = [
    `<h2 style="margin:0 0 4px">NavFleet 车队报表</h2>`,
    `<p style="margin:0 0 12px;color:#555">区间：${escapeHtml(rangeLabel)}（截至 ${escapeHtml(generatedAtLabel)}）</p>`,
    `<table style="border-collapse:collapse">${kpiRows}</table>`,
    topRows
      ? `<h3 style="margin:16px 0 4px">消息最多的设备</h3><ol style="margin:0">${topRows}</ol>`
      : "",
    noHistory
      ? `<p style="color:#a00">注意：本部署未连接历史后端（MongoDB），无历史数据，以上指标不可用。</p>`
      : "",
    `<p style="margin-top:16px;color:#555">在线率与电量明细见附件 CSV。</p>`,
  ]
    .filter(Boolean)
    .join("\n");

  return {
    subject,
    text,
    html,
    attachments: [
      {
        filename: `navfleet-在线率-${range}-${day}.csv`,
        // UTF-8 BOM (from its code point, so no irregular-whitespace char sits in source): Excel
        // reads the Chinese header as UTF-8 rather than mojibake.
        content: `${String.fromCharCode(0xfeff)}${buildAvailabilityCsv(availability, nameOf, timeZone)}`,
      },
    ],
  };
};
