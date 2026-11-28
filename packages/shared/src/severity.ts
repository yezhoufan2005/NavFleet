import type { Severity } from "./index";

/**
 * The three tiers, worst first, as a runtime tuple: the backend's query validation, the OpenAPI
 * enums and the report pipeline build from it rather than each writing the three words again.
 */
export const SEVERITIES = ["critical", "warning", "notice"] as const satisfies readonly Severity[];

/**
 * House labels for the three severity tiers: the console's 消息 / 消息史 / 报表 / 大屏 / 外发 pages and
 * the outbound messages (企业微信 / 钉钉 / 邮件) all read them from here.
 *
 * `critical` reads **告警**, not 严重: 消息 is the umbrella and 告警 is its critical tier (预警 = warning,
 * 提示 = notice). The outbound channels kept a table of their own (严重 / 警告) after the console's
 * moved here, so the same alert said 告警 on screen and 【严重】 in the group chat.
 */
export const SEVERITY_LABELS: Record<Severity, string> = {
  critical: "告警",
  warning: "预警",
  notice: "提示",
};

/** Position in `SEVERITIES`: 0 is the worst. Sorting ascending by it reads messages worst first. */
export const SEVERITY_RANK: Record<Severity, number> = {
  critical: 0,
  warning: 1,
  notice: 2,
};

/** Comparator for `Array.prototype.sort`: worst first. */
export const compareSeverity = (left: Severity, right: Severity): number =>
  SEVERITY_RANK[left] - SEVERITY_RANK[right];

/** The worst of a set of severities; `notice` for an empty set. */
export const worstSeverity = (severities: Iterable<Severity>): Severity => {
  let worst: Severity = "notice";
  for (const severity of severities) {
    if (SEVERITY_RANK[severity] < SEVERITY_RANK[worst]) worst = severity;
  }
  return worst;
};
