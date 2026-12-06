import { expect, signIn, test } from "../support/fixtures";

for (const theme of ["light", "dark"] as const) {
  for (const width of [834, 1440]) {
    test(`device ranking keeps a normal name whole at ${width}px in ${theme}`, async ({ page }) => {
      await page.emulateMedia({ reducedMotion: "reduce", colorScheme: theme });
      await signIn(page);
      await page.setViewportSize({ width, height: 1000 });
      const start = new Date(Date.now() - 60_000).toISOString();
      const end = new Date().toISOString();
      await page.route("**/api/v1/alerts?*", (route) =>
        route.fulfill({
          json: {
            // Give the normal label the highest count so it appears at every Top-N.
            items: Array.from({ length: 25 }, (_, index) => ({
              eventKey: `rank-${index === 24 ? 0 : index}:event-${index}`,
              deviceId: `rank-${index === 24 ? 0 : index}`,
              deviceName:
                index === 0 || index === 24
                  ? "P01 配料车"
                  : `需要截断的设备名称${"很长".repeat(20)}-${index}`,
              severity: "notice",
              title: "测试消息",
              detail: "用于验证排行布局",
              firstSeenAt: start,
              clearedAt: end,
              ts: start,
              active: false,
              ignoredBy: null,
            })),
          },
        }),
      );
      await page.goto("/alerts/history");
      const surface = page.locator("[data-testid='stacked-bar-surface'][aria-label^='按设备分布']");
      await expect(surface.locator("canvas")).toHaveCount(1);
      const figure = surface.locator("../..");
      const selector = figure.getByRole("combobox");
      for (const label of ["Top 5", "Top 10", "Top 20", "全部"]) {
        await selector.click();
        await page.getByRole("option", { name: label, exact: true }).click();
        await expect
          .poll(async () =>
            surface.evaluate(async (element) => {
              interface Chart {
                getOption(): {
                  grid: { left: number }[];
                  yAxis: { axisLabel: { width: number } }[];
                };
                getZr(): {
                  storage: {
                    getDisplayList(): { type: string; style?: { text?: string; font?: string } }[];
                  };
                };
              }
              const path = "/src/components/charts/stackedBarOption.ts";
              const runtime = (await import(path)) as {
                echarts: { getInstanceByDom(element: Element): Chart | undefined };
              };
              const chart = runtime.echarts.getInstanceByDom(element);
              if (!chart) return null;
              const option = chart.getOption();
              const text = chart
                .getZr()
                .storage.getDisplayList()
                .filter((item) => item.type === "tspan")
                .map((item) => item.style?.text ?? "");
              return {
                left: option.grid[0]?.left,
                labelWidth: option.yAxis[0]?.axisLabel.width,
                normal: text.includes("P01 配料车"),
                truncated: text.some((value) => value.includes("…")),
              };
            }),
          )
          .toEqual({ left: 80, labelWidth: 64, normal: true, truncated: true });
      }
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
      ).toBe(true);
    });
  }
}
