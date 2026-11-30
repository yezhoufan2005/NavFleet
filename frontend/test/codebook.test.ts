import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { createMemoryHistory, createRouter } from "vue-router";
import type { Router } from "vue-router";
import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import { fleetApi } from "@/lib/fleet";
import { DEFAULT_REPORT_CODES, type ReportCodeEntry } from "@navfleet/shared";
import CodebookView from "@/views/admin/CodebookView.vue";
import { useCodebook, __resetCodebook } from "@/composables/useCodebook";
import { useAuth, __resetAuth } from "@/composables/useAuth";

/**
 * 报码字典 — the admin page and the composable behind it.
 *
 * The page renders the table **in effect** (built-in ⊕ deployment codebook), exports it as a
 * file, and imports a replacement. The composable is a module-level singleton, so every case
 * resets it; the point of most cases is which path a given file takes, not merely that
 * something rendered.
 */
enableAutoUnmount(afterEach);

const ENTRY: ReportCodeEntry = {
  code: 2302,
  channel: "warning",
  subsystem: "power",
  label: "本厂电池偏高",
  description: "低于本厂阈值",
  hint: "推去充电区",
  impact: "urgent",
};

const routerFor = (): Router =>
  createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: "/deploy/codebook", component: CodebookView },
      { path: "/:rest(.*)*", component: { template: "<i />" } },
    ],
  });

const mountView = async () => {
  const router = routerFor();
  await router.push("/deploy/codebook");
  await router.isReady();
  const wrapper = mount(CodebookView, { global: { plugins: [router] } });
  await flushPromises();
  return wrapper;
};

beforeEach(() => {
  __resetCodebook();
  localStorage.clear();
});

afterEach(() => {
  vi.restoreAllMocks();
  __resetAuth();
});

describe("useCodebook", () => {
  it("loads the table in effect and describes a device against it", async () => {
    vi.spyOn(fleetApi, "getCodebook").mockResolvedValue({ items: [ENTRY] });
    const codebook = useCodebook();
    await codebook.load();

    expect(codebook.status.value).toBe("ready");
    const rows = codebook.describeDevice({
      errorCode: { code: 0, info: "", stamp: null },
      warningCode: { code: 2302, info: "现场原文", stamp: null },
      infoCode: { code: 0, info: "", stamp: null },
    });
    expect(rows[0]?.described.label).toBe("本厂电池偏高");
  });

  it("keeps the built-in table and reports error when the fetch fails", async () => {
    vi.spyOn(fleetApi, "getCodebook").mockRejectedValue(new Error("HTTP 503"));
    const codebook = useCodebook();
    await codebook.load();

    expect(codebook.status.value).toBe("error");
    // A code still resolves — against the built-in table.
    const rows = codebook.describeDevice({
      errorCode: { code: 5102, info: "", stamp: null },
      warningCode: { code: 0, info: "", stamp: null },
      infoCode: { code: 0, info: "", stamp: null },
    });
    expect(rows[0]?.described.label).toBe("路径规划超时");
  });

  it("ignores a stale response when a forced load succeeds first", async () => {
    let resolveOld!: (result: { items: ReportCodeEntry[] }) => void;
    const old = new Promise<{ items: ReportCodeEntry[] }>((resolve) => (resolveOld = resolve));
    vi.spyOn(fleetApi, "getCodebook")
      .mockReturnValueOnce(old)
      .mockResolvedValueOnce({ items: [ENTRY] });
    const codebook = useCodebook();
    const first = codebook.load();
    await codebook.load(true);
    resolveOld({ items: [] });
    await first;

    expect(codebook.status.value).toBe("ready");
    expect(codebook.entries.value).toEqual([ENTRY]);
  });

  it("adopts the merged table an import returns over an in-flight read", async () => {
    let resolveOld!: (result: { items: ReportCodeEntry[] }) => void;
    vi.spyOn(fleetApi, "getCodebook").mockReturnValueOnce(
      new Promise((resolve) => (resolveOld = resolve)),
    );
    vi.spyOn(fleetApi, "importCodebook").mockResolvedValue({ items: [ENTRY] });
    const codebook = useCodebook();
    const first = codebook.load();
    await codebook.importCodebook([ENTRY]);
    resolveOld({ items: [] });
    await first;

    expect(codebook.entries.value).toEqual([ENTRY]);
  });
});

describe("CodebookView", () => {
  it("renders the table in effect", async () => {
    vi.spyOn(fleetApi, "getCodebook").mockResolvedValue({ items: [ENTRY] });
    const wrapper = await mountView();

    expect(wrapper.text()).toContain("本厂电池偏高");
    expect(wrapper.text()).toContain("2302");
  });

  it("keeps the table visible after a refresh fails and retries in place", async () => {
    const getCodebook = vi.spyOn(fleetApi, "getCodebook").mockResolvedValue({ items: [ENTRY] });
    const wrapper = await mountView();
    const codebook = useCodebook();
    getCodebook.mockRejectedValueOnce(new Error("HTTP 503"));
    await codebook.load(true);

    expect(wrapper.text()).toContain("本厂电池偏高");
    expect(wrapper.get('[role="alert"]').text()).toContain("刷新失败，仍显示上次结果");

    getCodebook.mockResolvedValueOnce({ items: [{ ...ENTRY, label: "恢复后的报码" }] });
    await wrapper
      .findAll("button")
      .find((button) => button.text().trim() === "重试")!
      .trigger("click");

    expect(wrapper.text()).toContain("恢复后的报码");
    expect(wrapper.find('[role="alert"]').exists()).toBe(false);
  });

  it("exports the current table as a JSON blob", async () => {
    vi.spyOn(fleetApi, "getCodebook").mockResolvedValue({ items: [ENTRY] });
    const createObjectURL = vi.fn((_blob: Blob) => "blob:codebook");
    const revokeObjectURL = vi.fn();
    vi.stubGlobal("URL", { ...URL, createObjectURL, revokeObjectURL });
    const wrapper = await mountView();

    const exportButton = wrapper.findAll("button").find((button) => button.text().includes("导出"));
    await exportButton?.trigger("click");

    expect(createObjectURL).toHaveBeenCalledOnce();
    expect(createObjectURL.mock.calls[0]?.[0]).toBeInstanceOf(Blob);
  });

  it("imports a valid file: validates, PUTs, and adopts the result", async () => {
    vi.spyOn(fleetApi, "getCodebook").mockResolvedValue({ items: [] });
    const importSpy = vi.spyOn(fleetApi, "importCodebook").mockResolvedValue({ items: [ENTRY] });
    const wrapper = await mountView();

    const file = new File([JSON.stringify([ENTRY])], "codebook.json", {
      type: "application/json",
    });
    // jsdom's File.text() is unreliable across versions; pin it to the file's own content.
    Object.defineProperty(file, "text", {
      value: () => Promise.resolve(JSON.stringify([ENTRY])),
    });
    const input = wrapper.find('input[type="file"]');
    Object.defineProperty(input.element, "files", {
      value: [file],
      configurable: true,
    });
    await input.trigger("change");
    await flushPromises();

    // Nothing is written until the preview is confirmed.
    expect(importSpy).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain("新增 1 条：2302");
    const confirm = [...document.body.querySelectorAll("button")].find(
      (button) => button.textContent?.trim() === "导入",
    );
    confirm?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await flushPromises();
    expect(importSpy).toHaveBeenCalledWith([ENTRY]);
  });

  it("previews changed and removed custom codes, and writes nothing when cancelled", async () => {
    const custom = { ...ENTRY, code: 2988, label: "自定义" };
    vi.spyOn(fleetApi, "getCodebook").mockResolvedValue({
      items: [ENTRY, custom],
    });
    const importSpy = vi.spyOn(fleetApi, "importCodebook");
    const wrapper = await mountView();
    const next = [{ ...ENTRY, label: "改过" }];
    const file = new File([JSON.stringify(next)], "codebook.json");
    Object.defineProperty(file, "text", {
      value: () => Promise.resolve(JSON.stringify(next)),
    });
    const input = wrapper.find('input[type="file"]');
    Object.defineProperty(input.element, "files", {
      value: [file],
      configurable: true,
    });
    await input.trigger("change");
    await flushPromises();

    expect(document.body.textContent).toContain("修改 1 条：2302");
    expect(document.body.textContent).toContain("删除自定义码 1 条：2988");
    const cancel = [...document.body.querySelectorAll("button")].find(
      (button) => button.textContent?.trim() === "取消",
    );
    cancel?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await flushPromises();
    expect(importSpy).not.toHaveBeenCalled();
  });

  it("rejects an invalid file client-side and never calls the API", async () => {
    vi.spyOn(fleetApi, "getCodebook").mockResolvedValue({ items: [] });
    const importSpy = vi.spyOn(fleetApi, "importCodebook");
    const wrapper = await mountView();

    const file = new File([JSON.stringify([{ ...ENTRY, code: 0 }])], "bad.json", {
      type: "application/json",
    });
    Object.defineProperty(file, "text", {
      value: () => Promise.resolve(JSON.stringify([{ ...ENTRY, code: 0 }])),
    });
    const input = wrapper.find('input[type="file"]');
    Object.defineProperty(input.element, "files", {
      value: [file],
      configurable: true,
    });
    await input.trigger("change");
    await flushPromises();

    expect(importSpy).not.toHaveBeenCalled();
    expect(wrapper.find('[role="alert"]').exists()).toBe(true);
  });
});

describe("CodebookView — row editing (codebook:write)", () => {
  const asWriter = (): void => {
    const auth = useAuth();
    auth.state.status = "authenticated";
    auth.state.user = { username: "admin", role: "admin" };
    auth.state.capabilities = ["codebook:write"];
  };
  const submitBodyForm = async () => {
    document.body.querySelector("form")?.dispatchEvent(new Event("submit"));
    await flushPromises();
  };
  const clickRowButton = async (wrapper: Awaited<ReturnType<typeof mountView>>, label: string) => {
    await wrapper
      .findAll("button")
      .find((button) => button.text().trim() === label)!
      .trigger("click");
    await flushPromises();
  };

  it("hides the row-edit affordances without codebook:write", async () => {
    vi.spyOn(fleetApi, "getCodebook").mockResolvedValue({ items: [ENTRY] });
    const wrapper = await mountView();
    expect(wrapper.findAll("button").some((b) => b.text().includes("新建报码"))).toBe(false);
    expect(wrapper.findAll("button").some((b) => b.text().trim() === "编辑")).toBe(false);
  });

  it("offers no create or import until the table in effect has loaded", async () => {
    // Before the load, `entries` is the built-in table; saving it would drop every deployment
    // code and override.
    asWriter();
    vi.spyOn(fleetApi, "getCodebook").mockRejectedValue(new Error("HTTP 503"));
    const wrapper = await mountView();
    const button = (label: string) =>
      wrapper.findAll("button").find((b) => b.text().includes(label));
    expect(button("新建报码")?.attributes("disabled")).toBeDefined();
    expect(button("导入 JSON")?.attributes("disabled")).toBeDefined();
    expect(wrapper.find('[role="alert"]').text()).toContain("报码字典加载失败");
  });

  it("creates a row and re-sends the whole table", async () => {
    asWriter();
    vi.spyOn(fleetApi, "getCodebook").mockResolvedValue({ items: [ENTRY] });
    const put = vi.spyOn(fleetApi, "importCodebook").mockResolvedValue({ items: [ENTRY] });
    const wrapper = await mountView();
    await clickRowButton(wrapper, "新建报码");

    (document.body.querySelector('input[type="number"]') as HTMLInputElement).value = "4200";
    document.body.querySelector('input[type="number"]')!.dispatchEvent(new Event("input"));
    (document.body.querySelector('input[type="text"]') as HTMLInputElement).value = "新报码";
    document.body.querySelector('input[type="text"]')!.dispatchEvent(new Event("input"));
    const areas = document.body.querySelectorAll("textarea");
    (areas[0] as HTMLTextAreaElement).value = "原因说明";
    areas[0]!.dispatchEvent(new Event("input"));
    (areas[1] as HTMLTextAreaElement).value = "处理建议";
    areas[1]!.dispatchEvent(new Event("input"));
    await flushPromises();
    await submitBodyForm();

    expect(put).toHaveBeenCalledTimes(1);
    const sent = put.mock.calls[0]![0];
    expect(sent).toHaveLength(2);
    expect(sent[1]).toMatchObject({
      code: 4200,
      label: "新报码",
      description: "原因说明",
      hint: "处理建议",
      channel: "error",
      impact: "watch",
      subsystem: "navigation",
    });
  });

  it("blocks a duplicate code before writing", async () => {
    asWriter();
    vi.spyOn(fleetApi, "getCodebook").mockResolvedValue({ items: [ENTRY] });
    const put = vi.spyOn(fleetApi, "importCodebook");
    const wrapper = await mountView();
    await clickRowButton(wrapper, "新建报码");
    (document.body.querySelector('input[type="number"]') as HTMLInputElement).value = String(
      ENTRY.code,
    );
    document.body.querySelector('input[type="number"]')!.dispatchEvent(new Event("input"));
    await flushPromises();
    await submitBodyForm();

    expect(put).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain("已存在");
  });

  it("edits an existing row by code", async () => {
    asWriter();
    vi.spyOn(fleetApi, "getCodebook").mockResolvedValue({ items: [ENTRY] });
    const put = vi.spyOn(fleetApi, "importCodebook").mockResolvedValue({ items: [ENTRY] });
    const wrapper = await mountView();
    await clickRowButton(wrapper, "编辑");
    const label = document.body.querySelector('input[type="text"]') as HTMLInputElement;
    expect(label.value).toBe(ENTRY.label);
    label.value = "改名后";
    label.dispatchEvent(new Event("input"));
    await flushPromises();
    await submitBodyForm();

    const sent = put.mock.calls[0]![0];
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ code: ENTRY.code, label: "改名后" });
  });

  it("asks before Esc throws away an edited row, but closes freely when untouched", async () => {
    asWriter();
    vi.spyOn(fleetApi, "getCodebook").mockResolvedValue({ items: [ENTRY] });
    const wrapper = await mountView();
    const escape = async (): Promise<void> => {
      document.activeElement?.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Escape",
          bubbles: true,
          cancelable: true,
        }),
      );
      await flushPromises();
    };

    await clickRowButton(wrapper, "编辑");
    await escape();
    expect(document.body.querySelector("form")).toBeNull();

    await clickRowButton(wrapper, "编辑");
    const label = document.body.querySelector('input[type="text"]') as HTMLInputElement;
    label.value = "改了没存";
    label.dispatchEvent(new Event("input"));
    await flushPromises();
    await escape();
    expect(document.body.querySelector("form")).not.toBeNull();
    expect(document.body.textContent).toContain("有未保存的修改");
  });

  const confirmBody = async (label: string): Promise<void> => {
    const confirm = [...document.body.querySelectorAll("button")].find(
      (button) => button.textContent?.trim() === label,
    );
    confirm?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await flushPromises();
  };

  it("deletes a custom code by rewriting the table without it", async () => {
    asWriter();
    const custom = { ...ENTRY, code: 2988 };
    vi.spyOn(fleetApi, "getCodebook").mockResolvedValue({ items: [custom] });
    const put = vi.spyOn(fleetApi, "importCodebook").mockResolvedValue({ items: [] });
    const wrapper = await mountView();
    await clickRowButton(wrapper, "删除");
    await confirmBody("删除");

    expect(put).toHaveBeenCalledTimes(1);
    expect(put.mock.calls[0]![0]).toEqual([]);
  });

  it("offers 恢复内置 (not 删除) for a re-defined built-in code", async () => {
    asWriter();
    // 2302 is a built-in code; ENTRY re-defines its meaning for this deployment.
    vi.spyOn(fleetApi, "getCodebook").mockResolvedValue({ items: [ENTRY] });
    const put = vi.spyOn(fleetApi, "importCodebook").mockResolvedValue({ items: [] });
    const wrapper = await mountView();
    expect(wrapper.findAll("button").some((b) => b.text().trim() === "删除")).toBe(false);
    await clickRowButton(wrapper, "恢复内置");
    await confirmBody("恢复内置");

    expect(put.mock.calls[0]![0]).toEqual([]);
  });

  it("offers no remove action for an untouched built-in code", async () => {
    asWriter();
    const builtIn = DEFAULT_REPORT_CODES[0]!;
    vi.spyOn(fleetApi, "getCodebook").mockResolvedValue({ items: [builtIn] });
    const wrapper = await mountView();
    const labels = wrapper.findAll("button").map((b) => b.text().trim());
    expect(labels).toContain("编辑");
    expect(labels).not.toContain("删除");
    expect(labels).not.toContain("恢复内置");
  });

  it("maps a backend rejection to an inline message and keeps the dialog open", async () => {
    asWriter();
    vi.spyOn(fleetApi, "getCodebook").mockResolvedValue({ items: [ENTRY] });
    vi.spyOn(fleetApi, "importCodebook").mockRejectedValue(new Error("invalid_codebook"));
    const wrapper = await mountView();
    await clickRowButton(wrapper, "编辑");
    await submitBodyForm();
    expect(document.body.textContent).toContain("后端拒绝了这份码表");
  });
});
