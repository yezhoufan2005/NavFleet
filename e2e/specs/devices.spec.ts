import { expect, signIn, test } from "../support/fixtures";
import { SEEDED_DEVICES, SEEDED_FAULTED, SEEDED_SCENE } from "../support/seed";

/**
 * The devices page in a real browser, which is the only place three of these things
 * can be checked at all: an SVG that has actually been laid out, a marker whose
 * screen position can be measured, and a preference that survives a real reload.
 *
 * What is asserted: the scene map opens centred on the selected device, and 适应场景 frames the
 * scene instead, both measured on `.map-surface svg .ros-marker.fusion .ros-marker-core`.
 */
const [firstDevice] = SEEDED_DEVICES;

/**
 * The auto-mode note, exactly as `DevicesView.vue` renders it.
 *
 * A constant rather than a literal at each site, because the two sites disagreed:
 * one asserted the real string and the other asserted "按车队规模自动选择", which
 * matches nothing — and a `toBeHidden()` against zero elements passes.
 */
const AUTO_MODE_NOTE = "自动按车队规模选择视图";

/** Centre-to-centre distance from the map surface's own centre, in CSS pixels. */
const markerOffsetFromCentre = (page: import("@playwright/test").Page) =>
  page.evaluate(() => {
    const svg = document.querySelector(".map-surface svg");
    const core = svg?.querySelector(".ros-marker.fusion .ros-marker-core");
    if (!svg || !core) {
      throw new Error("scene map or the selected vehicle's marker is not rendered");
    }
    const surface = svg.getBoundingClientRect();
    const marker = (core as SVGGraphicsElement).getBoundingClientRect();
    return Math.hypot(
      marker.x + marker.width / 2 - (surface.x + surface.width / 2),
      marker.y + marker.height / 2 - (surface.y + surface.height / 2),
    );
  });

test.describe("console devices", () => {
  test.beforeEach(async ({ page }) => {
    await signIn(page);
    await page.goto("/devices");
  });

  test("opens on the map for a fleet a map can show", async ({ page }) => {
    // Three seeded vehicles, under the ten-unit threshold, so `auto` picks the map.
    // (`config-runtime/vehicles.json` declares 32, which is not the runtime fleet — a
    // configured device that never reports never enters the snapshot.)
    expect(SEEDED_DEVICES).toHaveLength(3);
    await expect(page.locator(".map-surface")).toBeVisible();
    await expect(page.getByText(AUTO_MODE_NOTE)).toBeVisible();
  });

  test("the map is the body of the page, not a panel in the top third of it", async ({ page }) => {
    /*
     * Measured, because this page's whole argument is that a site map has to be big: the
     * ROADMAP criticises the previous console for showing one at «roughly 40% of the viewport». The map
     * claimed `flex-1` of a parent that had no height, so it fell back to its intrinsic
     * size — 279px inside an 852px `main`, i.e. 33%, with 570px of empty page beneath.
     * jsdom computes no layout, so only a real browser can hold this line.
     */
    const heightOf = (selector: string) =>
      page
        .locator(selector)
        .first()
        .evaluate((element) => element.getBoundingClientRect().height);

    const main = await heightOf("#main-content");
    const map = await heightOf(".map-surface");

    expect(map / main).toBeGreaterThan(0.8);
  });

  test("tablet map keeps its size and gives keyboard access to devices and details", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 900, height: 800 });
    await page.getByRole("button", { name: "ROS", exact: true }).click();
    const map = page.locator(".map-surface");
    await expect(map.getByRole("img", { name: "ROS 场景地图" })).toBeVisible();
    const initialBox = await map.boundingBox();
    const toggle = page.getByRole("button", { name: "设备列表", exact: true });
    const roster = page.getByRole("complementary", { name: "设备列表" });
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await expect(roster).toBeHidden();
    await expect(page.getByRole("link", { name: /^打开 .+ 详情$/ })).toBeVisible();

    await toggle.focus();
    await page.keyboard.press("Enter");
    await expect(roster).toBeVisible();
    await expect(roster.getByRole("button", { pressed: true })).toBeFocused();
    const rosterBox = await roster.boundingBox();
    expect(rosterBox!.height).toBeLessThan(initialBox!.height / 2);
    expect(await map.boundingBox()).toEqual(initialBox);
    await map.getByRole("button", { name: "适应场景" }).click();

    const device = SEEDED_DEVICES[1];
    const row = roster.getByRole("button", { name: new RegExp(device.deviceName) });
    await row.focus();
    await page.keyboard.press("Space");
    await expect(row).toHaveAttribute("aria-pressed", "true");
    await page.keyboard.press("Escape");
    await expect(roster).toBeHidden();
    await expect(toggle).toBeFocused();
    expect(await map.boundingBox()).toEqual(initialBox);

    const detail = page.getByRole("link", { name: `打开 ${device.deviceName} 详情` });
    await detail.focus();
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(new RegExp(`/devices/${device.deviceId}$`));
  });

  test("the scene map opens framed on the whole scene", async ({ page }) => {
    // The devices map opens on 适应场景 (whole scene in frame), so the vehicle sits
    // wherever it is rather than pinned to the centre; 定位设备 is what centres it.
    await page.getByRole("button", { name: "ROS", exact: true }).click();
    await expect(page.getByRole("img", { name: "ROS 场景地图" })).toBeVisible();
    const framed = await markerOffsetFromCentre(page);

    await page.getByRole("button", { name: "定位设备" }).click();
    const located = await markerOffsetFromCentre(page);
    expect(located).toBeLessThan(24);
    // Opening framed leaves the vehicle further from centre than locating it does.
    expect(framed).toBeGreaterThan(located);
  });

  test("适应场景 frames the scene rather than the vehicle", async ({ page }) => {
    await page.getByRole("button", { name: "ROS", exact: true }).click();
    await expect(page.getByRole("img", { name: "ROS 场景地图" })).toBeVisible();

    // Centre on the vehicle first; framing the scene then moves it off centre again.
    await page.getByRole("button", { name: "定位设备" }).click();
    const focused = await markerOffsetFromCentre(page);
    expect(focused).toBeLessThan(24);

    await page.getByRole("button", { name: "适应场景" }).click();
    expect(await markerOffsetFromCentre(page)).toBeGreaterThan(focused);
  });

  test("the scene map names the scene and counts its road network", async ({ page }) => {
    await page.getByRole("button", { name: "ROS", exact: true }).click();
    const map = page.locator(".map-surface");

    await expect(map).toContainText(SEEDED_SCENE.sceneName);
    // The count comes from the overlay's own `stats.laneletCount`, which the previous console
    // carried and never rendered. It is what tells you the overlay loaded *fully*
    // rather than merely loaded. (The 路网 legend is also the layer's on/off toggle.)
    await expect(map.getByText(/路网 · \d+ 段/)).toBeVisible();
  });

  test("the chosen view and surface both survive a reload", async ({ page }) => {
    // Two independent preferences, which an earlier note had conflated into one.
    await page.getByRole("button", { name: "ROS", exact: true }).click();
    await expect(page.getByRole("img", { name: "ROS 场景地图" })).toBeVisible();

    await page.getByRole("button", { name: "列表", exact: true }).click();
    await expect(page.getByRole("table")).toBeVisible();
    // The auto-mode note must disappear once the layout is pinned. The string has to
    // be the one the page actually renders: this assertion used to read
    // "按车队规模自动选择", which matches nothing — and `toBeHidden()` on a locator
    // that matches zero elements passes. It was green for a long time
    // without ever making the check it exists to make.
    await expect(page.getByText(AUTO_MODE_NOTE)).toBeHidden();

    await page.reload();
    await expect(page.getByRole("table")).toBeVisible();

    // Back to the map, and it is the surface that was chosen, not the default.
    await page.getByRole("button", { name: "地图", exact: true }).click();
    await expect(page.getByRole("img", { name: "ROS 场景地图" })).toBeVisible();

    // The map opens on 适应场景 by default (whole scene framed), so the vehicle is not
    // at the centre until 定位设备 is pressed — which also proves the restored surface's
    // map and its controls are live after the reload, not a frozen backdrop.
    expect(await markerOffsetFromCentre(page)).toBeGreaterThan(24);
    await page.getByRole("button", { name: "定位设备" }).click();
    expect(await markerOffsetFromCentre(page)).toBeLessThan(24);
  });

  test("the list carries every seeded vehicle and its status", async ({ page }) => {
    await page.getByRole("button", { name: "列表", exact: true }).click();

    for (const device of SEEDED_DEVICES) {
      await expect(page.getByRole("row").filter({ hasText: device.deviceName })).toContainText(
        device.statusLabel,
      );
    }
  });

  test("selecting 电量 does not move its own header label", async ({ page }) => {
    /*
     * Acceptance testing reported 电量 shifting left the moment it became the sorted column.
     * It is the only right-aligned header, so an arrow rendered only when active appeared
     * *between* the label and the cell edge and pushed the word left by its own width. The
     * slot is reserved on every header now, so the button's box is the same either way —
     * which is measurable only here, since jsdom lays nothing out.
     */
    await page.getByRole("button", { name: "列表", exact: true }).click();

    const header = page.getByRole("columnheader").filter({ hasText: "电量" }).getByRole("button");
    const before = (await header.boundingBox())!;

    await header.click();
    await expect(page.getByRole("columnheader").filter({ hasText: "电量" })).toHaveAttribute(
      "aria-sort",
      "ascending",
    );

    const after = (await header.boundingBox())!;
    // Right-aligned, so a button that grew would have taken its label leftwards with it.
    expect(after.x).toBe(before.x);
    expect(after.width).toBe(before.width);
  });

  test("keeps the 电量 label and its numbers on one right edge", async ({ page }) => {
    /*
     * The next acceptance report: the header moved left and the values did not.
     *
     * Reserving the arrow's slot fixed the *shift*, but the slot lives inside the header's
     * own box — so the label ended up 14px left of the column it heads, and the first fix
     * made it worse by reserving the space on the `th` as well (padding **plus** slot).
     * Only a real layout engine can answer "is this one edge", which is why the assertion
     * is here and compares the two boxes directly rather than their classes.
     */
    await page.getByRole("button", { name: "列表", exact: true }).click();

    const label = page.getByRole("columnheader").filter({ hasText: "电量" }).locator(".sort-label");
    const value = page.locator("tbody tr.device-row .soc-value").first();

    const rightEdgeOf = async (locator: typeof label) => {
      const box = (await locator.boundingBox())!;
      return box.x + box.width;
    };

    // Sub-pixel tolerance: the label is a proportional face and the value is tabular, so
    // their boxes are laid out independently even though the padding is shared.
    expect(await rightEdgeOf(label)).toBeCloseTo(await rightEdgeOf(value), 0);

    // And it survives the column becoming the sorted one, which is when the arrow appears
    // inside that reserved slot.
    await page.getByRole("columnheader").filter({ hasText: "电量" }).getByRole("button").click();
    await expect(page.getByRole("columnheader").filter({ hasText: "电量" })).toHaveAttribute(
      "aria-sort",
      "ascending",
    );

    expect(await rightEdgeOf(label)).toBeCloseTo(await rightEdgeOf(value), 0);
  });

  test("a row in the list opens that vehicle, and the map remembers it", async ({ page }) => {
    // The bug the manual review found: this cell used to be a button that only moved
    // the map's selection, so a *healthy* vehicle's detail page — and the four tabs on
    // it — could not be reached by clicking anything. This spec previously asserted the
    // old behaviour, which is why nothing caught it.
    await page.getByRole("button", { name: "列表", exact: true }).click();
    await page.getByRole("link", { name: firstDevice.deviceName }).click();

    await expect(page).toHaveURL(new RegExp(`/devices/${firstDevice.deviceId}$`));
    await expect(page.getByRole("link", { name: "实时" })).toBeVisible();

    // Selection still follows, so the map lands with that vehicle as its subject. The
    // default view frames the whole scene, so 定位设备 is what brings the remembered
    // vehicle to the centre — and that it can proves the selection survived.
    await page.goBack();
    await page.getByRole("button", { name: "地图", exact: true }).click();
    await page.getByRole("button", { name: "ROS", exact: true }).click();
    await expect(page.getByRole("img", { name: "ROS 场景地图" })).toBeVisible();

    await page.getByRole("button", { name: "定位设备" }).click();
    expect(await markerOffsetFromCentre(page)).toBeLessThan(24);
  });

  test("the detail page explains a report code instead of printing its number", async ({
    page,
  }) => {
    // The seeded fleet has a faulted vehicle carrying 5102. the previous console showed the number
    // and the firmware's string; this page has to say what it means, what causes it,
    // what to do, and — the part a dispatcher acts on — what the vehicle can still do.
    // Resolved and asserted in `support/seed.ts`: the guard that used to sit here
    // could never fire, so losing the faulted vehicle would have skipped this test
    // rather than failing it.
    const faulted = SEEDED_FAULTED;

    await page.goto(`/devices/${faulted.deviceId}`);
    const codes = page.locator("section[aria-labelledby='codes-heading']");

    await expect(codes).toContainText(String(faulted.errorCode!.code));
    await expect(codes).toContainText("路径规划超时");
    await expect(codes).toContainText("任务受阻");
    await expect(codes).toContainText("处理建议");
  });

  test("消息史 reads the alerts endpoint and dates each record", async ({ page }) => {
    // The fourth L3 tab, and the first consumer of `/api/v1/alerts` anywhere in the
    // console — the alert centre was built on the store's live alerts and left the
    // endpoint at zero calls, so nothing before this exercised it end to end.
    // Resolved and asserted in `support/seed.ts`: the guard that used to sit here
    // could never fire, so losing the faulted vehicle would have skipped this test
    // rather than failing it.
    const faulted = SEEDED_FAULTED;

    await page.goto(`/devices/${faulted.deviceId}/alerts`);

    const history = page.locator("section", { hasText: "消息史" });
    // The history folds into one collapsible card per day, collapsed on arrival. Wait for the
    // fetch to render its day groups, then open every day so the record is read wherever it sits.
    const days = history.locator("button[aria-expanded]");
    await days.first().waitFor();
    for (const day of await days.all()) await day.click();
    await expect(history).toContainText(String(faulted.errorCode!.code));
    // The three fields the alert centre never shows, because its source has no
    // history: when it started, when it ended, whether it is still running.
    await expect(history).toContainText("发生");
    await expect(history).toContainText("结束");
    await expect(history).toContainText("仍活跃");
  });

  test("opening a device on 实时 does not load the chart engine", async ({ page }) => {
    // The three non-default panels are async, and the tab boundary is the split point.
    // Measured in the bundle: this view's chunk went 564 kB → 14.5 kB. Here the claim
    // is checked where it matters — what the browser actually requests.
    const requested: string[] = [];
    page.on("request", (request) => requested.push(request.url()));

    await page.goto(`/devices/${SEEDED_DEVICES[0].deviceId}`);
    await expect(page.getByRole("link", { name: "实时" })).toBeVisible();
    expect(requested.some((url) => /TimeSeriesChart/.test(url))).toBe(false);

    // And it arrives when the tab that needs it is opened.
    await page.getByRole("link", { name: "曲线" }).click();
    await expect.poll(() => requested.some((url) => /TimeSeriesChart/.test(url))).toBe(true);
  });
});
