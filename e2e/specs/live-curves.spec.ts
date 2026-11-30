import { expect, signIn, test } from "../support/fixtures";
import { SEEDED_DEVICES } from "../support/seed";

test("both live curves cover the recent window after navigation and reload", async ({ page }) => {
  await signIn(page);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.route("**/api/v1/devices/*/history?*", async (route) => {
    const params = new URL(route.request().url()).searchParams;
    const to = Date.parse(params.get("to")!);
    const samples = Array.from({ length: 900 }, (_, index) => ({
      ts: new Date(to - (900 - index) * 1000).toISOString(),
      measurements: { vehicleInfo: { speed: 1 + index / 1000, soc: 80 - index / 1000 } },
    }));
    const sampled = params.get("sampling") === "even";
    await route.fulfill({
      json: {
        deviceId: SEEDED_DEVICES[0].deviceId,
        items: sampled
          ? samples.filter((_, index) => index % 2 === 0 || index === 899).reverse()
          : samples.slice(-500).reverse(),
        total: 900,
        sampled,
      },
    });
  });

  await page.goto(`/devices/${SEEDED_DEVICES[0].deviceId}/charts`);
  for (let visit = 0; visit < 2; visit += 1) {
    await expect(page.getByTestId("chart-surface")).toHaveCount(2);
    await expect(page.locator('[data-testid="chart-surface"] canvas')).toHaveCount(2);
    // Read the actual canvas chart's data, so a correct request with an incomplete plotted window
    // still fails. The dev server serves the same ECharts registry used by these components.
    await expect
      .poll(async () =>
        page.evaluate(async () => {
          const modulePath = "/src/components/charts/timeSeriesOption.ts";
          const { echarts } = (await import(modulePath)) as {
            echarts: {
              getInstanceByDom(surface: HTMLElement):
                | {
                    getOption(): {
                      series: { data: [number, number][] }[];
                      xAxis: { min: number; max: number }[];
                    };
                  }
                | undefined;
            };
          };
          return Array.from(
            document.querySelectorAll<HTMLElement>('[data-testid="chart-surface"]'),
          ).map((surface) => {
            const option = echarts.getInstanceByDom(surface)?.getOption();
            if (!option) return false;
            const data = option.series[0]?.data;
            if (!data?.length) return false;
            const { min, max } = option.xAxis[0]!;
            return data[0]![0] <= min + 30_000 && data.at(-1)![0] >= max - 30_000;
          });
        }),
      )
      .toEqual([true, true]);
    if (visit === 0) await page.reload();
  }
});
