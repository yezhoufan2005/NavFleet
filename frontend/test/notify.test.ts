import { createPinia, setActivePinia } from "pinia";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { createMemoryHistory, createRouter } from "vue-router";
import type { Router } from "vue-router";
import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import { fleetApi } from "@/lib/fleet";
import type { NotifyChannelConfig, NotifyChannelView, NotifySendRecord } from "@navfleet/shared";
import NotifyView from "@/views/admin/NotifyView.vue";
import { useAuth, __resetAuth } from "@/composables/useAuth";
import { __resetNotifications } from "@/composables/useNotifications";

/**
 * 外发 — the read-only outbound page (admin). It renders the effective channels
 * (from `getNotifyConfig`, secrets already redacted server-side) and a filterable send log (from
 * `getNotifyLog`). The role gate lives in the router/e2e; here we cover the two regions, the
 * honest empty state, the error state, and that filters reach the API.
 */
enableAutoUnmount(afterEach);

const CHANNEL: NotifyChannelView = {
  id: "ops-webhook",
  type: "webhook",
  enabled: true,
  severities: ["critical", "warning", "notice"],
  configured: true,
};

const RECORD: NotifySendRecord = {
  ts: "2026-09-19T02:00:00.000Z",
  eventKey: "agv-1:agv-1-offline",
  channelId: "ops-webhook",
  channelType: "webhook",
  deviceId: "agv-1",
  alertId: "agv-1-offline",
  severity: "critical",
  title: "设备离线",
  status: "failed",
  httpStatus: 503,
  attempts: 3,
  latencyMs: 42,
  error: "HTTP 503",
};

const routerFor = (): Router =>
  createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: "/admin/notify", component: NotifyView },
      { path: "/:rest(.*)*", component: { template: "<i />" } },
    ],
  });

const mountView = async (path = "/admin/notify") => {
  const router = routerFor();
  await router.push(path);
  await router.isReady();
  setActivePinia(createPinia());
  const wrapper = mount(NotifyView, { global: { plugins: [router] } });
  await flushPromises();
  return wrapper;
};

beforeEach(() => {
  vi.spyOn(fleetApi, "getNotifyConfig").mockResolvedValue({
    channels: [CHANNEL],
  });
  vi.spyOn(fleetApi, "getNotifyLog").mockResolvedValue({ items: [RECORD] });
});

afterEach(() => {
  vi.restoreAllMocks();
  __resetAuth();
  __resetNotifications();
});

describe("NotifyView", () => {
  it("renders the effective channels and the send log", async () => {
    const wrapper = await mountView();
    expect(wrapper.text()).toContain("ops-webhook");
    expect(wrapper.text()).toContain("已就绪");
    // A failed send row is shown with its error.
    expect(wrapper.text()).toContain("设备离线");
    expect(wrapper.text()).toContain("HTTP 503");
  });

  it("shows the honest empty-channels state (zero-config = no outbound)", async () => {
    vi.spyOn(fleetApi, "getNotifyConfig").mockResolvedValue({ channels: [] });
    vi.spyOn(fleetApi, "getNotifyLog").mockResolvedValue({ items: [] });
    const wrapper = await mountView();
    expect(wrapper.text()).toContain("未配置任何渠道");
  });

  it("says so when the server cut the send log at its cap", async () => {
    vi.spyOn(fleetApi, "getNotifyLog").mockResolvedValue({
      items: [RECORD],
      truncated: true,
      limit: 500,
    });
    const wrapper = await mountView();
    expect(wrapper.text()).toContain("仅显示最近 500 条");
  });

  it("reports an error when the log cannot be loaded", async () => {
    vi.spyOn(fleetApi, "getNotifyLog").mockRejectedValue(new Error("HTTP 500"));
    const wrapper = await mountView();
    expect(wrapper.get('[role="alert"]').text()).toContain("无法加载外发记录");
    expect(wrapper.get('[aria-label="外发渠道"]').text()).toContain(CHANNEL.id);
  });

  it("retries failed channels without interrupting or reloading the log", async () => {
    const config = vi.spyOn(fleetApi, "getNotifyConfig");
    config.mockRejectedValueOnce(new Error("HTTP 500"));
    const wrapper = await mountView();
    const channels = wrapper.get('[aria-label="外发渠道"]');
    expect(channels.get('[role="alert"]').text()).toContain("无法加载外发渠道");
    expect(wrapper.get("tbody").text()).toContain(RECORD.title);
    await channels.get("button").trigger("click");
    await flushPromises();
    expect(channels.text()).toContain(CHANNEL.id);
    expect(channels.find('[role="alert"]').exists()).toBe(false);
    expect(vi.spyOn(fleetApi, "getNotifyLog")).toHaveBeenCalledTimes(1);
  });

  it("keeps both last successful results on focus failure and retries each region separately", async () => {
    const wrapper = await mountView();
    vi.spyOn(fleetApi, "getNotifyConfig").mockRejectedValueOnce(new Error("HTTP 503"));
    vi.spyOn(fleetApi, "getNotifyLog").mockRejectedValueOnce(new Error("HTTP 503"));
    window.dispatchEvent(new Event("focus"));
    await flushPromises();
    const channels = wrapper.get('[aria-label="外发渠道"]');
    expect(channels.text()).toContain(CHANNEL.id);
    expect(channels.get('[role="alert"]').text()).toContain("下方为上次结果");
    expect(wrapper.get("tbody").text()).toContain(RECORD.title);
    await wrapper
      .findAll("button")
      .find((button) => button.text() === "重试发送记录")!
      .trigger("click");
    await flushPromises();
    expect(vi.spyOn(fleetApi, "getNotifyConfig")).toHaveBeenCalledTimes(2);
    expect(channels.find('[role="alert"]').exists()).toBe(true);
    expect(wrapper.text()).not.toContain("无法加载外发记录");
  });

  it("restores date and client-side filters on back, querying the window once", async () => {
    const alternate: NotifySendRecord = {
      ...RECORD,
      channelId: "mail",
      deviceId: "agv-2",
      status: "sent",
      title: "备用渠道",
    };
    const log = vi
      .spyOn(fleetApi, "getNotifyLog")
      .mockResolvedValue({ items: [RECORD, alternate] });
    const router = routerFor();
    await router.push(
      "/admin/notify?deviceId=agv-1&channelId=ops-webhook&status=failed&q=agv-1&from=2026-03-01&to=",
    );
    setActivePinia(createPinia());
    const wrapper = mount(NotifyView, { global: { plugins: [router] } });
    await flushPromises();
    expect(wrapper.get("tbody").text()).toContain(RECORD.title);
    expect(log.mock.lastCall?.[0]).not.toHaveProperty("to");

    await router.push(
      "/admin/notify?deviceId=agv-2&channelId=mail&status=sent&q=agv-2&from=2026-03-01&to=",
    );
    await flushPromises();
    expect(wrapper.get("tbody").text()).toContain(alternate.title);
    expect(log).toHaveBeenCalledTimes(1);
    log.mockRejectedValueOnce(new Error("HTTP 503"));
    await router.push(
      "/admin/notify?deviceId=agv-2&channelId=mail&status=sent&q=agv-2&from=2026-03-02",
    );
    await flushPromises();
    expect(wrapper.find("tbody").exists()).toBe(false);
    expect(wrapper.text()).toContain("无法加载外发记录");

    router.back();
    await flushPromises();
    expect(wrapper.get("tbody").text()).toContain(alternate.title);
    router.back();
    await flushPromises();
    expect(wrapper.get("tbody").text()).toContain(RECORD.title);
    expect(wrapper.get<HTMLInputElement>('input[type="search"]').element.value).toBe("agv-1");
    expect(wrapper.get<HTMLInputElement>('input[aria-label="起始日期"]').element.value).toBe(
      "2026-03-01",
    );
    expect(wrapper.get<HTMLInputElement>('input[aria-label="结束日期"]').element.value).toBe("");
    expect(log).toHaveBeenCalledTimes(3);
    expect(vi.spyOn(fleetApi, "getNotifyConfig")).toHaveBeenCalledTimes(1);
  });

  it("blocks duplicate date parameters and resets to the default window without changing other filters", async () => {
    const log = vi.spyOn(fleetApi, "getNotifyLog");
    const wrapper = await mountView(
      "/admin/notify?from=2026-03-01&to=2026-03-02&to=2026-03-03&status=failed#logs",
    );
    expect(log).not.toHaveBeenCalled();
    expect(wrapper.get('[role="alert"]').text()).toBe("请选择有效的结束日期");
    expect(wrapper.get('[aria-label="外发渠道"]').text()).toContain(CHANNEL.id);
    expect(wrapper.find("tbody").exists()).toBe(false);

    await wrapper
      .findAll("button")
      .find((button) => button.text() === "重置日期")!
      .trigger("click");
    await flushPromises();
    expect(log).toHaveBeenCalledExactlyOnceWith({
      from: expect.any(String),
      to: expect.any(String),
    });
    expect(wrapper.vm.$route.fullPath).toBe("/admin/notify?status=failed#logs");
    expect(wrapper.get("tbody").text()).toContain(RECORD.title);
    expect(wrapper.find('[role="alert"]').exists()).toBe(false);
  });

  it("queries the server by time window only, defaulting to the last 10 days", async () => {
    const spy = vi.spyOn(fleetApi, "getNotifyLog").mockResolvedValue({ items: [] });
    await mountView("/admin/notify?status=failed&deviceId=agv-1");
    const params = spy.mock.calls[0]![0]!;
    expect(params).not.toHaveProperty("status");
    expect(params).not.toHaveProperty("deviceId");
    const days = (Date.parse(params.to!) - Date.parse(params.from!)) / 86_400_000;
    expect(Math.round(days)).toBe(11);
  });

  it("filters the window by 设备 / 渠道 / 状态 from the URL, cascading the dropdowns", async () => {
    vi.spyOn(fleetApi, "getNotifyLog").mockResolvedValue({
      items: [
        RECORD,
        { ...RECORD, channelId: "mail", status: "sent", error: null },
        { ...RECORD, deviceId: "agv-2", channelId: "wecom", status: "sent" },
      ],
    });
    const wrapper = await mountView("/admin/notify?deviceId=agv-1");
    // Two of the three rows are agv-1's.
    expect(
      wrapper.findAll("tbody tr").filter((row) => row.text().includes("设备离线")),
    ).toHaveLength(2);
    // 渠道 only offers the channels that sent for agv-1 — not wecom.
    const channel = wrapper
      .findAllComponents({ name: "UiMultiSelect" })
      .find((select) => select.props("ariaLabel") === "渠道筛选")!;
    expect((channel.props("options") as { value: string }[]).map((o) => o.value)).toEqual([
      "mail",
      "ops-webhook",
    ]);
    // The pager counts the rows the filters leave, not the whole window.
    const pager = wrapper.findComponent({ name: "UiListPagination" });
    expect(pager.props("total")).toBe(2);
  });

  it("auto-refreshes when the tab regains focus (no manual 刷新)", async () => {
    const spy = vi.spyOn(fleetApi, "getNotifyLog").mockResolvedValue({
      items: [RECORD],
    });
    await mountView();
    const before = spy.mock.calls.length;
    Object.defineProperty(document, "visibilityState", {
      value: "visible",
      configurable: true,
    });
    window.dispatchEvent(new Event("focus"));
    await flushPromises();
    expect(spy.mock.calls.length).toBe(before + 1);
  });
});

// ── Channel editor (notify:write) ───────────────────────────────────────────────
/** Seed the auth singleton as a writer so the editor section renders. */
const asWriter = (): void => {
  const auth = useAuth();
  auth.state.status = "authenticated";
  auth.state.user = { username: "admin", role: "admin" };
  auth.state.capabilities = ["notify:read", "notify:write"];
};

const RAW_CHANNEL: NotifyChannelConfig = {
  id: "ops-webhook",
  type: "webhook",
  enabled: true,
  urlEnv: "NOTIFY_OPS_URL",
  severities: ["critical", "warning", "notice"],
  // Advanced fields the 精简 form does not surface — they must survive a save.
  digestSeconds: 300,
  escalation: { afterSeconds: 600, channelId: "sms" },
};

const textInputs = () =>
  [...document.body.querySelectorAll("input[type='text']")] as HTMLInputElement[];
const submitBodyForm = async () => {
  document.body.querySelector("form")?.dispatchEvent(new Event("submit"));
  await flushPromises();
};

describe("NotifyView — channel editor", () => {
  it("shows the cards without edit actions to callers without notify:write", async () => {
    const wrapper = await mountView(); // anonymous by default
    const section = wrapper.find('[aria-label="外发渠道"]');
    expect(section.text()).toContain("ops-webhook");
    expect(section.findAll("button").some((b) => b.text().trim() === "编辑")).toBe(false);
  });

  it("puts 编辑 / 删除 on each channel card for a writer", async () => {
    asWriter();
    vi.spyOn(fleetApi, "getNotifyConfigRaw").mockResolvedValue({
      config: { channels: [RAW_CHANNEL] },
    });
    const wrapper = await mountView();
    // One list of channels, not a read list plus an editor table.
    expect(wrapper.findAll("table")).toHaveLength(1);
    const section = wrapper.find('[aria-label="外发渠道"]');
    expect(section.text()).toContain("ops-webhook");
    expect(section.text()).toContain("已就绪");
    const labels = section.findAll("button").map((b) => b.text().trim());
    expect(labels).toEqual(["编辑", "删除"]);
  });

  it("leaves a draft and its editable configuration intact when the log fails on focus", async () => {
    asWriter();
    const raw = vi
      .spyOn(fleetApi, "getNotifyConfigRaw")
      .mockResolvedValue({ config: { channels: [RAW_CHANNEL] } });
    const wrapper = await mountView();
    await wrapper.get('[aria-label="编辑渠道 ops-webhook"]').trigger("click");
    await flushPromises();
    const [idInput] = textInputs();
    idInput!.value = "ops-draft";
    idInput!.dispatchEvent(new Event("input"));
    vi.spyOn(fleetApi, "getNotifyLog").mockRejectedValueOnce(new Error("HTTP 503"));
    window.dispatchEvent(new Event("focus"));
    await flushPromises();
    expect(wrapper.text()).toContain("无法加载外发记录");
    expect(document.body.querySelector("form")).not.toBeNull();
    expect(textInputs()[0]!.value).toBe("ops-draft");
    expect(raw).toHaveBeenCalledTimes(1);
    expect(vi.spyOn(fleetApi, "getNotifyConfig")).toHaveBeenCalledTimes(1);
  });

  it("creates a channel and writes the whole file", async () => {
    asWriter();
    vi.spyOn(fleetApi, "getNotifyConfigRaw").mockResolvedValue({
      config: { channels: [] },
    });
    const put = vi
      .spyOn(fleetApi, "putNotifyConfig")
      .mockResolvedValue({ config: { channels: [] } });
    const wrapper = await mountView();

    await wrapper
      .findAll("button")
      .find((button) => button.text().trim() === "新建渠道")!
      .trigger("click");
    await flushPromises();

    const [idInput, urlEnvInput] = textInputs();
    idInput!.value = "new-hook";
    idInput!.dispatchEvent(new Event("input"));
    urlEnvInput!.value = "NOTIFY_NEW_URL";
    urlEnvInput!.dispatchEvent(new Event("input"));
    await flushPromises();
    await submitBodyForm();

    expect(put).toHaveBeenCalledTimes(1);
    const config = put.mock.calls[0]![0];
    expect(config.channels).toHaveLength(1);
    expect(config.channels[0]).toMatchObject({
      id: "new-hook",
      type: "webhook",
      enabled: true,
      urlEnv: "NOTIFY_NEW_URL",
      severities: ["critical", "warning", "notice"],
    });
  });

  it("round-trips advanced fields when editing a channel", async () => {
    asWriter();
    vi.spyOn(fleetApi, "getNotifyConfigRaw").mockResolvedValue({
      config: { channels: [RAW_CHANNEL] },
    });
    const put = vi
      .spyOn(fleetApi, "putNotifyConfig")
      .mockResolvedValue({ config: { channels: [RAW_CHANNEL] } });
    const wrapper = await mountView();

    await wrapper
      .findAll("button")
      .find((button) => button.text().trim() === "编辑")!
      .trigger("click");
    await flushPromises();
    // Flip 启用 off (the checkbox inside the dialog), then save.
    const enabledBox = document.body.querySelector<HTMLInputElement>("input[type='checkbox']");
    enabledBox!.checked = false;
    enabledBox!.dispatchEvent(new Event("change"));
    await flushPromises();
    await submitBodyForm();

    const config = put.mock.calls[0]![0];
    expect(config.channels).toHaveLength(1);
    // The form fields the editor surfaces reflect the edit…
    expect(config.channels[0]).toMatchObject({ id: "ops-webhook" });
    // …and the advanced fields it does not surface are carried through untouched.
    expect(config.channels[0]!.digestSeconds).toBe(300);
    expect(config.channels[0]!.escalation).toEqual({
      afterSeconds: 600,
      channelId: "sms",
    });
  });

  it("rejects a malformed silence window before writing", async () => {
    asWriter();
    vi.spyOn(fleetApi, "getNotifyConfigRaw").mockResolvedValue({
      config: { channels: [] },
    });
    const put = vi
      .spyOn(fleetApi, "putNotifyConfig")
      .mockResolvedValue({ config: { channels: [] } });
    const wrapper = await mountView();

    await wrapper
      .findAll("button")
      .find((button) => button.text().trim() === "新建渠道")!
      .trigger("click");
    await flushPromises();
    textInputs()[0]!.value = "hook";
    textInputs()[0]!.dispatchEvent(new Event("input"));
    // Add a silence window, then give it an invalid time.
    [...document.body.querySelectorAll("button")]
      .find((button) => button.textContent?.trim() === "添加窗口")!
      .dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await flushPromises();
    const fromInput = textInputs().find((input) => input.value === "22:00");
    fromInput!.value = "9am";
    fromInput!.dispatchEvent(new Event("input"));
    await flushPromises();
    await submitBodyForm();

    expect(put).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain("HH:MM");
  });

  it("deletes a channel by rewriting the file without it", async () => {
    asWriter();
    vi.spyOn(fleetApi, "getNotifyConfigRaw").mockResolvedValue({
      config: { channels: [RAW_CHANNEL] },
    });
    const put = vi
      .spyOn(fleetApi, "putNotifyConfig")
      .mockResolvedValue({ config: { channels: [] } });
    const wrapper = await mountView();

    await wrapper
      .findAll("button")
      .find((button) => button.text().trim() === "删除")!
      .trigger("click");
    await flushPromises();
    const confirm = [...document.body.querySelectorAll("button")].find(
      (button) => button.textContent?.trim() === "删除",
    );
    confirm?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await flushPromises();

    expect(put).toHaveBeenCalledTimes(1);
    expect(put.mock.calls[0]![0].channels).toEqual([]);
  });

  it("prefills and round-trips an email channel's recipients, groups and silence", async () => {
    asWriter();
    const emailChannel: NotifyChannelConfig = {
      id: "ops-mail",
      type: "email",
      enabled: true,
      urlEnv: "SMTP_URL",
      severities: ["critical"],
      recipients: [{ email: "a@x.com" }, { user: "bob" }],
      groups: ["oncall"],
      silenceWindows: [{ days: [1, 2], from: "22:00", to: "06:00" }],
      from: "alerts@fleet.local",
    };
    vi.spyOn(fleetApi, "getNotifyConfigRaw").mockResolvedValue({
      config: { channels: [emailChannel] },
    });
    // The redacted view is the same notify.json, so it lists the same channel (the card's 编辑
    // acts on the raw entry of the card's id).
    vi.spyOn(fleetApi, "getNotifyConfig").mockResolvedValue({
      channels: [
        {
          id: "ops-mail",
          type: "email",
          enabled: true,
          severities: ["critical"],
          configured: true,
        },
      ],
    });
    const put = vi
      .spyOn(fleetApi, "putNotifyConfig")
      .mockResolvedValue({ config: { channels: [emailChannel] } });
    const wrapper = await mountView();

    await wrapper
      .findAll("button")
      .find((button) => button.text().trim() === "编辑")!
      .trigger("click");
    await flushPromises();

    // The recipient textarea renders a user as @bob and an email verbatim.
    const textarea = document.body.querySelector("textarea")!;
    expect(textarea.value).toContain("a@x.com");
    expect(textarea.value).toContain("@bob");

    // Add 预警 to the subscribed severities, then save.
    [...document.body.querySelectorAll("label")]
      .find((label) => label.textContent?.trim().startsWith("预警"))
      ?.querySelector("input")
      ?.dispatchEvent(new Event("change"));
    await flushPromises();
    await submitBodyForm();

    const saved = put.mock.calls[0]![0].channels[0]!;
    expect(saved.recipients).toEqual([{ email: "a@x.com" }, { user: "bob" }]);
    expect(saved.groups).toEqual(["oncall"]);
    expect(saved.silenceWindows).toEqual([{ days: [1, 2], from: "22:00", to: "06:00" }]);
    // Advanced email `from` is round-tripped; severities now include the toggle.
    expect(saved.from).toBe("alerts@fleet.local");
    expect(saved.severities).toEqual(["critical", "warning"]);
  });

  it("adds then removes a silence window, returning to the empty state", async () => {
    asWriter();
    vi.spyOn(fleetApi, "getNotifyConfigRaw").mockResolvedValue({
      config: { channels: [] },
    });
    const wrapper = await mountView();
    await wrapper
      .findAll("button")
      .find((button) => button.text().trim() === "新建渠道")!
      .trigger("click");
    await flushPromises();

    const clickInBody = (label: string) =>
      [...document.body.querySelectorAll("button")]
        .find((button) => button.textContent?.trim() === label)!
        .dispatchEvent(new MouseEvent("click", { bubbles: true }));

    clickInBody("添加窗口");
    await flushPromises();
    expect(textInputs().some((input) => input.value === "22:00")).toBe(true);
    clickInBody("移除");
    await flushPromises();
    expect(textInputs().some((input) => input.value === "22:00")).toBe(false);
  });

  it("maps a backend rejection to an inline message and does not close", async () => {
    asWriter();
    vi.spyOn(fleetApi, "getNotifyConfigRaw").mockResolvedValue({
      config: { channels: [] },
    });
    vi.spyOn(fleetApi, "putNotifyConfig").mockRejectedValue(new Error("invalid_notify"));
    const wrapper = await mountView();
    await wrapper
      .findAll("button")
      .find((button) => button.text().trim() === "新建渠道")!
      .trigger("click");
    await flushPromises();
    textInputs()[0]!.value = "hook";
    textInputs()[0]!.dispatchEvent(new Event("input"));
    await flushPromises();
    await submitBodyForm();
    expect(document.body.textContent).toContain("配置校验未通过");
  });

  it("keeps the read page working when the raw config cannot be fetched", async () => {
    asWriter();
    const raw = vi
      .spyOn(fleetApi, "getNotifyConfigRaw")
      .mockRejectedValueOnce(new Error("HTTP 500"));
    const put = vi.spyOn(fleetApi, "putNotifyConfig");
    const wrapper = await mountView();
    // The send log still renders. The editor says it could not load instead of showing an empty
    // config, and 新建渠道 is off: a save built from nothing would replace notify.json wholesale.
    // The cards still render from the redacted view, without actions.
    const section = wrapper.find('[aria-label="外发渠道"]');
    expect(section.text()).toContain("ops-webhook");
    expect(section.text()).toContain("无法加载渠道配置");
    expect(section.findAll("button").map((button) => button.text())).toEqual(["重试渠道配置"]);
    const create = wrapper.findAll("button").find((b) => b.text().trim() === "新建渠道");
    expect(create?.attributes("disabled")).toBeDefined();
    raw.mockResolvedValueOnce({ config: { channels: [RAW_CHANNEL] } });
    await section.get("button").trigger("click");
    await flushPromises();
    expect(
      section.get('[aria-label="编辑渠道 ops-webhook"]').attributes("disabled"),
    ).toBeUndefined();
    expect(vi.spyOn(fleetApi, "getNotifyLog")).toHaveBeenCalledTimes(1);
    expect(put).not.toHaveBeenCalled();
  });
});
