<script setup lang="ts">
/**
 * 总览 — the default landing page, and the biggest single bet in the new IA.
 *
 * the previous console landed on a full-width map. The research says that is the wrong first
 * screen: supervisors running forty or more units stop looking at live positions
 * within the first week, because "where is everyone" is not the question a shift
 * starts with. **"Which few need me right now" is.** So the page is built around one
 * ordered list — `devicesByAttention` — with the counts above it as context, not as
 * the point.
 *
 * The tiles are stat tiles rather than charts on purpose: four single numbers have no
 * shape to show, and a donut of "6 online / 1 offline" is a worse way to read "6 / 7".
 * Each carries a word as well as a colour, because a coloured number alone says
 * nothing to a colourblind operator and nothing at all to a screen reader.
 */
import { computed } from "vue";
import { RouterLink } from "vue-router";
import PageHeader from "@/components/PageHeader.vue";
import FleetUnavailable from "@/components/FleetUnavailable.vue";
import UiSkeleton from "@/components/ui/UiSkeleton.vue";
import { useFleetStore } from "@/stores/fleet";
import { useNowTicker } from "@/composables/useNowTicker";
import { SEVERITY_LABELS, SEVERITY_RANK } from "@/lib/severity";
import {
  activeCodeText,
  deviceStatusLabels,
  deviceToneLabels,
  formatDateTime,
  getDeviceStatus,
  getDeviceTone,
} from "@/lib/fleet";
import { formatSoc, type DeviceSnapshot } from "@navfleet/shared";
import { textClasses } from "@/lib/uiClasses";
import { vOverflowTitle } from "@/directives/overflowTitle";

const fleet = useFleetStore();

// A 1 Hz "now" for the "x ago" freshness line. It was 10s with a 刚刚 band once; a healthy 1 Hz
// fleet then showed a corner reading 数据 刚刚 that never changed a character, which acceptance read
// as frozen — the right reading of a freshness number that does not move. Ticker lives in useNowTicker.
const now = useNowTicker();

/**
 * How long ago this browser last ingested anything, measured on the browser's own
 * clock.
 *
 * Deliberately not derived from the server's timestamp: the two clocks can be skewed,
 * and subtracting one from the other is how a freshness line ends up reading
 * "更新于 -8 秒前". The server's value is shown as an absolute time beside this, which
 * is the thing it can answer honestly.
 */
const ageLabel = computed(() => {
  const ingested = fleet.state.lastUpdateAt;
  // The whole phrase, not a fragment the template wraps: 数据 + 尚无数据 + 更新 is how a
  // template that assumes every value is a duration reads when one of them is not.
  if (!ingested) return "尚无数据";

  const seconds = Math.max(0, Math.round((now.value - new Date(ingested).getTime()) / 1000));
  const ago =
    seconds < 60
      ? `${seconds} 秒前`
      : seconds < 3600
        ? `${Math.floor(seconds / 60)} 分钟前`
        : `${Math.floor(seconds / 3600)} 小时前`;
  return `数据 ${ago}更新`;
});

const serverTimeLabel = computed(() =>
  fleet.state.serverUpdatedAt ? formatDateTime(fleet.state.serverUpdatedAt) : "--",
);

type Tone = "ok" | "notice" | "warning" | "critical" | "muted";

/** One coloured run of a tile's mini proportion bar; the unfilled remainder shows as track. */
interface BarSegment {
  pct: number;
  cls: string;
}

interface Tile {
  key: string;
  label: string;
  value: string;
  note: string;
  tone: Tone;
  /**
   * A thin proportion bar under the number — the "丰富" acceptance asked for, so each card
   * carries its shape, not just a lonely figure. Ratio tiles (在线 / GPS / 编队) fill the
   * filled fraction and leave the rest as track; 活跃消息 is a composition bar split by
   * severity. Empty = nothing to show (e.g. no alerts), and the track reads as "none".
   */
  segments: BarSegment[];
}

/** Percent of `whole` that `part` is, clamped and zero when there is no whole. */
const asPct = (part: number, whole: number): number =>
  whole > 0 ? Math.max(0, Math.min(100, (part / whole) * 100)) : 0;

/**
 * 车队状态分布：五个 tone 的台数与占比，喂给总览顶部的「车队状态」分布卡（五色堆叠条 + 图例）。
 * 本地按 getDeviceTone 统计，与设备列表 / 地图同一口径。顺序是分布条从左到右的读法（正常 → 离线），
 * 与设备页的状态筛选一致；「最该先看的」排序是 `lib/fleet/deviceTone.ts` 的 `DEVICE_TONE_SEVERITY`，用于排名而不是这里。
 */
const STATUS_ORDER = [
  { key: "normal", label: "正常", cls: "bg-success" },
  { key: "notice", label: "提示", cls: "bg-notice" },
  { key: "warning", label: "预警", cls: "bg-warning" },
  { key: "critical", label: "告警", cls: "bg-critical" },
  { key: "offline", label: "离线", cls: "bg-offline" },
] as const;

const statusTotal = computed(() => fleet.sortedDevices.length);

const statusRows = computed(() => {
  const counts: Record<string, number> = {
    normal: 0,
    notice: 0,
    warning: 0,
    critical: 0,
    offline: 0,
  };
  for (const device of fleet.sortedDevices) {
    const tone = getDeviceTone(device);
    counts[tone] = (counts[tone] ?? 0) + 1;
  }
  return STATUS_ORDER.map((status) => ({
    ...status,
    count: counts[status.key] ?? 0,
    pct: asPct(counts[status.key] ?? 0, statusTotal.value),
  }));
});

/**
 * The three supporting numbers beside the 车队状态 card (活跃消息 / GPS覆盖 / 设备编队); 在线
 * 情况 now lives in that card's full tone breakdown instead of a tile of its own. `tone` is only
 * ever "not normal" when the number itself says so — a permanently amber tile teaches people to
 * ignore amber.
 */
const tiles = computed<Tile[]>(() => {
  const { totalCount, alertTotal, gpsCount } = fleet.summary;
  const critical = fleet.groupedAlerts.critical.length;
  const warning = fleet.groupedAlerts.warning.length;
  const notice = fleet.groupedAlerts.notice.length;
  // Formations whose every configured device is currently online — the "满员在线" the
  // formation tile's bar fills to. A formation with no devices cannot be full.
  const formationsFull = fleet.formations.filter(
    (formation) =>
      (formation.deviceCount ?? 0) > 0 && formation.onlineCount === formation.deviceCount,
  ).length;
  const formationCount = fleet.formations.length;

  return [
    {
      key: "alerts",
      label: "活跃消息",
      value: String(alertTotal),
      note: critical > 0 ? `${critical} 条告警级` : "无告警级",
      // The tile chrome follows the worst present severity, 提示 included: a 提示-only
      // fleet is blue, not amber. Before this the tone fell straight from critical to a
      // bare `alertTotal > 0 ? "warning"`, so any active-message state with no 告警 — even
      // all 提示 — painted the card amber while its own composition bar below showed blue.
      tone: critical > 0 ? "critical" : warning > 0 ? "warning" : notice > 0 ? "notice" : "ok",
      // Composition, not ratio: the three severities together are the whole bar, so it
      // reads as "what are these 14 made of" at a glance. Zero-width runs are dropped.
      segments: [
        { pct: asPct(critical, alertTotal), cls: "bg-critical" },
        { pct: asPct(warning, alertTotal), cls: "bg-warning" },
        { pct: asPct(notice, alertTotal), cls: "bg-notice" },
      ].filter((segment) => segment.pct > 0),
    },
    {
      key: "gps",
      label: "GPS覆盖",
      // The backend has always sent this count and no frontend ever read it.
      value: `${gpsCount} / ${totalCount}`,
      note: gpsCount < totalCount ? `${totalCount - gpsCount} 台无定位` : "全部已定位",
      tone: "muted",
      // Neutral ink, not a status hue: coverage is information, not a good/bad state.
      segments: [{ pct: asPct(gpsCount, totalCount), cls: "bg-ink-subtle" }],
    },
    {
      key: "formations",
      label: "设备编队",
      value: String(formationCount),
      note: formationCount ? `${formationsFull} / ${formationCount} 满员在线` : "未配置编队",
      tone: "muted",
      segments: [{ pct: asPct(formationsFull, formationCount), cls: "bg-success" }],
    },
  ];
});

/**
 * Deliberately **not** a per-tone text colour on the number — that was the defect.
 *
 * Manual review reported «浅色模式数字颜色不清晰», and measuring it said the opposite of
 * what it sounded like: light mode had the *higher* contrast (`warning-ink` 10.59:1 and
 * `critical-ink` 11.05:1 against white, versus 7.45 / 6.63 in dark against slate-800).
 * So the problem was never contrast. `amber-800` / `rose-800` sit at **L=0.37**, and at
 * that lightness the hue is not identifiable: the number reads as "dark text", and the
 * one thing the colour was there to say — "this is a warning" — never arrives. Dark mode
 * uses L=0.88 (`amber-200` / `rose-200`), which reads as amber at a glance.
 *
 * The fix is the rule this project already follows on its charts: **text wears text
 * colours, and a saturated mark beside it carries the state.** So the number is
 * `text-ink` in both themes, and the tone goes on the card as an inset edge plus a
 * faint wash — the same treatment `DevicesView` gives a critical or warning row, which
 * makes it one visual language rather than two.
 */
const TILE_VALUE_CLASS = "text-3xl font-semibold tabular-nums text-ink";

interface AttentionRow {
  device: DeviceSnapshot;
  tone: string;
  label: string;
  detail: string;
  /** 实时状态 (任务中 / 充电中 / 故障…) — the operational detail behind the tone. */
  status: string;
  /** 实时电量, already formatted ("83%" or "--"). */
  socLabel: string;
}

/**
 * The vehicles worth walking over to, worst first.
 *
 * Healthy vehicles are excluded rather than ranked last: a list that always has the same
 * forty rows is a list nobody reads. When everything is fine the page says so in one line.
 * Every abnormal vehicle is listed — the panel scrolls rather than capping the count, so
 * nothing needing attention is hidden; 查看全部设备 still leads to the full fleet.
 */
const attention = computed<AttentionRow[]>(() =>
  fleet.devicesByAttention
    .filter((device) => getDeviceTone(device) !== "normal")
    .map((device) => {
      const tone = getDeviceTone(device);
      // A rule-raised message (低电量预警) has no code behind it; its own text then explains the
      // tone, worst first.
      const message = [...device.alerts].sort(
        (a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity],
      )[0];
      const code = activeCodeText(device) || (message ? message.detail || message.title : "");
      const soc = device.vehicleInfo?.soc;
      return {
        device,
        tone,
        label: deviceToneLabels[tone],
        detail: tone === "offline" ? "已失联，最后状态可能已过期" : code || "无详细信息",
        status: deviceStatusLabels[getDeviceStatus(device)],
        socLabel: formatSoc(soc),
      };
    }),
);

const TONE_DOT: Record<string, string> = {
  normal: "bg-success",
  notice: "bg-notice",
  warning: "bg-warning",
  critical: "bg-critical",
  offline: "bg-offline",
};

/**
 * Formations, ordered by how much of each is actually running.
 *
 * Most-online first, then largest, then by name. The store's own order is by
 * `formationId`, which is an identifier and therefore arbitrary as a ranking — «which
 * formations are working» is the question this panel is on the page to answer, and the
 * three keys go from the most to the least informative answer to it. The name breaks the
 * final tie so the order is total: without it two identical formations could swap places
 * on any ingest, which is the flicker `alertOnsetAt` exists to prevent on the alert list.
 */
const orderedFormations = computed(() =>
  [...fleet.formations].sort(
    (left, right) =>
      (right.onlineCount ?? 0) - (left.onlineCount ?? 0) ||
      (right.deviceCount ?? 0) - (left.deviceCount ?? 0) ||
      (left.formationName || left.formationId).localeCompare(
        right.formationName || right.formationId,
        "zh-Hans-CN",
      ),
  ),
);

/** Severity rows for the alert summary, in the order they should be acted on. */
const alertRows = computed(() =>
  (["critical", "warning", "notice"] as const).map((severity) => ({
    severity,
    label: SEVERITY_LABELS[severity],
    count: fleet.groupedAlerts[severity].length,
  })),
);
</script>

<template>
  <PageHeader title="总览">
    <template #actions>
      <!-- Freshness belongs beside the numbers it qualifies. The relative age is on
           the browser's clock; the absolute time is the server's own. -->
      <p class="text-right text-2xs text-ink-muted" data-fleet-freshness>
        <span
          v-if="
            fleet.dataState === 'ready' &&
            (fleet.connection.tone === 'warning' || fleet.connection.tone === 'critical')
          "
          class="block"
          role="status"
          >{{ fleet.connection.label }}</span
        >
        <span class="block">{{ ageLabel }}</span>
        <span class="block font-mono">服务端 {{ serverTimeLabel }}</span>
      </p>
    </template>

    <FleetUnavailable v-if="fleet.dataState === 'unavailable'" />

    <template v-else>
      <!--
      `aria-busy` on the region, not on the placeholders: the shimmer says "loading"
      visually and `UiSkeleton` is `aria-hidden`, so this attribute is the *only* thing
      that carries the state to a screen reader. Losing it was the invisible half of the
      skeleton regression — before this, `src` had `aria-busy` in exactly one place
      (`LoginForm`'s submit), so no data-loading region announced itself at all.
    -->
      <!--
      车队状态分布卡：顶部最先看的一张。五色堆叠条 + 图例给出全车队的 tone 构成（正常/提示/
      预警/告警/离线），取代原来的「在线设备」单卡 —— 在线即「总数减离线」，已含在分布里。
    -->
      <section
        class="status-card flex flex-col gap-3 rounded-md border border-border bg-surface-raised p-4"
        :aria-busy="fleet.dataState === 'loading'"
        aria-labelledby="status-heading"
      >
        <div class="flex items-baseline justify-between gap-3">
          <h2
            id="status-heading"
            class="font-mono text-2xs tracking-wider text-ink-subtle uppercase"
          >
            车队状态
          </h2>
          <span class="text-xs text-ink-muted"
            >共
            <strong class="tabular-nums text-ink">{{
              fleet.dataState === "loading" ? "—" : statusTotal
            }}</strong>
            台</span
          >
        </div>

        <template v-if="fleet.dataState === 'loading'">
          <UiSkeleton />
          <UiSkeleton />
        </template>
        <p v-else-if="!statusTotal" class="text-sm text-ink-muted">后端还没有上报任何设备</p>
        <template v-else>
          <div class="status-bar" aria-hidden="true">
            <div
              v-for="row in statusRows"
              v-show="row.pct > 0"
              :key="row.key"
              class="h-full"
              :class="row.cls"
              :style="{ width: `${row.pct}%` }"
            />
          </div>
          <ul class="m-0 flex list-none flex-wrap gap-x-5 gap-y-2 p-0">
            <li v-for="row in statusRows" :key="row.key" class="flex items-baseline gap-1.5">
              <span
                class="size-2.5 shrink-0 translate-y-0.5 rounded-full"
                :class="row.cls"
                aria-hidden="true"
              />
              <span class="text-xs text-ink-muted">{{ row.label }}</span>
              <strong class="text-sm tabular-nums text-ink">{{ row.count }}</strong>
            </li>
          </ul>
        </template>
      </section>

      <div class="grid gap-4 sm:grid-cols-3" :aria-busy="fleet.dataState === 'loading'">
        <article
          v-for="tile in tiles"
          :key="tile.key"
          class="stat-tile flex flex-col gap-1 rounded-md border border-border bg-surface-raised p-4"
          :data-tone="tile.tone"
        >
          <span
            class="flex items-center gap-2 font-mono text-2xs tracking-wider text-ink-subtle uppercase"
          >
            {{ tile.label }}
            <!--
            The saturated mark that carries the state, which is the half of this the
            coloured number was doing badly. Positioned at the end of the row rather than
            before the label so that a card gaining or losing a tone does not shift its
            own label sideways; `aria-hidden` because the note underneath already says
            the same thing in words ("6 台离线"), which is what a screen reader and a
            colourblind operator read.
          -->
            <span
              v-if="tile.tone === 'notice' || tile.tone === 'warning' || tile.tone === 'critical'"
              class="tile-mark ml-auto size-2.5 shrink-0 rounded-full"
              aria-hidden="true"
            />
          </span>
          <!-- The `value` variant reserves this element's own line box, so the card does
             not resize when the real number lands. -->
          <!-- 数字与第三层说明同一行：数字在左，说明右对齐同基线，再到比例条。字体样式不变。 -->
          <template v-if="fleet.dataState === 'loading'">
            <div class="flex items-baseline justify-between gap-2">
              <UiSkeleton variant="value" />
              <!--
              The note is a placeholder too, and that is not tidiness. Every note is
              derived from counts that are all zero before the snapshot arrives, so a
              loading 总览 was stating 全部在线 · 无告警级 · 全部已定位 — four confident
              claims about data it did not have. That is the same defect as
              `formatNumber(null)` rendering `0.00`, one layer up.
            -->
              <UiSkeleton class="w-24" />
            </div>
          </template>
          <template v-else>
            <div class="flex items-baseline justify-between gap-2">
              <strong :class="TILE_VALUE_CLASS">{{ tile.value }}</strong>
              <span
                v-overflow-title
                class="text-right text-xs text-ink-muted"
                :class="textClasses.field"
                >{{ tile.note }}</span
              >
            </div>
          </template>
          <!--
          Mini proportion bar, anchored to the card's bottom (`mt-auto`) so it fills the
          slack that made these cards read as empty. `aria-hidden` because the value and
          note already carry the same figures in text — the bar is reinforcement, the
          colourblind/screen-reader path is the words. Before data it is an empty track
          (every segment computes to 0%), so the card does not resize when the bar fills.
        -->
          <div class="stat-bar mt-auto" aria-hidden="true">
            <div
              v-for="(segment, index) in tile.segments"
              :key="index"
              class="h-full first:rounded-l-full last:rounded-r-full"
              :class="segment.cls"
              :style="{ width: `${segment.pct}%` }"
            />
          </div>
        </article>
      </div>

      <!--
      Three equal columns at xl, matching the stat-tile row above (`sm:grid-cols-3`,
      `gap-3`): 待处理项 spans two, so 消息摘要 / 编队情况 sit under 设备编队 at exactly
      1/3 and share its left edge. The old `[2fr_1fr]` with `gap-4` was close but its
      column boundary never lined up with the tiles.
    -->
      <div class="grid min-h-0 gap-4 xl:grid-cols-3">
        <section
          class="flex min-h-0 flex-col gap-3 rounded-md border border-border bg-surface-raised p-4 xl:col-span-2"
          aria-labelledby="attention-heading"
        >
          <div class="flex items-baseline justify-between gap-3">
            <h3 id="attention-heading" class="text-md font-semibold text-ink">待处理项</h3>
            <RouterLink
              to="/devices"
              class="text-xs text-brand-ink underline-offset-2 hover:underline"
              >查看全部设备</RouterLink
            >
          </div>

          <div v-if="fleet.dataState === 'loading'" aria-busy="true" class="flex flex-col gap-1">
            <!-- Cards rather than lines: this list holds device rows, and a stack of thin
               lines under a 待处理项 heading looks like a short list of real vehicles. -->
            <UiSkeleton :rows="3" variant="card" />
            <p class="text-sm text-ink-muted">正在获取车队快照…</p>
          </div>
          <p v-else-if="!fleet.summary.totalCount" class="text-sm text-ink-muted">
            后端还没有上报任何设备
          </p>
          <p v-else-if="!attention.length" class="text-sm text-ink-muted">
            全部
            {{ fleet.summary.totalCount }} 台设备状态正常，没有需要处理的设备
          </p>

          <!--
          待处理项 must line its bottom up with 编队情况 in the column beside it, without the
          right column being touched. The trick is the wrapper: it is the growable part of the
          card (`flex-1 min-h-0`), and the list inside is `absolute inset-0`, so the list's
          length no longer feeds back into the card's height. That is what was wrong before —
          in a document-scroll grid the row grows to a cell's content, so a long 待处理项 drove
          the row taller than the right column and nothing lined up. Taken out of flow, the
          card's height is set by the right column instead; the list then fills that height and
          scrolls past it. `gap-2` rows; `px-2` keeps the scrollbar and focus rings off the text.
        -->
          <div v-else class="relative min-h-0 flex-1">
            <ul
              class="attention-list absolute inset-0 m-0 flex list-none flex-col gap-2 overflow-y-auto px-2 py-0"
            >
              <li v-for="row in attention" :key="row.device.deviceId">
                <RouterLink
                  :to="`/devices/${row.device.deviceId}`"
                  class="flex items-center gap-3 rounded-sm px-2 py-2 transition-colors duration-150 ease-standard hover:bg-surface-sunken"
                >
                  <span
                    class="size-2.5 shrink-0 rounded-full"
                    :class="TONE_DOT[row.tone]"
                    aria-hidden="true"
                  />
                  <span class="w-10 shrink-0 font-mono text-2xs text-ink-muted">{{
                    row.label
                  }}</span>
                  <span class="min-w-0 flex-1">
                    <strong
                      v-overflow-title
                      class="block text-sm text-ink"
                      :class="textClasses.field"
                      >{{ row.device.deviceName || row.device.deviceId }}</strong
                    >
                    <span
                      v-overflow-title
                      class="block text-xs text-ink-muted"
                      :class="textClasses.field"
                      >{{ row.detail }}</span
                    >
                  </span>
                  <!-- 实时状态 + 实时电量, right-aligned: the tone/label on the left says how
                     worried to be, this says what the vehicle is actually doing and how much
                     charge it has left. -->
                  <span class="shrink-0 text-right">
                    <span class="block text-xs text-ink-muted">{{ row.status }}</span>
                    <span class="block font-mono text-2xs tabular-nums text-ink-muted">{{
                      row.socLabel
                    }}</span>
                  </span>
                </RouterLink>
              </li>
            </ul>
          </div>
        </section>

        <div class="flex min-h-0 flex-col gap-4">
          <section
            class="flex flex-col gap-3 rounded-md border border-border bg-surface-raised p-4"
            aria-labelledby="alerts-heading"
          >
            <div class="flex items-baseline justify-between gap-3">
              <h3 id="alerts-heading" class="text-md font-semibold text-ink">消息摘要</h3>
              <RouterLink
                to="/alerts"
                class="text-xs text-brand-ink underline-offset-2 hover:underline"
                >查看全部消息</RouterLink
              >
            </div>
            <dl class="m-0 grid grid-cols-3 gap-2" :aria-busy="fleet.dataState === 'loading'">
              <div v-for="row in alertRows" :key="row.severity" class="flex flex-col">
                <dt class="font-mono text-2xs text-ink-subtle">
                  {{ row.label }}
                </dt>
                <dd class="m-0 text-xl font-semibold tabular-nums text-ink">
                  {{ fleet.dataState === "ready" ? row.count : "—" }}
                </dd>
              </div>
            </dl>
          </section>

          <section
            v-if="fleet.formations.length"
            class="flex min-h-0 flex-col gap-3 rounded-md border border-border bg-surface-raised p-4"
            aria-labelledby="formations-heading"
          >
            <h3 id="formations-heading" class="text-md font-semibold text-ink">编队情况</h3>
            <!--
            Exactly three rows, then scroll — and "three rows" is measured rather than
            approximated. The first attempt capped the list at a round `max-h-52` (208px),
            which is not three of anything: a fleet with four formations still grew the
            panel by most of a row before the scrollbar appeared, and how much it grew
            depended on whether those formations happened to carry a description. The cap
            is on the *list*, not the section, so the heading stays put and the scrollbar
            lives where the rows are — and no formation is dropped, because unlike 待处理项
            this panel has no 查看全部 link to defer to.
          -->
            <ul class="formation-list m-0 -mx-2 flex list-none flex-col gap-2 overflow-y-auto px-2">
              <li
                v-for="formation in orderedFormations"
                :key="formation.formationId"
                class="shrink-0"
              >
                <!--
                A link, because the tile above says 可在设备页按编队筛选 and something
                has to honour that. Before this the note read 点击查看成员 on a plain
                `<article>` with no handler and no formations route to reach — an
                affordance promised in copy and absent from the DOM.

                The formation id travels in the query string, which is what makes it a
                real link: 设备 reads it there, so this survives a paste and a reload.
              -->
                <RouterLink
                  :to="{
                    path: '/devices',
                    query: { formation: formation.formationId },
                  }"
                  class="flex h-full flex-col justify-center gap-0.5 rounded-sm px-2 py-1 no-underline transition-colors duration-150 ease-standard hover:bg-surface-sunken"
                >
                  <span class="flex items-baseline justify-between gap-2">
                    <strong v-overflow-title class="text-sm text-ink" :class="textClasses.field">{{
                      formation.formationName || formation.formationId
                    }}</strong>
                    <span class="shrink-0 font-mono text-2xs text-ink-muted"
                      >{{ formation.onlineCount }} / {{ formation.deviceCount }}</span
                    >
                  </span>
                  <!-- Configured per formation and shown nowhere in the previous console. Truncated on
                     purpose: a description that wraps to two lines would make one row
                     taller than the three the panel is sized for. -->
                  <span
                    v-if="formation.description"
                    v-overflow-title
                    class="text-xs text-ink-muted"
                    :class="textClasses.field"
                    >{{ formation.description }}</span
                  >
                </RouterLink>
              </li>
            </ul>
          </section>
        </div>
      </div>
    </template>
  </PageHeader>
</template>

<style scoped>
/*
 * The tone treatment for a stat tile, keyed on a runtime value — so scoped CSS rather
 * than utilities, for the same reason `DevicesView` gives: Tailwind only sees literal
 * class names, and four tones would mean four literals in the template.
 *
 * This is where the state lives now that the number is `text-ink` in both themes. See
 * `TILE_VALUE_CLASS` for the measurement that moved it here. `ok` and `muted` get
 * nothing on purpose: a card that is always tinted teaches people to stop reading the
 * tint, which is the same argument `notice` loses its row treatment on the device list.
 *
 * `--tile-wash` is deliberately low. The first attempt reused the device row's 60% mix,
 * and on a card that covers twenty times the area it stops being a tint: in dark mode
 * `warning-wash` is `amber-900` (L≈0.28), and 60% of it over `surface-raised` came out a
 * muddy brown — the *same* failure this change exists to fix, "the hue does not read",
 * reintroduced in the other theme. The saturated edge and dot are at full strength
 * instead, which is what the planned fix called for: a small block with enough
 * saturation, not a wash over everything.
 */
.stat-tile {
  --tile-wash: 22%;
}

/*
 * Dark drops the wash entirely, and the asymmetry is the honest answer rather than a
 * missing abstraction: the two themes' wash tokens sit at opposite ends of the lightness
 * scale (`amber-50` at L≈0.97 in light, `amber-900` at L≈0.28 in dark), so one mix
 * percentage cannot serve both. Blending a near-white tint into a white card is gentle;
 * blending a dark saturated one into a dark card is how the amber card came out olive.
 * The edge and the dot are at full saturation in both themes, and in dark that is enough
 * on its own — measured by looking at it, which is the only instrument that answers
 * "does this read as amber".
 */
@media (prefers-color-scheme: dark) {
  :root:not([data-theme="light"]) .stat-tile {
    --tile-wash: 0%;
  }
}

:root[data-theme="dark"] .stat-tile {
  --tile-wash: 0%;
}

.stat-tile[data-tone="notice"] {
  background: color-mix(
    in oklab,
    var(--color-notice-wash) var(--tile-wash),
    var(--color-surface-raised)
  );
  box-shadow: inset 4px 0 0 var(--color-notice);
}

.stat-tile[data-tone="notice"] .tile-mark {
  background: var(--color-notice);
}

.stat-tile[data-tone="warning"] {
  background: color-mix(
    in oklab,
    var(--color-warning-wash) var(--tile-wash),
    var(--color-surface-raised)
  );
  box-shadow: inset 4px 0 0 var(--color-warning);
}

.stat-tile[data-tone="warning"] .tile-mark {
  background: var(--color-warning);
}

.stat-tile[data-tone="critical"] {
  background: color-mix(
    in oklab,
    var(--color-critical-wash) var(--tile-wash),
    var(--color-surface-raised)
  );
  box-shadow: inset 4px 0 0 var(--color-critical);
}

.stat-tile[data-tone="critical"] .tile-mark {
  background: var(--color-critical);
}

/*
 * The mini proportion bar. A rounded track (border-muted) with coloured runs laid left to
 * right; the unfilled tail stays track, which is what makes a ratio tile read as "26 of 29"
 * without a second number. Height is a token-free 6px — it is a mark, not type, so it does
 * not sit on the type scale. Theme-following because every colour is a token.
 */
.stat-bar {
  display: flex;
  height: 6px;
  overflow: hidden;
  border-radius: 999px;
  background: var(--color-border-muted);
}

.stat-bar > div {
  min-width: 0;
}

/*
 * The 车队状态 card's full-width stacked bar — taller than the tiles' mini bar because it is
 * the page's headline distribution, not a card footnote. A 1.5px surface-coloured sliver
 * between runs keeps 正常/提示/预警/告警/离线 legible where two segments meet without a gap
 * (the dataviz "2px surface gap between fills" rule, done as an inset so widths stay exact).
 */
.status-bar {
  display: flex;
  height: 12px;
  overflow: hidden;
  border-radius: 999px;
  background: var(--color-border-muted);
}

.status-bar > div {
  min-width: 0;
}

.status-bar > div + div {
  box-shadow: inset 1.5px 0 0 var(--color-surface-raised);
}

/*
 * The formation panel shows three rows and scrolls for the rest.
 *
 * A row is pinned to one height rather than measured from its content, and that is what
 * makes the cap mean "three formations": with an optional description, rows come in two
 * sizes, so a `max-height` in round pixels caps a different number of them per customer.
 * Pinned, the panel's height is a property of this page — and 编队 4 onwards is reachable
 * by scrolling rather than dropped, because this panel has no 查看全部 link to defer to
 * the way 待处理项 does.
 *
 * `gap-2` is 0.5rem, and there are two gaps between three rows.
 */
.formation-list {
  /*
   * 50px, against a natural row of about 48.1 — the name line, `gap-0.5`, the description
   * line and `py-1`, but the exact figure comes out fractional because the name row
   * baseline-aligns a 14px title against a 10px mono count. Rounding *up* to an integer is
   * deliberate: every row lands on the same whole pixel whether or not it carries a
   * description, so the cap below is exactly three of them and nothing is ever clipped by a
   * fraction. `overview.spec.ts` measures both numbers in a real layout engine,
   * which is what fails if the type scale ever grows past the pin.
   */
  --formation-row: 3.125rem;
  max-height: calc(3 * var(--formation-row) + 2 * 0.5rem);
}

.formation-list > li {
  min-height: var(--formation-row);
}
</style>
