import type { WebSocketRoute } from "@playwright/test";
import { expect, signIn, test } from "../support/fixtures";

/**
 * Shell behaviour, in a real browser.
 *
 * These are not equivalence tests — the previous console has none of this — so they live in their
 * own spec rather than being bolted onto a shared one. What they cover is
 * specifically the part unit tests cannot: focus actually moving, Escape actually
 * dismissing, a preference actually surviving a page load, and a deep link actually
 * resolving rather than 404ing.
 */
test.describe("console shell", () => {
  test("the realtime indicator reaches 实时 against a real backend", async ({ page }) => {
    // The unit tests drive a stubbed socket, so what they cannot answer is whether
    // the link actually connects: same-origin `/ws` through the dev server's proxy,
    // accepted by the real backend, answering the app-level ping. If any of that is
    // wrong the indicator sits at 连接中 forever and every page shows stale data
    // while claiming to be live.
    await signIn(page);

    const indicator = page.getByRole("status").filter({ hasText: /实时|连接中/ });
    await expect(indicator).toHaveText("实时");
    // The fleet's configured name, not the product name again.
    await expect(page.getByRole("banner")).toContainText("综合示范车队");
  });

  test("the skip link jumps straight to the content", async ({ page }) => {
    // The primary nav links sit between the top of the document and the content on every
    // page. Whether the link is *reachable* is what a unit test cannot answer: it is
    // visually hidden until focused, so this needs a real Tab.
    await signIn(page);

    await page.keyboard.press("Tab");
    const skip = page.getByRole("link", { name: "跳到主内容" });
    await expect(skip).toBeFocused();

    await skip.press("Enter");
    await expect(page.locator("#main-content")).toBeFocused();

    // And it says *where* focus went. `<main>` carried `focus-visible:outline-none`,
    // which suppressed the ring `:focus-visible` had correctly decided to show — the
    // pseudo-class only matches when the user arrived by keyboard, which is the only way
    // to reach a skip link at all. A skip link that moves focus invisibly has done half
    // its job, and this is the assertion no unit test can make: it needs a real Tab, a
    // real Enter and a real computed style.
    const outline = await page
      .locator("#main-content")
      .evaluate((element) => getComputedStyle(element).outlineWidth);
    expect(parseFloat(outline)).toBeGreaterThan(0);
  });

  test("the sidebar remembers being collapsed across a reload", async ({ page }) => {
    await signIn(page);
    const toggle = page.getByRole("button", { name: "收起侧栏" });
    await toggle.click();

    // Collapsed: labels are out of sight but the links keep their names.
    await expect(page.getByRole("button", { name: "展开侧栏" })).toBeVisible();
    await expect(page.getByRole("link", { name: "设备", exact: true })).toBeVisible();

    await page.reload();
    await expect(page.getByRole("button", { name: "展开侧栏" })).toBeVisible();
  });

  test("collapsing the rail does not move the icons up", async ({ page }) => {
    /*
     * Measured in a real layout engine, because that is the only place the defect
     * existed. The nav row is a flex box, so its height used to come from whichever child
     * was visible: the label's 24px line box when labelled, the 20px icon when not. With
     * `py-2` that is 40px against 36px, and since the rows stack, every icon slid up by a
     * further 4px than the one above — reported during acceptance as
     * «不流畅的上移视觉». jsdom computes no layout, so a unit test cannot see this.
     */
    await signIn(page);
    const items = page.getByRole("navigation", { name: "主导航" }).getByRole("link");
    const heightsOf = async () =>
      Promise.all((await items.all()).map(async (item) => (await item.boundingBox())?.height));

    const labelled = await heightsOf();
    await page.getByRole("button", { name: "收起侧栏" }).click();
    await expect(page.getByRole("button", { name: "展开侧栏" })).toBeVisible();
    const collapsed = await heightsOf();

    expect(collapsed).toEqual(labelled);
    // And the value itself, so a change to the type scale has to be a deliberate one.
    expect(labelled.every((height) => height === 40)).toBe(true);
  });

  test("below lg the sidebar becomes a drawer that traps focus and closes on Escape", async ({
    page,
  }) => {
    // The whole reason the drawer is a Reka `Dialog` rather than a `v-if` and a
    // scrim. None of this is visible in jsdom.
    await signIn(page);
    await page.setViewportSize({ width: 834, height: 1000 });

    const trigger = page.getByRole("button", { name: "打开导航" });
    await trigger.click();

    const drawer = page.getByRole("dialog");
    await expect(drawer).toBeVisible();
    // Not `exact`: the 告警 item's accessible name carries its pending count when there is
    // one, which is the badge doing its job rather than a naming accident.
    await expect(drawer.getByRole("link", { name: /^消息/ })).toBeVisible();

    // Focus is inside the drawer, not left behind on the trigger.
    await expect(drawer.locator(":focus")).toHaveCount(1);

    await page.keyboard.press("Escape");
    await expect(drawer).toBeHidden();
    // …and it comes back to where it started, which is the part that is easy to get
    // wrong and impossible to notice with a mouse.
    await expect(trigger).toBeFocused();
  });

  test("navigating closes the drawer rather than leaving it over the new page", async ({
    page,
  }) => {
    await signIn(page);
    await page.setViewportSize({ width: 834, height: 1000 });

    await page.getByRole("button", { name: "打开导航" }).click();
    const drawer = page.getByRole("dialog");
    await drawer.getByRole("link", { name: /^消息/ }).click();

    await expect(drawer).toBeHidden();
    await expect(page.getByRole("heading", { name: "消息" }).first()).toBeVisible();
  });

  test("a deep link into a nested route resolves and keeps its section lit", async ({ page }) => {
    await signIn(page);
    // A full page load at a nested path — the thing hash routing never had to
    // handle, and the reason the image needs an SPA fallback.
    await page.goto("/devices/agv-a03");

    // The page titles itself with the vehicle's name, which is what an operator
    // recognises; the id it was deep-linked by sits beside the name (no 「编号」 label).
    const heading = page.getByRole("heading", { name: /a03/i });
    await expect(heading).toBeVisible();
    await expect(heading.locator("xpath=following-sibling::span")).toHaveText("agv-a03");

    // The trail is built from the nesting, and 设备 stays the current section even
    // though the current *page* is the detail page. The id is its own crumb now.
    const trail = page.getByRole("navigation", { name: "面包屑" });
    await expect(trail.getByRole("link", { name: "设备" })).toBeVisible();
    await expect(trail.getByText("agv-a03")).toBeVisible();

    const section = page
      .getByRole("navigation", { name: "主导航" })
      .getByRole("link", { name: "设备", exact: true });
    await expect(section).toHaveAttribute("href", "/devices");
    // Highlighted as the section, but not announced as the current page.
    await expect(section).not.toHaveAttribute("aria-current", "page");
  });

  test("the theme chosen in the session menu survives a reload", async ({ page }) => {
    await signIn(page);
    await page.getByRole("button", { name: /admin/ }).click();
    await page.getByRole("menuitemradio", { name: "深色" }).click();

    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");

    await page.reload();
    // Stamped before the first paint by the inline script in index.html, so this
    // also covers "no flash of the light baseline".
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  });

  test("the wall distinguishes a reconnect from live data and retains its last reading", async ({
    page,
  }) => {
    const connections: WebSocketRoute[] = [];
    let admitReconnect = true;
    await page.routeWebSocket("**/ws", (socket) => {
      connections.push(socket);
      if (!admitReconnect) void socket.close();
    });
    await signIn(page);
    await page.goto("/wall");
    const pill = page.locator(".wall-pill");
    const online = page.locator(".wall-tile").filter({ hasText: "在线设备" });
    await expect(pill).toHaveText("实时");
    const lastReading = await online.locator(".wall-tile-value").textContent();
    expect(lastReading).toMatch(/\d+ \/ \d+/);

    admitReconnect = false;
    await connections.at(-1)!.close();
    await expect(pill).toHaveText("重连中");
    await expect(online.locator(".wall-tile-value")).toHaveText(lastReading!);

    admitReconnect = true;
    await expect(pill).toHaveText("实时");
  });

  test("the wall remeasures messages that arrive after an empty interval", async ({ page }) => {
    let connection: WebSocketRoute | undefined;
    await page.routeWebSocket("**/ws", (socket) => {
      connection = socket;
    });
    await signIn(page);
    await page.setViewportSize({ width: 1920, height: 1080 });
    await page.goto("/wall");
    await expect(page.locator(".wall-pill")).toHaveText("实时");

    const sendSnapshot = (count: number): void => {
      connection!.send(
        JSON.stringify({
          type: "fleet.snapshot",
          payload: {
            devices: Array.from({ length: count }, (_unused, index) => ({
              deviceId: `wall-device-${index}`,
              online: true,
              error_code: { code: 5102, info: "路径规划超时" },
            })),
          },
        }),
      );
    };

    sendSnapshot(0);
    await expect(page.getByText("当前无活跃消息")).toBeVisible();
    sendSnapshot(12);
    const track = page.locator(".wall-alerts-track");
    const alertCount = page.locator(".wall-alerts-count");
    await expect(alertCount).toHaveText("12");
    await page.setViewportSize({ width: 1920, height: 1800 });
    await expect(track).not.toHaveClass(/wall-alerts-track--scroll/);
    await page.setViewportSize({ width: 1920, height: 720 });
    await expect(track).toHaveClass(/wall-alerts-track--scroll/);
    await expect(track.locator("ul[aria-hidden='true']")).toHaveCount(1);
    await page.setViewportSize({ width: 1920, height: 1800 });
    await expect(track).not.toHaveClass(/wall-alerts-track--scroll/);
  });

  test("the wall display renders without the shell", async ({ page }) => {
    await signIn(page);
    await page.goto("/wall");

    // The KPI band, the freshness indicator and the alert panel are the wall's three
    // parts; the 活跃消息 heading is the stable render proof (the h1 is the fleet name).
    await expect(page.getByRole("heading", { name: /活跃消息/ })).toBeVisible();
    await expect(page.locator(".wall-kpi .wall-tile")).toHaveCount(4);
    await expect(page.locator(".wall-pill")).toBeVisible();
    // Non-interactive by requirement (C7): no navigation, no session control, and a
    // <header> scoped inside <main> is not a banner landmark.
    await expect(page.getByRole("navigation")).toHaveCount(0);
    await expect(page.getByRole("banner")).toHaveCount(0);
  });
});
