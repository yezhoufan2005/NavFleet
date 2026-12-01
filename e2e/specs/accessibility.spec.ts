import type { Page } from "@playwright/test";
import { expect, signIn, test } from "../support/fixtures";
import { expectAccessible } from "../support/axe";

/**
 * Accessibility net for the console.
 *
 * Separate from `accessibility.spec.ts` because the two frontends ship different
 * surfaces — a shared spec would have to describe both lists and would buy nothing,
 * since a11y is not a parity question. What it *does* share is the standard: WCAG
 * 2.1 A + AA, serious and critical only.
 *
 * Two things here go beyond what the previous console pass does, both because the navigation review
 * asked for them and both because they found real defects the first time they ran:
 *
 * - **Four viewports**, not one. The old pass only ever audited 1440×900, which
 *   leaves the two ends of the scale — a tablet at the duty desk and a 2560 wall —
 *   entirely unchecked.
 * - **Transient states.** An open drawer and an open menu are surfaces too, and the
 *   menu is exactly where the `aria-hidden-focus` defect lived: Reka's default
 *   `modal` told a screen reader the shell was gone while a keyboard could still
 *   tab into it.
 */
/** Signed-in routes, and the heading that proves each one actually rendered. */
const ROUTES: readonly { path: string; heading: string | RegExp }[] = [
  { path: "/", heading: "总览" },
  { path: "/devices", heading: "设备" },
  // Case-insensitive because the detail page titles itself with the *vehicle's
  // name* ("A03 巡检车") once the fleet is loaded, and falls back to "设备 agv-a03"
  // for an id the fleet does not carry. Either is a resolved page.
  { path: "/devices/agv-a03", heading: /a03/i },
  // The playback tab, by URL rather than by clicking through — it is the surface that
  // carries the unlabelled-by-design controls (a range slider and a speed combobox),
  // and an unnamed slider is exactly the critical axe found on the old history
  // page. Auditing 实时 would never reach it.
  { path: "/devices/agv-a03/playback", heading: /a03/i },
  // 消息史 is a list of severity badges and dated rows — its own surface, and the one
  // where "still running" has to read as a word rather than a colour.
  { path: "/devices/agv-a03/alerts", heading: /a03/i },
  { path: "/alerts", heading: "消息" },
  // 消息史 is now a real-route tab of 消息 (/alerts/history): its own surface, and the one where
  // "still running" reads as a word rather than a colour, plus an in-text link in the empty state.
  { path: "/alerts/history", heading: "消息" },
  { path: "/reports", heading: "报表" },
  // 系统 (系统状态 tab) carries a data table and a row of state badges; 场景 (a 部署 tab) carries a
  // badge per map resource. Both are heavy diagnostic/config surfaces worth auditing on their own.
  { path: "/system", heading: "系统" },
  { path: "/deploy/scenes", heading: "部署" },
  // 用户: its own top-level section (information architecture), and the first surface to carry the secondary
  // tab strip — a second `nav` landmark that has to stay named and reachable.
  { path: "/access", heading: "用户" },
  { path: "/no-such-page", heading: "页面不存在" },
  // 大屏值班: shell-less, non-interactive. Its h1 is the (deployment-defined) fleet name,
  // so the render proof targets the always-present 活跃消息 panel heading instead.
  { path: "/wall", heading: /活跃消息/ },
];

// Audit the remaining leaf routes at the representative desktop width in both themes.
const DESKTOP_ROUTES = [
  { path: "/devices/agv-a03/charts", heading: /a03/i },
  { path: "/alerts/rules", heading: "消息" },
  { path: "/reports/schedules", heading: "报表" },
  { path: "/access/roles", heading: "用户" },
  { path: "/access/groups", heading: "用户" },
  { path: "/deploy", heading: "部署" },
  { path: "/deploy/formations", heading: "部署" },
  { path: "/deploy/codebook", heading: "部署" },
  { path: "/system/audit", heading: "系统" },
  { path: "/system/notify", heading: "系统" },
  { path: "/profile", heading: "个人中心" },
] as const;

/**
 * The viewport scale, both ends included. `wall` (2560) is where the large type scale is
 * meant to take over, and 1024 is the first width where the sidebar is still a rail.
 */
const VIEWPORTS: readonly { label: string; width: number; height: number }[] = [
  { label: "平板 1024", width: 1024, height: 768 },
  { label: "笔记本 1440", width: 1440, height: 900 },
  { label: "值班台 1920", width: 1920, height: 1080 },
  { label: "墙面 2560", width: 2560, height: 1440 },
];

/** Seed the theme before boot; an init script re-runs on every navigation. */
const useTheme = async (page: Page, theme: "light" | "dark"): Promise<void> => {
  await page.addInitScript((value) => window.localStorage.setItem("navfleet:theme", value), theme);
};

for (const theme of ["light", "dark"] as const) {
  const label = theme === "dark" ? "深色" : "浅色";

  test.describe(`accessibility — ${label}`, () => {
    test("the login form has no serious or critical violations", async ({ page }) => {
      await useTheme(page, theme);
      await page.goto("/");
      await expect(page.getByText("请登录以访问车队监控台")).toBeVisible();
      // Guard the premise: without this a broken theme preference would silently
      // audit the light tokens twice and report a false pass.
      if (theme === "dark") {
        await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
      }

      await expectAccessible(page, `登录页 — ${label}`);
    });

    /**
     * One test per viewport rather than one test for the whole grid.
     *
     * `ROUTES.length × VIEWPORTS.length` axe analyses — **12 × 4 = 48** as this file
     * stands — and axe is not fast: as one test that is a couple of minutes against a
     * 45s budget, and on a cold CI runner it started timing out, with a timeout that
     * says nothing about which route or which width was slow. Split, each test does
     * `ROUTES.length` analyses, gets its own budget, and names the viewport in its own
     * title when it fails.
     *
     * (The arithmetic here said "eight routes … 32 … eight analyses" while `ROUTES`
     * had grown to twelve, i.e. the budget was reasoned against 2/3 of the real work.
     * Stated against the array lengths now, so the next route added does not silently
     * invalidate the reasoning.)
     */
    for (const viewport of VIEWPORTS) {
      test(`every route is clean at ${viewport.label}`, async ({ page }) => {
        await useTheme(page, theme);
        await signIn(page);
        await page.setViewportSize({
          width: viewport.width,
          height: viewport.height,
        });

        const routes = viewport.width === 1440 ? [...ROUTES, ...DESKTOP_ROUTES] : ROUTES;
        for (const route of routes) {
          await page.goto(route.path);
          await expect(page).toHaveURL((url) => url.pathname === route.path);
          await expect(page.getByRole("heading", { name: route.heading }).first()).toBeVisible();
          await expectAccessible(page, `${route.path} @ ${viewport.label} — ${label}`);
        }
      });
    }

    test("the open drawer and the open session menu are clean", async ({ page }) => {
      await useTheme(page, theme);
      await signIn(page);

      // The drawer only exists below `lg`.
      await page.setViewportSize({ width: 834, height: 1000 });
      await page.goto("/devices");
      await page.getByRole("button", { name: "打开导航" }).click();
      await expect(page.getByRole("dialog")).toBeVisible();
      await expectAccessible(page, `抽屉打开 — ${label}`);

      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto("/");
      await page.getByRole("button", { name: /admin/ }).click();
      await expect(page.getByRole("menu")).toBeVisible();
      await expectAccessible(page, `会话菜单打开 — ${label}`);

      await page.goto("/deploy/formations");
      await page.getByRole("button", { name: "新增编队" }).click();
      const dialog = page.getByRole("dialog", { name: "新增编队" });
      await dialog.getByRole("button", { name: "保存" }).click();
      await expect(dialog.getByText("请输入编队 ID")).toBeVisible();
      await expectAccessible(page, `编队编辑校验 — ${label}`);
    });
  });
}
