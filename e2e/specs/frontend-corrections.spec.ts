import { expect, signIn, test } from "../support/fixtures";
import { SEEDED_ALERTING, SEEDED_DEVICES } from "../support/seed";
import type { AlertDispositionsResponse } from "@navfleet/shared";

// Geometry is checked against the live chart's rendered layout, not only its option object.
for (const theme of ["light", "dark"] as const) {
  for (const width of [834, 1024, 1440, 1920]) {
    test(`report corrections at ${width}px in ${theme}`, async ({ page }) => {
      await page.emulateMedia({ reducedMotion: "reduce", colorScheme: theme });
      await signIn(page);
      await page.setViewportSize({ width, height: 1000 });
      await page.evaluate((value) => {
        document.documentElement.dataset.theme = value;
      }, theme);
      await page.route("**/api/v1/reports/alerts?*", (route) =>
        route.fulfill({
          json: {
            available: true,
            total: 24,
            bySeverity: { critical: 0, warning: 0, notice: 24 },
            topDevices: [],
            daily: [],
            claimRate: 0,
            ignoreRate: 0,
            autoRecoverRate: 0,
            durationBuckets: [],
            duration: { count: 0, meanMs: null, p50Ms: null },
            topTypes: Array.from({ length: 24 }, (_, index) => ({
              title:
                index === 0
                  ? "P01 配料车"
                  : `需要截断的超长消息类型名称${"很长的描述".repeat(12)}-${index}`,
              code: null,
              detail: "",
              severity: "notice",
              count: 24 - index,
            })),
          },
        }),
      );
      await page.route("**/api/v1/reports/availability?*", (route) =>
        route.fulfill({
          json: {
            available: true,
            bucket: "hour",
            timeZone: "UTC",
            devices: Array.from({ length: 24 }, (_, index) => ({
              deviceId: `agv-${String(index + 1).padStart(2, "0")}`,
              buckets: [
                {
                  bucketStart: new URL(route.request().url()).searchParams.get("from"),
                  totalSamples: 10,
                  onlineSamples: 9,
                  onlineSeconds: 9,
                  spanSeconds: 10,
                  onlineRatio: 0.9,
                  socMean: 80,
                  socMin: 70,
                  socMax: 90,
                },
              ],
            })),
          },
        }),
      );
      await page.goto("/reports");
      await expect(page.getByRole("button", { name: "刷新", exact: true })).toBeVisible();
      await expect(page.getByRole("button", { name: "导出", exact: true })).toHaveText(/导出\s*↗/);
      const surface = page.locator("[data-testid='bar-surface'][aria-label^='高频消息类型']");
      const figure = surface.locator("../..");
      await expect(surface.locator("canvas")).toHaveCount(1);
      const selector = figure.getByRole("combobox", { name: "显示的消息类型数量" });
      for (const [label, count] of [
        ["Top 5", 5],
        ["Top 10", 10],
        ["Top 20", 20],
        ["全部", 24],
      ] as const) {
        await selector.click();
        await page.getByRole("option", { name: label, exact: true }).click();
        const readGeometry = () =>
          surface.evaluate(async (element) => {
            interface Graphic {
              type: string;
              style?: { text?: string };
              getBoundingRect(): { x: number; y: number; width: number; height: number };
              getComputedTransform(): number[] | null;
            }
            interface Chart {
              getZr(): {
                storage: { getDisplayList(): { type: string; style?: { text?: string } }[] };
              };
              getModel(): {
                getSeriesByIndex(index: number): {
                  getData(): {
                    count(): number;
                    getItemLayout(index: number): { y: number; height: number };
                  };
                };
                getComponent(type: string, index: number): unknown;
              };
              getViewOfComponentModel(model: unknown): {
                group: { traverse(visitor: (graphic: Graphic) => void): void };
              };
            }
            const path = "/src/components/charts/categoryBarOption.ts";
            const runtime = (await import(path)) as {
              echarts: { getInstanceByDom(element: Element): Chart | undefined };
            };
            const chart = runtime.echarts.getInstanceByDom(element);
            if (!chart) throw new Error("Missing rendered chart");
            const data = chart.getModel().getSeriesByIndex(0).getData();
            const bars = Array.from({ length: data.count() }, (_, index) =>
              data.getItemLayout(index),
            );
            const labels: {
              text: string;
              left: number;
              top: number;
              right: number;
              bottom: number;
            }[] = [];
            for (const axis of ["xAxis", "yAxis"]) {
              const model = chart.getModel().getComponent(axis, 0);
              chart.getViewOfComponentModel(model).group.traverse((graphic) => {
                if (graphic.type !== "text") return;
                const rect = graphic.getBoundingRect();
                const matrix = graphic.getComputedTransform() ?? [1, 0, 0, 1, 0, 0];
                const corners = [
                  [rect.x, rect.y],
                  [rect.x + rect.width, rect.y],
                  [rect.x, rect.y + rect.height],
                  [rect.x + rect.width, rect.y + rect.height],
                ];
                const xs = corners.map(([x, y]) => matrix[0]! * x! + matrix[2]! * y! + matrix[4]!);
                const ys = corners.map(([x, y]) => matrix[1]! * x! + matrix[3]! * y! + matrix[5]!);
                labels.push({
                  text: graphic.style?.text ?? "",
                  left: Math.min(...xs),
                  top: Math.min(...ys),
                  right: Math.max(...xs),
                  bottom: Math.max(...ys),
                });
              });
            }
            return {
              count: data.count(),
              normalLabel: chart
                .getZr()
                .storage.getDisplayList()
                .some((item) => item.type === "tspan" && item.style?.text === "P01 配料车"),
              bars,
              labels,
              width: element.clientWidth,
              height: element.clientHeight,
              viewportHeight: element.parentElement?.clientHeight,
              horizontalOverflow:
                (element.parentElement?.scrollWidth ?? 0) -
                (element.parentElement?.clientWidth ?? 0),
            };
          });
        await expect
          .poll(async () => {
            const state = await readGeometry();
            return {
              count: state.count,
              height: state.height,
              pitches: state.bars
                .slice(1)
                .map((bar, index) => Math.round(Math.abs(bar.y - state.bars[index]!.y) * 10) / 10),
            };
          })
          .toEqual({
            count,
            height: Math.max(240, count * 32 + 40),
            pitches: Array.from({ length: count - 1 }, () => 32),
          });
        const geometry = await readGeometry();
        expect(geometry.count).toBe(count);
        expect(geometry.normalLabel).toBe(true);
        expect(geometry.labels.length).toBeGreaterThan(0);
        expect(
          geometry.bars
            .slice(1)
            .every((bar, index) => Math.abs(Math.abs(bar.y - geometry.bars[index]!.y) - 32) < 0.1),
          `${label}: y=${geometry.bars.map((bar) => bar.y).join(",")}; surface=${geometry.height}`,
        ).toBe(true);
        expect(geometry.viewportHeight).toBe(240);
        expect(geometry.horizontalOverflow).toBe(0);
        expect(geometry.bars.every((bar) => Math.abs(Math.abs(bar.height) - 20) < 0.1)).toBe(true);
        expect(
          geometry.bars.every((bar) => bar.y >= 0 && bar.y + bar.height <= geometry.height),
        ).toBe(true);
        for (const text of geometry.labels) {
          expect(text.top, `${label}: ${text.text}`).toBeGreaterThanOrEqual(-1);
          expect(text.bottom, `${label}: ${text.text}`).toBeLessThanOrEqual(geometry.height + 1);
          expect(text.left, `${label}: ${text.text}`).toBeGreaterThanOrEqual(-1);
          expect(text.right, `${label}: ${text.text}`).toBeLessThanOrEqual(geometry.width + 1);
        }
      }
      const details = page.locator("details").filter({ hasText: "按设备明细" });
      await details.locator("summary").click();
      const head = details.locator("[data-table-head]");
      const body = details.locator("[data-table-body]");
      const headerBox = await head.boundingBox();
      const bodyBox = await body.boundingBox();
      expect(headerBox).not.toBeNull();
      expect(bodyBox).not.toBeNull();
      expect(bodyBox!.y).toBeGreaterThanOrEqual(headerBox!.y + headerBox!.height - 1);
      await expect(details.getByRole("button")).toHaveCount(5);
      await expect(details.getByRole("columnheader")).toHaveCount(6);
      const positions = await details.evaluate((element) => {
        const header = Array.from(
          element.querySelectorAll<HTMLElement>("[data-table-head] th"),
          (cell) => cell.getBoundingClientRect().x,
        );
        const row = Array.from(
          element.querySelectorAll<HTMLElement>("[data-table-body] tbody tr:first-child td"),
          (cell) => cell.getBoundingClientRect().x,
        );
        return { header, row };
      });
      expect(positions.row).toHaveLength(6);
      positions.row.forEach((x, index) =>
        expect(Math.abs(x - positions.header[index]!)).toBeLessThan(1),
      );
      const deviceFilter = page.getByRole("button", { name: "设备筛选" });
      await deviceFilter.click();
      const popup = page.getByRole("checkbox").first().locator("..");
      const triggerBox = await deviceFilter.boundingBox();
      const popupBox = await popup.boundingBox();
      expect(popupBox!.width).toBeCloseTo(triggerBox!.width, 0);
      await page.keyboard.press("Escape");
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
      ).toBe(true);
    });
  }
}

for (const theme of ["light", "dark"] as const) {
  test(`device, map, message and session corrections in ${theme}`, async ({ page }) => {
    test.setTimeout(90_000);
    await page.emulateMedia({ reducedMotion: "reduce", colorScheme: theme });
    await signIn(page);
    // Restore the seeded messages without adding devices to the suite's shared fleet.
    const response = await page.request.get("/api/v1/alerts/dispositions");
    expect(response.ok()).toBe(true);
    const { items } = (await response.json()) as AlertDispositionsResponse;
    for (const item of items.filter(
      (item) => item.deviceId === SEEDED_ALERTING.deviceId && item.ignoredBy,
    )) {
      const restored = await page.request.post("/api/v1/alerts/unignore", {
        data: {
          deviceId: item.deviceId,
          alertId: item.alertId,
          version: item.version,
          firstSeenAt: item.firstSeenAt,
        },
      });
      expect(restored.ok()).toBe(true);
    }
    await page.route("**/api/v1/devices/*/history?*", (route) =>
      route.fulfill({ json: { items: [] } }),
    );
    for (const width of [834, 1024, 1440, 1920]) {
      const capture = async (name: string): Promise<void> => {
        if (width === 1440) await page.screenshot({ path: test.info().outputPath(`${name}.png`) });
      };
      await page.setViewportSize({ width, height: 1000 });
      await page.goto(`/devices/${SEEDED_DEVICES[0].deviceId}`);
      await expect(page.getByTestId("device-panels").locator("h3")).toHaveText([
        "状态",
        "场景",
        "限速",
        "任务",
        "位姿",
        "GPS",
      ]);
      await page.getByRole("link", { name: "曲线", exact: true }).click();
      await expect(page.getByRole("status").filter({ hasText: "正在等待实时数据" })).toHaveCount(2);
      const plots = page.getByTestId("chart-surface");
      await expect(plots.locator("canvas")).toHaveCount(2);
      for (const plot of await plots.all()) {
        const axis = await plot.evaluate(async (element) => {
          const path = "/src/components/charts/timeSeriesOption.ts";
          const runtime = (await import(path)) as {
            echarts: {
              getInstanceByDom(element: Element):
                | {
                    getOption(): {
                      yAxis: { show: boolean; name: string; splitLine: { show: boolean } }[];
                    };
                  }
                | undefined;
            };
          };
          return runtime.echarts.getInstanceByDom(element)?.getOption().yAxis[0];
        });
        expect(axis?.show).toBe(false);
        expect(axis?.name ?? "").toBe("");
        expect(axis?.splitLine.show).toBe(false);
      }
      await capture("waiting-curves");
      await page.goto("/devices");
      await page.getByRole("button", { name: "地图", exact: true }).click();
      await page.getByRole("button", { name: "ROS", exact: true }).click();
      const stage = page.getByRole("img", { name: "ROS 场景地图" });
      await expect(stage).toBeVisible();
      const mapBox = await stage.boundingBox();
      await stage.click({ position: { x: mapBox!.width * 0.75, y: mapBox!.height * 0.5 } });
      expect(await stage.evaluate((element) => getComputedStyle(element).outlineStyle)).toBe(
        "none",
      );
      const legendBox = await page.locator("[data-position-legend]").boundingBox();
      expect(mapBox!.x + mapBox!.width - legendBox!.x - legendBox!.width).toBeCloseTo(8, 0);
      expect(mapBox!.y + mapBox!.height - legendBox!.y - legendBox!.height).toBeCloseTo(8, 0);
      await capture("ros-map");
      await page
        .getByRole("banner")
        .getByRole("button", { name: /管理员$/ })
        .click();
      const menu = page.getByRole("menu");
      await expect(menu).toContainText(`主题 · ${theme === "dark" ? "深色" : "浅色"}`);
      await expect(menu).toContainText("告警音量");
      for (const name of ["跟随系统", "浅色", "深色"]) {
        await expect(
          menu.getByRole("menuitemradio", { name, exact: true }).locator("svg"),
        ).toHaveCount(1);
      }
      await capture("session-menu");
      await page.keyboard.press("Escape");
      await page.goto("/deploy/codebook");
      await expect(page.getByRole("button", { name: "导出 ↗", exact: true })).toBeVisible();
      await expect(page.getByRole("button", { name: "导入 ↙", exact: true })).toBeVisible();
      await page.goto("/alerts");
      const selectable = page.locator("input[type='checkbox']:not(:disabled)").first();
      await expect(selectable).toBeVisible();
      await selectable.check();
      const filterBar = page.getByRole("region", { name: "筛选", exact: true });
      await expect(filterBar.getByText(/已选\s*1\s*条/)).toBeVisible();
      await expect(filterBar.getByRole("button", { name: "清理选中", exact: true })).toBeVisible();
      const actions = page.getByRole("group", { name: "批量处理消息" });
      const selectedAction = actions.getByRole("button", { name: /忽略选中\s*1\s*条/ });
      await expect(selectedAction).toBeVisible();
      const actionBox = await actions.boundingBox();
      const titleBox = await page.getByRole("heading", { name: "消息", level: 2 }).boundingBox();
      expect(actionBox!.x).toBeGreaterThan(titleBox!.x + titleBox!.width);
      const ignoreFiltered = actions.getByRole("button", { name: /忽略筛选\s*\d+\s*条/ });
      await expect(ignoreFiltered).toHaveClass(/bg-brand/);
      await capture("message-actions");
      await filterBar.getByRole("button", { name: "清理选中", exact: true }).click();
      await expect(filterBar.getByText(/已选\s*1\s*条/)).toHaveCount(0);
    }
  });
}
