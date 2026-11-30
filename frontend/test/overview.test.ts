import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createPinia, setActivePinia } from "pinia";
import { createMemoryHistory, createRouter, createWebHistory } from "vue-router";
import type { Router } from "vue-router";
import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import { fleetApi } from "@/lib/fleet";
import OverviewView from "@/views/OverviewView.vue";
import { useFleetStore } from "@/stores/fleet";

/**
 * The overview page, which is the one page in the new IA with no the previous console counterpart.
 *
 * Its whole claim is "which few need me right now", so the cases below are mostly
 * about ordering and about not crying wolf: a healthy fleet has to say so in one line
 * rather than show forty rows nobody reads.
 */
enableAutoUnmount(afterEach);

void createWebHistory;

const device = (patch: Record<string, unknown> = {}) => ({
  deviceId: "agv-01",
  deviceName: "AGV 01",
  online: true,
  gps: { lat: 31.2, lng: 121.4 },
  ...patch,
});

const code = (value: number, info: string) => ({
  code: value,
  info,
  stamp: null,
});

let store: ReturnType<typeof useFleetStore>;
let router: Router;

const mountPage = async () => {
  router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: "/", component: { template: "<i />" } },
      { path: "/devices", component: { template: "<i />" } },
      { path: "/devices/:deviceId", component: { template: "<i />" } },
      { path: "/alerts", component: { template: "<i />" } },
    ],
  });
  await router.push("/");
  await router.isReady();

  const wrapper = mount(OverviewView, { global: { plugins: [router] } });
  await flushPromises();
  return wrapper;
};

const snapshot = (devices: unknown[], extra: Record<string, unknown> = {}) => ({
  fleetName: "示范车队",
  topicPattern: "/fleet/{deviceId}/vehicle_info",
  devices,
  ...extra,
});

beforeEach(() => {
  setActivePinia(createPinia());
  vi.spyOn(fleetApi, "getScenes").mockResolvedValue({ items: [] });
  vi.spyOn(fleetApi, "getScene").mockRejectedValue(new Error("no scene"));
  store = useFleetStore();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("the counts", () => {
  it("reports online, alerts, GPS coverage and formations", async () => {
    store.ingestPayload(
      snapshot(
        [
          device(),
          device({ deviceId: "agv-02", online: false }),
          // No fix: it counts against GPS coverage, which is the number the previous console's
          // backend computed and no frontend ever read.
          device({ deviceId: "agv-03", gps: null }),
        ],
        {
          formations: [
            {
              formationId: "f-1",
              formationName: "北区编队",
              deviceIds: ["agv-01", "agv-02"],
            },
          ],
        },
      ),
      "api",
    );
    const wrapper = await mountPage();
    // 在线/离线 now lives in the 车队状态 distribution card (a <section>); the remaining
    // <article> tiles are 活跃消息 / GPS覆盖 / 设备编队.
    const status = wrapper.get("[aria-labelledby='status-heading']").text();
    expect(status).toContain("3"); // 共 3 台
    expect(status).toContain("离线"); // 1 offline shown in the breakdown
    expect(status).toContain("正常");

    const tiles = wrapper.findAll("article");
    expect(tiles[1]?.text()).toContain("2 / 3"); // GPS 覆盖
    expect(tiles[1]?.text()).toContain("1 台无定位");
    expect(tiles[2]?.text()).toContain("1"); // 设备编队
  });

  it("says everything is fine rather than colouring a tile amber for nothing", async () => {
    // A permanently amber tile teaches people to ignore amber.
    store.ingestPayload(snapshot([device()]), "api");
    const wrapper = await mountPage();

    const tiles = wrapper.findAll("article"); // 活跃消息 / GPS覆盖 / 设备编队
    expect(tiles[0]?.text()).toContain("无告警级");
    // A healthy fleet tones none of the supporting tiles.
    for (const tile of tiles) {
      expect(["warning", "critical"]).not.toContain(tile.attributes("data-tone"));
    }
  });

  it("counts alert severities separately", async () => {
    store.ingestPayload(
      snapshot([
        device({ error_code: code(5102, "路径规划超时") }),
        device({ deviceId: "agv-02", warning_code: code(2203, "电量偏低") }),
      ]),
      "api",
    );
    const wrapper = await mountPage();

    expect(wrapper.findAll("article")[0]?.text()).toContain("1 条告警级");
    const summary = wrapper.find("dl").text();
    expect(summary).toContain("告警");
    expect(summary).toContain("预警");
  });

  it("paints 活跃消息 blue (notice), not amber, when every active message is 提示", async () => {
    // 提示-only used to fall through to the amber `warning` branch, so the card's chrome
    // disagreed with its own composition bar (already blue). Now the tone follows the
    // worst severity present: no 告警, no 预警 → notice.
    store.ingestPayload(snapshot([device({ info_code: code(1501, "巡检轮次已完成") })]), "api");
    const wrapper = await mountPage();
    const alertsTile = wrapper.findAll("article")[0];
    expect(alertsTile?.attributes("data-tone")).toBe("notice");
    expect(alertsTile?.find(".tile-mark").exists()).toBe(true);
  });
});

describe("where a tile's tone lives", () => {
  /**
   * The rule that measuring arrived at, asserted so it cannot drift back.
   *
   * The number used to wear `text-warning-ink` / `text-critical-ink`. Manual review said
   * «浅色模式数字颜色不清晰», and measuring found light mode had the *higher* contrast
   * (10.59:1 and 11.05:1 against white). The defect was never contrast: `amber-800` and
   * `rose-800` sit at L=0.37, where the hue is not identifiable, so the number read as
   * "dark text" and the one thing the colour was there to say never arrived.
   *
   * So: text wears text colours, and a saturated mark beside it carries the state — the
   * rule this project already follows on its charts.
   */
  const seedWarningAndCritical = () =>
    store.ingestPayload(
      snapshot([
        device({ deviceId: "agv-01", online: false }),
        device({ deviceId: "agv-02", error_code: code(5102, "路径规划超时") }),
      ]),
      "api",
    );

  it("keeps the number in text colour and puts the tone on the card", async () => {
    seedWarningAndCritical();
    const wrapper = await mountPage();
    const tiles = wrapper.findAll("article");

    // 活跃消息 carries the critical tone (one 告警级 code); the offline unit shows in the
    // 车队状态 card, which has no tone of its own.
    expect(tiles[0]?.attributes("data-tone")).toBe("critical");

    for (const tile of tiles) {
      const value = tile.find("strong");
      expect(value.classes()).toContain("text-ink");
      expect(value.classes()).not.toContain("text-warning-ink");
      expect(value.classes()).not.toContain("text-critical-ink");
    }
  });

  it("gives a toned tile a saturated mark, and an untoned one none", async () => {
    seedWarningAndCritical();
    const wrapper = await mountPage();
    const tiles = wrapper.findAll("article");

    expect(tiles[0]?.find(".tile-mark").exists()).toBe(true); // 活跃消息: critical
    // GPS 覆盖 and 编队 are `muted`: a card that is always marked stops being read.
    expect(tiles[1]?.find(".tile-mark").exists()).toBe(false);
    expect(tiles[2]?.find(".tile-mark").exists()).toBe(false);
  });

  it("drops the wash in dark rather than reusing one mix for both themes", () => {
    /*
     * Asserted against the stylesheet text, because jsdom applies no scoped CSS and the
     * point is the *asymmetry* rather than a computed value. The two themes' wash tokens
     * sit at opposite ends of the lightness scale (`amber-50` L≈0.97 against `amber-900`
     * L≈0.28), so one percentage cannot serve both: the first attempt reused the device
     * row's 60% and the dark amber card came out olive — the same "the hue does not read"
     * failure this change exists to remove, reintroduced in the other theme.
     */
    const source = readFileSync(resolve(__dirname, "../src/views/OverviewView.vue"), "utf8");
    expect(source).toMatch(/\.stat-tile\s*\{\s*--tile-wash:\s*2\d%/);
    expect(source).toMatch(/:root\[data-theme="dark"\]\s\.stat-tile\s*\{\s*--tile-wash:\s*0%/);
    expect(source).toMatch(/prefers-color-scheme:\s*dark/);
  });
});

describe("who needs attention", () => {
  it("orders worst first and leaves healthy vehicles out", async () => {
    store.ingestPayload(
      snapshot([
        device({ deviceId: "agv-01", deviceName: "健康车" }),
        device({
          deviceId: "agv-02",
          deviceName: "预警车",
          warning_code: code(2203, "电量偏低"),
        }),
        device({
          deviceId: "agv-03",
          deviceName: "告警车",
          error_code: code(5102, "路径规划超时"),
        }),
        device({ deviceId: "agv-04", deviceName: "离线车", online: false }),
      ]),
      "api",
    );
    const wrapper = await mountPage();

    const rows = wrapper.find("section[aria-labelledby='attention-heading']").findAll("li");
    expect(rows).toHaveLength(3);
    // critical, then warning, then offline — the device-tone severity order.
    expect(rows[0]?.text()).toContain("告警车");
    expect(rows[1]?.text()).toContain("预警车");
    expect(rows[2]?.text()).toContain("离线车");
    expect(wrapper.text()).not.toContain("健康车");
  });

  it("shows each row's 实时状态 and 实时电量 on the right", async () => {
    // The tone/label on the left says how worried to be; 实时状态 + 电量 say what the
    // vehicle is actually doing and how much charge is left — derived, no new field.
    store.ingestPayload(
      snapshot([
        device({
          deviceId: "agv-02",
          deviceName: "充电车",
          warning_code: code(2203, "电量偏低"),
          task_status: 4, // 充电中
          vehicle_info: { soc: 37, control_mode: 1 },
        }),
      ]),
      "api",
    );
    const wrapper = await mountPage();
    const row = wrapper.find("section[aria-labelledby='attention-heading']").find("li");
    expect(row.text()).toContain("充电中");
    expect(row.text()).toContain("37%");
  });

  it("lists every abnormal vehicle and scrolls, without capping the count", async () => {
    // 待处理项 must not hide a vehicle that needs attention: every abnormal one is listed
    // and the panel scrolls (查看全部设备 still leads to the full fleet). Six abnormal
    // vehicles all appear — there is no five-row cap.
    store.ingestPayload(
      snapshot(
        Array.from({ length: 6 }, (_unused, index) =>
          device({
            deviceId: `agv-${index + 1}`,
            deviceName: `告警车 ${index + 1}`,
            error_code: code(5102, "路径规划超时"),
          }),
        ),
      ),
      "api",
    );
    const wrapper = await mountPage();

    const list = wrapper.find("section[aria-labelledby='attention-heading'] ul");
    expect(list.findAll("li")).toHaveLength(6);
    expect(list.classes()).toContain("overflow-y-auto");

    // The list is taken out of flow (`absolute inset-0`) inside a `flex-1` wrapper, so its
    // length no longer drives the card's height — the card matches 编队情况 in the column
    // beside it and the list scrolls within it. No fixed max-height, no `min-height` row pin.
    expect(list.classes()).toContain("absolute");
    expect(list.element.parentElement?.className).toContain("flex-1");
    const source = readFileSync(resolve(__dirname, "../src/views/OverviewView.vue"), "utf8");
    expect(source).not.toMatch(/\.attention-list > li \{\s*min-height/);
    expect(source).not.toMatch(/\.attention-list \{[^}]*max-height/);
  });

  it("shows the reported code rather than a bare severity", async () => {
    store.ingestPayload(snapshot([device({ error_code: code(5102, "路径规划超时") })]), "api");
    const wrapper = await mountPage();
    expect(wrapper.text()).toContain("路径规划超时");
  });

  it("shows the code in effect, not text a cleared channel left behind", async () => {
    store.ingestPayload(
      snapshot([
        device({
          error_code: code(0, "路径规划超时，已触发急停"),
          info_code: code(1301, "正在充电"),
        }),
      ]),
      "api",
    );
    const wrapper = await mountPage();
    expect(wrapper.text()).toContain("正在充电");
    expect(wrapper.text()).not.toContain("急停");
  });

  it("lists a vehicle whose only message is a rule-raised warning", async () => {
    // 低电量预警 comes with every code at 0; the tone used to read the codes alone.
    store.ingestPayload(
      snapshot([
        device({
          alerts: [
            {
              id: "agv-01-low-soc",
              title: "低电量预警",
              detail: "当前电量 12%，建议尽快安排回充",
              severity: "warning",
              source: "rule-engine",
              ts: "2026-10-31T00:00:00.000Z",
            },
          ],
        }),
      ]),
      "api",
    );
    const wrapper = await mountPage();
    expect(wrapper.text()).toContain("当前电量 12%");
    expect(wrapper.text()).not.toContain("状态正常");
  });

  it("says an offline vehicle's state may be stale instead of showing its last code", async () => {
    // Reporting a stale error as current would claim knowledge we do not have.
    store.ingestPayload(
      snapshot([device({ online: false, error_code: code(5102, "路径规划超时") })]),
      "api",
    );
    const wrapper = await mountPage();

    expect(wrapper.text()).toContain("已失联");
    expect(wrapper.text()).not.toContain("路径规划超时");
  });

  it("says so in one line when the whole fleet is healthy", async () => {
    store.ingestPayload(snapshot([device(), device({ deviceId: "agv-02" })]), "api");
    const wrapper = await mountPage();

    expect(wrapper.text()).toContain("全部 2 台设备状态正常");
  });

  it("distinguishes an empty fleet from one still loading", async () => {
    const wrapper = await mountPage();
    expect(wrapper.text()).toContain("正在获取车队快照");
    expect(wrapper.text()).not.toContain("后端还没有上报任何设备");

    store.ingestPayload(snapshot([]), "api");
    await flushPromises();
    expect(wrapper.text()).toContain("后端还没有上报任何设备");
  });

  it("says the backend is unavailable instead of describing an empty fleet", async () => {
    const wrapper = await mountPage();
    store.state.realtime.bootstrapFailure = "unreachable";
    await flushPromises();

    expect(wrapper.text()).toContain("无法连接后端");
    expect(wrapper.text()).not.toContain("全部");
    expect(wrapper.text()).not.toContain("后端还没有上报任何设备");
    expect(wrapper.find("button").text()).toContain("重试");
  });
  it("reserves the stat values rather than letting the cards resize", async () => {
    // A placeholder of the wrong height does not remove the layout jump, it moves it to
    // the moment the data lands — 13px per card in the previous console before this existed. The
    // `value` variant is pinned to the same line box as the number it stands in for.
    const wrapper = await mountPage();
    // One per tile, and the real number is not also rendered underneath it.
    expect(wrapper.findAll(".skeleton-value")).toHaveLength(3);
    expect(wrapper.findAll("article strong")).toHaveLength(0);
  });

  it("does not state 全部在线 about a fleet it has not heard from", async () => {
    // Every tile note is derived from counts that are all zero before the snapshot
    // lands, so a loading 总览 asserted 全部在线 · 无告警级 · 全部已定位 — four
    // confident claims about absent data. Same defect class as `formatNumber(null)`
    // rendering `0.00`, one layer up.
    const wrapper = await mountPage();
    store.state.realtime.bootstrapPending = true;
    await flushPromises();

    const tiles = wrapper.findAll("article");
    expect(tiles).toHaveLength(3);
    for (const tile of tiles) {
      expect(tile.text()).not.toContain("全部");
      expect(tile.text()).not.toContain("无告警级");
    }
    // The 车队状态 card must not claim a count before the snapshot either — it shows 共 — 台.
    expect(wrapper.get("[aria-labelledby='status-heading']").text()).not.toContain("共 0 台");
    // Both the value and the note are stood in for, three tiles × two.
    expect(wrapper.findAll("article .skeleton")).toHaveLength(6);
  });

  it("announces the wait to a screen reader, not only to the eye", async () => {
    // `UiSkeleton` is `aria-hidden`, so `aria-busy` on the owning region is the only
    // thing carrying this state to AT. Before the busy states were restored, the whole of
    // `src` had `aria-busy` in exactly one place — `LoginForm`'s submit — so no
    // data-loading region announced itself at all.
    const wrapper = await mountPage();
    store.state.realtime.bootstrapPending = true;
    await flushPromises();

    const busy = wrapper.findAll("[aria-busy='true']");
    expect(busy.length).toBeGreaterThanOrEqual(2);
    // Each busy region actually owns placeholders — an `aria-busy` with nothing under it
    // announces a wait for content that is not coming.
    for (const region of busy) {
      expect(region.find(".skeleton").exists() || region.text().includes("—")).toBe(true);
    }
  });

  it("lists all abnormal vehicles and still links to the full device page", async () => {
    store.ingestPayload(
      snapshot(
        Array.from({ length: 9 }, (_unused, index) =>
          device({
            deviceId: `agv-${String(index + 1).padStart(2, "0")}`,
            online: false,
          }),
        ),
      ),
      "api",
    );
    const wrapper = await mountPage();

    // No cap: every one of the nine abnormal vehicles is a row (the panel scrolls).
    expect(wrapper.find("section[aria-labelledby='attention-heading']").findAll("li")).toHaveLength(
      9,
    );
    // 查看全部设备 still leads to the whole fleet, including the healthy ones this omits.
    expect(wrapper.find("a[href='/devices']").exists()).toBe(true);
  });
});

describe("freshness", () => {
  it("keeps the two clocks apart", async () => {
    // A skewed browser clock is how a freshness line ends up reading "-8 秒前", so the
    // relative age is measured on the browser's own clock and the server's timestamp
    // is shown as an absolute time instead of being subtracted from it.
    store.ingestPayload(snapshot([device()], { updatedAt: "2026-08-30T02:00:00.000Z" }), "api");
    const wrapper = await mountPage();

    expect(wrapper.get("[data-fleet-freshness]").text()).toMatch(/\d+ 秒前/);
    expect(
      wrapper.findAll("[role='status']").every((entry) => !entry.text().includes("秒前")),
    ).toBe(true);
    expect(store.state.serverUpdatedAt).toBe("2026-08-30T02:00:00.000Z");
    expect(wrapper.get("[data-fleet-freshness]").text()).toContain("服务端");
  });

  it("says there is no data rather than an age of zero", async () => {
    const wrapper = await mountPage();
    expect(wrapper.get("[data-fleet-freshness]").text()).toContain("尚无数据");
  });

  it("counts up as time passes", async () => {
    vi.useFakeTimers();
    try {
      store.ingestPayload(snapshot([device()]), "api");
      const wrapper = await mountPage();
      // No 刚刚 band any more: a corner that reads the same for the first fifteen
      // seconds of every visit is what made this line look frozen.
      expect(wrapper.get("[data-fleet-freshness]").text()).toMatch(/0 秒前/);

      vi.advanceTimersByTime(90_000);
      await flushPromises();
      expect(wrapper.get("[data-fleet-freshness]").text()).toContain("分钟前");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("formations", () => {
  it("shows the description that the previous console carried and never rendered", async () => {
    store.ingestPayload(
      snapshot([device()], {
        formations: [
          {
            formationId: "f-1",
            formationName: "北区编队",
            description: "负责北区两条巡检线",
            deviceIds: ["agv-01"],
          },
        ],
      }),
      "api",
    );
    const wrapper = await mountPage();

    expect(wrapper.text()).toContain("负责北区两条巡检线");
    expect(wrapper.text()).toContain("1 / 1");
  });

  it("omits the section when no formation is configured", async () => {
    store.ingestPayload(snapshot([device()]), "api");
    const wrapper = await mountPage();

    expect(wrapper.find("#formations-heading").exists()).toBe(false);
    expect(wrapper.findAll("article")[2]?.text()).toContain("未配置编队");
  });

  it("keeps every formation on the list and scrolls, rather than capping the count", async () => {
    /*
     * Both panels list everything and scroll rather than capping the count: a formation or
     * an abnormal vehicle that did not fit would simply be unreachable. The cap is on each
     * panel's height, not on its list.
     *
     * The height itself is asserted against the stylesheet below, because jsdom computes
     * no layout; what is behavioural, and therefore checked here, is that nothing is
     * dropped.
     */
    store.ingestPayload(
      snapshot([device()], {
        formations: Array.from({ length: 7 }, (_unused, index) => ({
          formationId: `f-${index + 1}`,
          formationName: `编队 ${index + 1}`,
          deviceIds: ["agv-01"],
        })),
      }),
      "api",
    );
    const wrapper = await mountPage();

    expect(wrapper.findAll("#formations-heading ~ ul li")).toHaveLength(7);
    expect(wrapper.find("#formations-heading ~ ul").classes()).toContain("overflow-y-auto");
  });

  it("sizes the panel to three rows rather than to a round number of pixels", () => {
    /*
     * Asserted against the stylesheet text for the same reason the tile wash is: jsdom
     * applies no scoped CSS and lays nothing out. The defect this replaces was arithmetic
     * rather than appearance — `max-h-52` is 208px, which is not three of anything, and
     * because the description is optional a row is 46px or 28px, so one round cap held a
     * different number of formations per deployment. Pinning the row is what makes "three"
     * true, and it is why the rule and the `min-height` have to agree on one variable.
     */
    const source = readFileSync(resolve(__dirname, "../src/views/OverviewView.vue"), "utf8");
    expect(source).toMatch(/max-height:\s*calc\(3 \* var\(--formation-row\)/);
    expect(source).toMatch(/\.formation-list > li \{\s*min-height:\s*var\(--formation-row\)/);
    // Not `not.toContain("max-h-52")`: the comment above the list names the class it
    // replaced, and an assertion that cannot tell a utility from prose about it would fail
    // on the explanation rather than on the code.
    expect(source).not.toMatch(/class="[^"]*max-h-\d/);
  });

  it("makes each formation a link to the devices page, filtered", async () => {
    // The tile's note used to read 点击查看成员 on a plain `<article>` with no handler,
    // no formations route and nothing to click through to — an affordance that existed
    // only in the copy. The click is here, and the id travels in the query string so it
    // survives a paste and a reload.
    store.ingestPayload(
      snapshot([device()], {
        formations: [
          {
            formationId: "f-1",
            formationName: "北区编队",
            deviceIds: ["agv-01"],
          },
        ],
      }),
      "api",
    );
    const wrapper = await mountPage();

    const link = wrapper
      .findAll("#formations-heading ~ ul a")
      .find((anchor) => anchor.text().includes("北区编队"));
    expect(link?.attributes("href")).toBe("/devices?formation=f-1");
  });

  it("does not claim the tile itself is clickable", async () => {
    // It is still an `<article>`, so the note names where the capability is instead of
    // describing one this element does not have.
    store.ingestPayload(
      snapshot([device()], {
        formations: [
          {
            formationId: "f-1",
            formationName: "北区编队",
            deviceIds: ["agv-01"],
          },
        ],
      }),
      "api",
    );
    const wrapper = await mountPage();
    const tile = wrapper.findAll("article").find((item) => item.text().includes("编队"));

    // The note now carries the 满员在线 ratio (feeds the tile's mini bar) rather than a
    // navigation hint, but the point of this test stands: the tile is an <article>, not a
    // link, so it must not imply it is clickable (no 点击, no <a> — the formation rows below
    // are what filter the device list).
    expect(tile?.text()).toContain("满员在线");
    expect(tile?.text()).not.toContain("点击");
    expect(tile?.find("a").exists()).toBe(false);
  });
});
