import { describe, it, expect, beforeEach, afterEach, vi, type MockInstance } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import { createMemoryHistory, RouterView } from "vue-router";
import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import { __resetAuth, useAuth } from "@/composables/useAuth";
import { ApiError, fleetApi } from "@/lib/fleet";
import { createAppRouter } from "@/router";
import { createAuthGuard } from "@/router/guards";

/**
 * 部署 / 编队 reads the member catalog with the formation config and writes the whole formation
 * array back. Reka dialogs teleport to <body>.
 */
enableAutoUnmount(afterEach);

const DEVICES = [
  { deviceId: "agv-1", deviceName: "一号设备" },
  { deviceId: "agv-2", deviceName: "二号设备" },
  { deviceId: "registered-only", deviceName: "待接入设备" },
];
const FORMATIONS = [
  {
    formationId: "f-a",
    formationName: "编队甲",
    deviceIds: ["agv-1", "agv-2"],
  },
];

const mountView = async () => {
  const router = createAppRouter(createMemoryHistory());
  router.beforeEach(createAuthGuard(useAuth().state));
  await router.push("/deploy");
  await router.isReady();
  expect(router.currentRoute.value.name).toBe("deploy-formations");
  const wrapper = mount(RouterView, { global: { plugins: [router] } });
  await flushPromises();
  return wrapper;
};

const bodyText = (): string => document.body.textContent ?? "";
let getVehicleConfig: MockInstance<typeof fleetApi.getVehicleConfig>;

beforeEach(() => {
  setActivePinia(createPinia());
  const { state } = useAuth();
  state.status = "authenticated";
  state.user = { username: "formation-editor", role: "viewer" };
  state.capabilities = ["formations:write"];
  getVehicleConfig = vi
    .spyOn(fleetApi, "getVehicleConfig")
    .mockRejectedValue(new ApiError("forbidden", 403));
  vi.spyOn(fleetApi, "getFormationConfig").mockResolvedValue({
    formations: [...FORMATIONS],
    devices: [...DEVICES],
  });
  vi.spyOn(fleetApi, "getScenes").mockResolvedValue({
    items: [{ sceneId: "yard", sceneName: "北区" }] as never,
  });
});

afterEach(() => {
  __resetAuth();
  vi.restoreAllMocks();
});

describe("FormationsView — list", () => {
  it("挂载即拉取并列出编队，计数用「共 N 条记录」", async () => {
    const wrapper = await mountView();
    expect(wrapper.text()).toContain("编队甲");
    expect(wrapper.text()).toContain("共 1 条记录");
  });
});

describe("FormationsView — create", () => {
  it("从编队设备目录选择尚未上报的设备，保存时写回整份数组", async () => {
    const added = { formationId: "f-b", formationName: "编队乙", deviceIds: ["registered-only"] };
    const put = vi.spyOn(fleetApi, "putFormationConfig").mockResolvedValue({
      formations: [...FORMATIONS, added],
    });
    const wrapper = await mountView();

    await wrapper.get("button").trigger("click"); // 新增编队 (header action)
    const [idInput, nameInput] =
      document.body.querySelectorAll<HTMLInputElement>("input[type='text']");
    idInput!.value = "f-b";
    idInput!.dispatchEvent(new Event("input"));
    // 名称 is required (点 4); fill it or the save is blocked client-side.
    nameInput!.value = "编队乙";
    nameInput!.dispatchEvent(new Event("input"));
    const member = [...document.body.querySelectorAll("fieldset label")].find(
      (label) => label.textContent?.trim() === "待接入设备",
    );
    member!.querySelector("input")!.dispatchEvent(new Event("change"));
    await flushPromises();
    document.body.querySelector("form")!.dispatchEvent(new Event("submit"));
    await flushPromises();

    expect(getVehicleConfig).not.toHaveBeenCalled();
    expect(put).toHaveBeenCalledExactlyOnceWith([...FORMATIONS, added]);
  });

  it("未选设备时被前端拦下", async () => {
    const put = vi.spyOn(fleetApi, "putFormationConfig");
    const wrapper = await mountView();

    await wrapper.get("button").trigger("click");
    const idInput = document.body.querySelector<HTMLInputElement>("input[type='text']")!;
    idInput.value = "f-b";
    idInput.dispatchEvent(new Event("input"));
    await flushPromises();
    document.body.querySelector("form")!.dispatchEvent(new Event("submit"));
    await flushPromises();

    expect(bodyText()).toContain("请至少选择一台设备");
    expect(put).not.toHaveBeenCalled();
  });
});

describe("FormationsView — edit & delete", () => {
  it("打开编辑对话框预填，保存写回整份数组", async () => {
    const put = vi
      .spyOn(fleetApi, "putFormationConfig")
      .mockResolvedValue({ formations: [...FORMATIONS] });
    const wrapper = await mountView();

    await wrapper
      .findAll("button")
      .find((b) => b.text() === "编辑")!
      .trigger("click");
    await flushPromises();
    expect(bodyText()).toContain("编辑编队");
    const nameInput = [
      ...document.body.querySelectorAll<HTMLInputElement>("input[type='text']"),
    ].find((input) => input.value === "编队甲");
    expect(nameInput).toBeDefined();

    document.body.querySelector("form")!.dispatchEvent(new Event("submit"));
    await flushPromises();
    expect(put).toHaveBeenCalledTimes(1);
    expect(put.mock.calls[0]![0].map((f) => f.formationId)).toEqual(["f-a"]);
  });

  it("确认后写回过滤掉该编队的数组", async () => {
    const put = vi.spyOn(fleetApi, "putFormationConfig").mockResolvedValue({ formations: [] });
    const wrapper = await mountView();

    await wrapper
      .findAll("button")
      .find((b) => b.text() === "删除")!
      .trigger("click");
    await flushPromises();
    [...document.body.querySelectorAll("button")]
      .find((b) => b.textContent?.trim() === "删除")!
      .dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await flushPromises();

    expect(put).toHaveBeenCalledTimes(1);
    expect(put.mock.calls[0]![0]).toEqual([]);
  });
});
