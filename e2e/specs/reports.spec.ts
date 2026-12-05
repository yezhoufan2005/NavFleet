import { expect, signIn, test } from "../support/fixtures";

// The real test backend has no MongoDB. The keyboard test supplies telemetry so it can
// exercise enabled menu items and verify that the browser actually starts the download.
test.describe("console reports", () => {
  test.beforeEach(async ({ page }) => {
    await signIn(page);
  });

  test("is reachable from the primary navigation", async ({ page }) => {
    await page.goto("/");
    await page
      .getByRole("navigation", { name: "主导航" })
      .getByRole("link", { name: "报表" })
      .click();

    await expect(page).toHaveURL(/\/reports$/);
    await expect(page.getByRole("heading", { name: "报表", level: 2 })).toBeVisible();
  });

  test("explains the empty aggregation and links to 系统 / 状态", async ({ page }) => {
    await page.goto("/reports");

    const main = page.getByRole("main");
    await expect(main.getByText("暂无历史可聚合")).toBeVisible();
    await expect(main.getByRole("link", { name: "系统 / 状态" })).toHaveAttribute(
      "href",
      "/system",
    );
  });

  test("navigates the export menu by keyboard and downloads the selected CSV", async ({ page }) => {
    await page.route("**/api/v1/reports/availability?*", (route) => {
      const params = new URL(route.request().url()).searchParams;
      return route.fulfill({
        json: {
          available: true,
          bucket: "hour",
          timeZone: "UTC",
          devices: [
            {
              deviceId: "agv-01",
              buckets: [
                {
                  bucketStart: params.get("from"),
                  onlineSamples: 9,
                  totalSamples: 10,
                  onlineSeconds: 9,
                  spanSeconds: 10,
                  onlineRatio: 0.9,
                  socMean: 80,
                  socMin: 60,
                },
              ],
            },
          ],
        },
      });
    });
    await page.goto("/reports");
    await expect(page.getByText("暂无历史消息可聚合", { exact: false })).toBeVisible();
    await expect(page.getByTestId("chart-surface")).toHaveCount(2);

    const trigger = page.getByRole("button", { name: "导出", exact: true });
    const menu = page.getByRole("menu");
    const online = menu.getByRole("menuitem", { name: "导出在线率" });
    const battery = menu.getByRole("menuitem", { name: "导出电量" });
    await trigger.focus();
    await page.keyboard.press("Enter");
    await expect(online).toBeFocused();
    await expect(menu.getByRole("menuitem", { name: "导出消息" })).toBeDisabled();
    await page.keyboard.press("ArrowDown");
    await expect(battery).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(menu).toBeHidden();
    await expect(trigger).toBeFocused();

    await page.keyboard.press("ArrowDown");
    await expect(online).toBeFocused();
    const download = page.waitForEvent("download");
    await page.keyboard.press("Enter");
    expect((await download).suggestedFilename()).toBe("navfleet-在线率-12h.csv");
    await expect(menu).toBeHidden();
    await expect(trigger).toBeFocused();
  });
});
