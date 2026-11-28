/**
 * 报表聚合的共享契约。
 *
 * 只放**后端算、前端渲染**的聚合结果形状——和 `notify.ts` 同样的分家理由：聚合管道的构造与执行
 * 是后端独有逻辑（`backend/src/reports/`），不进这个两个前端都 import 的包。
 *
 * **口径**：这些数字**只在有 Mongo 时才算得出来**。时序库与 `alerts` 集合是历史的唯一来源，内存
 * 回退只有活跃告警、没有历史（同消息史的先例）。所以每个报表都带一个 `available` 标志：`false` 表示
 * 这个部署没有历史后端，页面据此显示诚实空态，而不是把「零条」画成「一切正常」。
 *
 * 时间戳一律是 ISO-8601 字符串（Mongo 的 `Date` 经 JSON 序列化后就是它）。
 */

import { csvField } from "./csv";
import type { Severity } from "./index";
import type { NotifyRecipient } from "./notify";

/** 消息统计里「消息最多的设备」最多列几台；报表页的图按它写明「前 N 台」。 */
export const ALERT_STATS_TOP_N = 8;

/**
 * 告警统计按「首次出现时间」（`firstSeenAt`）分桶。日频次按**部署配置的时区**切日界（见
 * `REPORT_TIMEZONE`），而不是 UTC——UTC+8 的部署若按 UTC 切日，午夜后的告警会落到"昨天"，那是错的。
 */
export interface ReportDeviceCount {
  deviceId: string;
  count: number;
}

export interface ReportDailyCount {
  /** 本地日历日 `YYYY-MM-DD`，按部署时区切界。 */
  day: string;
  count: number;
}

/**
 * 某一天的处置构成，四段互不重叠、加起来等于 `count`：已认领（未被忽略）/ 已忽略 / 自动恢复（已清除且
 * 无人处置）/ 余下的未处置（仍活跃且无人处置）。口径与报表的三率一致，只是按天拆开。
 */
export interface ReportDailyDisposition extends ReportDailyCount {
  claimed: number;
  ignored: number;
  autoRecovered: number;
}

/** 一类消息：同标题、同报码（规则消息无报码）归为一类。 */
export interface ReportMessageType {
  title: string;
  /** 车端报码；规则引擎产生的消息没有。 */
  code: number | null;
  /** 报码消息的含义（报码字典文案）；规则消息为空串，其详情因条而异、不代表一类。 */
  detail: string;
  /** 该类里最重的一档严重度。 */
  severity: Severity;
  count: number;
}

/**
 * 处置时长的分档（已清除的消息，`clearedAt - firstSeenAt`）。上界不含，最后一档无上界。
 * 档位取「几分钟内自愈 / 半小时内处理 / 一小时内处理 / 拖过一小时」的分界。
 */
export const DURATION_BUCKETS = [
  { key: "lt5m", label: "< 5 m", maxMs: 5 * 60_000 },
  { key: "5m-30m", label: "5 - 30 m", maxMs: 30 * 60_000 },
  { key: "30m-1h", label: "30 m - 1 h", maxMs: 3_600_000 },
  { key: "gt1h", label: "> 1 h", maxMs: Number.POSITIVE_INFINITY },
] as const;

export type DurationBucketKey = (typeof DURATION_BUCKETS)[number]["key"];

/** 一档时长里各严重度的条数。 */
export interface ReportDurationBucket {
  bucket: DurationBucketKey;
  bySeverity: Record<Severity, number>;
}

/** 毫秒时长落在哪一档。 */
export const durationBucketOf = (ms: number): DurationBucketKey =>
  (
    DURATION_BUCKETS.find((bucket) => ms < bucket.maxMs) ??
    DURATION_BUCKETS[DURATION_BUCKETS.length - 1]!
  ).key;

export interface ReportDurationStats {
  /** 同时有起点（`firstSeenAt`）与清除时间（`clearedAt`）、因而算得出时长的告警条数。 */
  count: number;
  meanMs: number | null;
  /** 中位数（p50）；样本为空时 null。 */
  p50Ms: number | null;
}

/**
 * `alerts` 集合上的服务端聚合。不受 `/api/alerts` 那 500 条读取上限约束——这正是把统计从消息史的
 * 前端就地算下沉到服务端聚合的理由（消息史的注释当时已预告这一步）。
 *
 * `topDevices` 只带 `deviceId`：`alerts` 文档不存 `deviceName`（它属于实时设备状态，不属于告警），
 * 前端渲染时用在线设备列表把 id 映射成名字即可，两边都不必让告警文档冗余一份会过期的名字。
 */
export interface AlertStatsReport {
  total: number;
  bySeverity: Record<Severity, number>;
  /** 按告警条数降序的设备 Top-N。 */
  topDevices: ReportDeviceCount[];
  /** 按天升序，每天带处置构成。 */
  daily: ReportDailyDisposition[];
  /** 消息类型按条数降序（全部类型，前端按 Top-N 截取）。 */
  topTypes: ReportMessageType[];
  /** 已清除消息的处置时长分档，按 `DURATION_BUCKETS` 顺序、每档都在（空档为 0）。 */
  durationBuckets: ReportDurationBucket[];
  /**
   * 处置三指标，分母统一为窗口内消息总数 `total`，`total` 为 0 时均为 null。三者互不重叠，余下部分
   * 是「待处理·未结案」（仍活跃且无人处置）：
   * - `claimRate` 认领率：被认领且未被忽略（处理中 / 处理后消除）÷ 总数；
   * - `ignoreRate` 忽略率：已忽略（含已忽略后消除）÷ 总数；
   * - `autoRecoverRate` 自动恢复率：已清除且无人处置（自动恢复·无人介入）÷ 总数。
   */
  claimRate: number | null;
  ignoreRate: number | null;
  autoRecoverRate: number | null;
  duration: ReportDurationStats;
  /** 是否有历史后端（Mongo）。false ⇒ 诚实空态，其余字段是零值而非"真的没有告警"。 */
  available: boolean;
}

/** 每一档都在、计数为 0 的时长分档。 */
export const emptyDurationBuckets = (): ReportDurationBucket[] =>
  DURATION_BUCKETS.map((bucket) => ({
    bucket: bucket.key,
    bySeverity: { critical: 0, warning: 0, notice: 0 },
  }));

/** 空报表：无 Mongo（`available:false`）或区间内确无告警（`available:true`）时的零值形状。 */
export const emptyAlertStatsReport = (available: boolean): AlertStatsReport => ({
  total: 0,
  bySeverity: { critical: 0, warning: 0, notice: 0 },
  topDevices: [],
  daily: [],
  topTypes: [],
  durationBuckets: emptyDurationBuckets(),
  claimRate: null,
  ignoreRate: null,
  autoRecoverRate: null,
  duration: { count: 0, meanMs: null, p50Ms: null },
  available,
});

/** 可用率/电量时序的分桶粒度。时序库按此 `$dateTrunc` 降采样。 */
export type ReportBucketUnit = "hour" | "day" | "month";

/**
 * 一个时间桶内、单台设备的可用率与电量。
 *
 * `onlineRatio = onlineSeconds / spanSeconds`：按**时间**加权——桶在窗口内的时长里，有多少被在线帧
 * 覆盖（每帧覆盖到同车下一帧，最多覆盖离线判定阈值；没有帧的时段算离线）。按帧数算会漏掉离线时段，
 * 因为车离线时不上报。`onlineSamples`/`totalSamples` 仍给出帧数，用于电量加权和样本量参考。`socMean`/`socMin`/`socMax` 来自 `vehicleInfo.soc`；桶内没有任何数值样本时为 null（`$avg`/`$min`/`$max`
 * 会跳过缺失/非数值，不会把 null 当 0）。
 */
export interface AvailabilityBucket {
  /** 桶起点 ISO（`$dateTrunc` 的结果，按部署时区切界）。 */
  bucketStart: string;
  onlineSamples: number;
  totalSamples: number;
  /** 被在线帧覆盖的秒数。 */
  onlineSeconds: number;
  /** 这个桶落在报表窗口内的秒数（分母）。 */
  spanSeconds: number;
  onlineRatio: number;
  socMean: number | null;
  socMin: number | null;
  /** 期内最高电量读数；无样本时 null。后加入的字段，故可选——缺省按「无最高样本」(null) 处理。 */
  socMax?: number | null;
}

export interface AvailabilityDeviceSeries {
  deviceId: string;
  /** 按桶起点升序。 */
  buckets: AvailabilityBucket[];
}

export interface AvailabilityReport {
  bucket: ReportBucketUnit;
  devices: AvailabilityDeviceSeries[];
  /** 是否有历史后端（Mongo）。false ⇒ 诚实空态（同消息史「无 Mongo 无历史」先例）。 */
  available: boolean;
  /**
   * 桶按哪个时区切界（部署的 `REPORT_TIMEZONE`），由接口附上。导出时桶起点按它写成本地时刻：日桶的
   * 起点在 UTC+8 是前一天 16:00Z，原样写进 CSV，表格软件会把它读成前一天。
   */
  timeZone?: string;
}

/** 空的可用率报表：无 Mongo 或区间内无遥测时的零值形状。 */
export const emptyAvailabilityReport = (
  bucket: ReportBucketUnit,
  available: boolean,
): AvailabilityReport => ({
  bucket,
  devices: [],
  available,
});

/** Fleet-wide availability over a report: what the KPI band and the report email both show. */
export interface AvailabilitySummary {
  /** Σ online seconds / Σ covered seconds across every device and bucket; null without data. */
  onlineRatio: number | null;
  /** Sample-weighted mean state of charge, skipping buckets without one; null without samples. */
  socMean: number | null;
  deviceCount: number;
}

/**
 * The online rate is time-weighted (a device sends nothing while offline, so counting frames would
 * miss exactly the time that matters); the charge mean is weighted by `totalSamples`.
 */
export const summarizeAvailability = (report: AvailabilityReport): AvailabilitySummary => {
  let online = 0;
  let total = 0;
  let socWeighted = 0;
  let socWeight = 0;
  for (const device of report.devices) {
    for (const bucket of device.buckets) {
      online += bucket.onlineSeconds;
      total += bucket.spanSeconds;
      if (bucket.socMean !== null && bucket.totalSamples > 0) {
        socWeighted += bucket.socMean * bucket.totalSamples;
        socWeight += bucket.totalSamples;
      }
    }
  }
  return {
    onlineRatio: total > 0 ? online / total : null,
    socMean: socWeight > 0 ? socWeighted / socWeight : null,
    deviceCount: report.devices.length,
  };
};

// ── 定时报表───────────────────────────────────────────────────────────────
//
// 把报表按周期（每天/每周某时）生成并邮件推送给收件方。配置在盘上 reports.json（configRegistry），
// 控制台的「定时报表」页经 `PUT /reports/config` 整份写入（`reports:write`），也可盘上手改。收件方沿用告警外发的
// NotifyRecipient（email 字面量或 user 引用），groups 引用 notify.json 的用户组——「复用外发渠道」。
//
// **红线（照搬告警外发那批规矩）**：出厂零配置 = 不发。`DEFAULT_REPORTS_CONFIG.schedules` 为空。
// SMTP 连接串（含凭据）走 env（schedule 里只记 `smtpEnv` 变量名），绝不落 reports.json。

/** 报表回看窗口。生成时以「现在」为上界、往回取这么久。 */
export type ReportRangePreset = "24h" | "7d" | "30d";
export const REPORT_RANGE_PRESETS: readonly ReportRangePreset[] = ["24h", "7d", "30d"];

/** 各回看窗口的叫法：报表页、定时报表编辑页与报表邮件共用，同一档在三处读法一致。 */
export const REPORT_RANGE_LABELS: Record<ReportRangePreset, string> = {
  "24h": "近 24 小时",
  "7d": "近 7 天",
  "30d": "近 30 天",
};

/**
 * 一条定时报表。`time` 是部署时区（`REPORT_TIMEZONE`）的 `HH:MM`；给了 `weekday`（0=周日…6=周六）就是
 * 每周那一天发，不给就是每天。`smtpEnv` 指名一个装 SMTP 连接串的环境变量（同 notify email 的 urlEnv
 * 口径，密钥不落盘）。收件人为空 ⇒ 这条静默跳过（记一次日志，不发）。
 */
export interface ReportScheduleConfig {
  id: string;
  enabled: boolean;
  /** 回看窗口。 */
  range: ReportRangePreset;
  /** 发送时刻，部署时区的 `HH:MM`（24 小时制）。 */
  time: string;
  /** 每周第几天发（0–6，周日起）；缺省为每天。 */
  weekday?: number;
  /** 装 SMTP 连接串的环境变量名（值不落 reports.json）。 */
  smtpEnv: string;
  /** 发件人地址（`From:`）。 */
  from: string;
  /** 内联收件人（email 字面量或 user 引用）。 */
  recipients?: NotifyRecipient[];
  /** 引用 notify.json 里的用户组名。 */
  groups?: string[];
}

export interface ReportsConfig {
  schedules: ReportScheduleConfig[];
}

/** 出厂零配置：不发任何定时报表（红线）。 */
export const DEFAULT_REPORTS_CONFIG: ReportsConfig = { schedules: [] };

/** 桶起点在 `timeZone` 里的本地时刻，`YYYY-MM-DD HH:mm`（24 小时制）。读不出的值原样返回。 */
export const formatBucketStart = (iso: string, timeZone: string): string => {
  const at = new Date(iso);
  if (!Number.isFinite(at.getTime())) return iso;
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(at);
  const get = (type: string): string => parts.find((part) => part.type === type)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")} ${get("hour")}:${get("minute")}`;
};

/**
 * 在线率/电量按（设备 × 桶）的 CSV，控制台导出与定时报表邮件的附件共用这一份（BOM 由调用方加）。
 * 时间桶按部署时区写成本地时刻，列名里写明时区；在线率写成百分比（一位小数），与页面一致。`null`
 * 的电量留空而不是写 0：空单元格是「这段没有电量样本」，0 会被读成「没电」。
 */
export const buildAvailabilityCsv = (
  report: AvailabilityReport,
  nameOf: (deviceId: string) => string,
  timeZone: string,
): string => {
  const header = [
    "设备ID",
    "设备名称",
    `时间桶（${timeZone}）`,
    "在线帧",
    "总帧",
    "在线秒数",
    "统计秒数",
    "在线率(%)",
    "电量均值",
    "电量最低",
    "电量最高",
  ];
  const lines = [header.map(csvField).join(",")];
  for (const device of report.devices) {
    for (const bucket of device.buckets) {
      lines.push(
        [
          device.deviceId,
          nameOf(device.deviceId),
          formatBucketStart(bucket.bucketStart, timeZone),
          bucket.onlineSamples,
          bucket.totalSamples,
          bucket.onlineSeconds,
          bucket.spanSeconds,
          (bucket.onlineRatio * 100).toFixed(1),
          bucket.socMean ?? "",
          bucket.socMin ?? "",
          bucket.socMax ?? "",
        ]
          .map(csvField)
          .join(","),
      );
    }
  }
  return lines.join("\n");
};

/**
 * 电量单独导出（设备 × 桶）：只含电量均值/最低/最高，供「导出详情」里的「导出电量」用。与在线率共用时区/
 * 分桶口径；`null` 的电量同样留空而非写 0——空是「这段没有电量样本」，0 会被读成「没电」。
 */
export const buildBatteryCsv = (
  report: AvailabilityReport,
  nameOf: (deviceId: string) => string,
  timeZone: string,
): string => {
  const header = [
    "设备ID",
    "设备名称",
    `时间桶（${timeZone}）`,
    "电量均值",
    "电量最低",
    "电量最高",
  ];
  const lines = [header.map(csvField).join(",")];
  for (const device of report.devices) {
    for (const bucket of device.buckets) {
      lines.push(
        [
          device.deviceId,
          nameOf(device.deviceId),
          formatBucketStart(bucket.bucketStart, timeZone),
          bucket.socMean ?? "",
          bucket.socMin ?? "",
          bucket.socMax ?? "",
        ]
          .map(csvField)
          .join(","),
      );
    }
  }
  return lines.join("\n");
};
