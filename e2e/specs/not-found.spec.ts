import { expect, signIn, test } from "../support/fixtures";

/**
 * An unknown address: a mistyped or stale link *says so* rather than being
 * redirected to the landing page — a silent redirect reads as "the application
 * ignored what I typed" and hides the cause — and the shell around it stays usable.
 */
// Anchored patterns: the 消息 item carries a badge count in its accessible name, and a
// bare substring would also match the not-found view's own 返回总览 link.
const NAV_LINKS = [/^总览$/, /^设备$/, /^消息/, /^报表$/, /^用户$/, /^系统$/];

test.describe("unknown routes", () => {
  test("renders the not-found view inside an intact shell", async ({
    page,
  }) => {
    await signIn(page);
    await page.goto("/no-such-page");

    await expect(
      page.getByRole("heading", { name: "页面不存在" }),
    ).toBeVisible();
    // The address is echoed back as the user would read it.
    await expect(
      page.getByText("/no-such-page", { exact: true }),
    ).toBeVisible();

    // Header, navigation and the session control survive the unknown route.
    await expect(page.getByRole("banner")).toContainText("智能车队监控平台");
    for (const link of NAV_LINKS) {
      await expect(
        page.getByRole("link", { name: link }),
        `nav link ${String(link)}`,
      ).toBeVisible();
    }

    await page.getByRole("link", { name: "返回总览" }).click();
    await expect(
      page.getByRole("heading", { name: "总览" }).first(),
    ).toBeVisible();
  });
});
