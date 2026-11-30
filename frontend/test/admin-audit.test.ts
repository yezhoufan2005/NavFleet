import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { createMemoryHistory, createRouter, type Router } from "vue-router";
import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import { fleetApi, type AuditRecord } from "@/lib/fleet";
import AuditView from "@/views/admin/AuditView.vue";
import UiSelect from "@/components/ui/UiSelect.vue";
import UiMultiSelect from "@/components/ui/UiMultiSelect.vue";
import { AUDIT_ACTIONS } from "@navfleet/shared";

/**
 * 审计 — the audit log page. Filters are server-side (assert the params reach `getAuditLog`),
 * pagination is client-side (assert a second page appears past the page size).
 */
enableAutoUnmount(afterEach);

const routerFor = (): Router =>
  createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: "/admin/audit", component: AuditView as never },
      { path: "/:rest(.*)*", component: { template: "<i />" } },
    ],
  });

const entry = (over: Partial<AuditRecord> = {}): AuditRecord => ({
  ts: "2026-01-01T00:00:00.000Z",
  actor: "root",
  action: "login",
  outcome: "success",
  ...over,
});

const mountView = async (entries: AuditRecord[]) => {
  vi.spyOn(fleetApi, "getAuditLog").mockResolvedValue({ entries });
  const router = routerFor();
  await router.push("/admin/audit");
  await router.isReady();
  const wrapper = mount(AuditView, { global: { plugins: [router] } });
  await flushPromises();
  return wrapper;
};

beforeEach(() => {
  vi.restoreAllMocks();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("AuditView", () => {
  it("renders entries with Chinese action labels and a failure marker", async () => {
    const wrapper = await mountView([
      entry({ actor: "alice", action: "user_create", target: "bob" }),
      entry({ actor: "mallory", action: "login_failed", outcome: "failure" }),
    ]);
    expect(wrapper.text()).toContain("创建用户");
    expect(wrapper.text()).toContain("登录失败");
    expect(wrapper.text()).toContain("失败");
    expect(wrapper.text()).toContain("bob");
  });

  it("says so when the server cut the list at its cap", async () => {
    vi.spyOn(fleetApi, "getAuditLog").mockResolvedValue({
      entries: [entry()],
      truncated: true,
      limit: 500,
    });
    const router = routerFor();
    await router.push("/admin/audit");
    await router.isReady();
    const wrapper = mount(AuditView, { global: { plugins: [router] } });
    await flushPromises();
    expect(wrapper.text()).toContain("仅显示最近 500 条");
  });

  it("shows no cap notice for an uncut list", async () => {
    const wrapper = await mountView([entry()]);
    expect(wrapper.text()).not.toContain("单次查询上限");
  });

  it("shows the empty state when there are no records", async () => {
    const wrapper = await mountView([]);
    expect(wrapper.text()).toContain("没有符合当前筛选条件的审计记录");
  });

  it("auto-refreshes when the tab regains focus (no manual 刷新)", async () => {
    const spy = vi.spyOn(fleetApi, "getAuditLog").mockResolvedValue({ entries: [entry()] });
    const router = routerFor();
    await router.push("/admin/audit");
    await router.isReady();
    mount(AuditView, { global: { plugins: [router] } });
    await flushPromises();
    const before = spy.mock.calls.length;
    Object.defineProperty(document, "visibilityState", {
      value: "visible",
      configurable: true,
    });
    window.dispatchEvent(new Event("focus"));
    await flushPromises();
    expect(spy.mock.calls.length).toBe(before + 1);
  });

  it("shows an error state when the request fails", async () => {
    vi.spyOn(fleetApi, "getAuditLog").mockRejectedValue(new Error("HTTP 503"));
    const router = routerFor();
    await router.push("/admin/audit");
    await router.isReady();
    const wrapper = mount(AuditView, { global: { plugins: [router] } });
    await flushPromises();
    expect(wrapper.text()).toContain("无法加载审计日志");
  });

  it("keeps matching rows on refresh failure and replaces them after a local retry", async () => {
    const wrapper = await mountView([entry({ actor: "previous-actor" })]);
    const spy = vi.spyOn(fleetApi, "getAuditLog");
    spy.mockRejectedValueOnce(new Error("HTTP 503"));
    window.dispatchEvent(new Event("focus"));
    await flushPromises();

    expect(wrapper.get("tbody").text()).toContain("previous-actor");
    expect(wrapper.get('[role="alert"]').text()).toContain("下方为上次结果");
    spy.mockResolvedValueOnce({ entries: [entry({ actor: "updated-actor" })] });
    await wrapper
      .findAll("button")
      .find((button) => button.text() === "重试")!
      .trigger("click");
    await flushPromises();
    expect(wrapper.get("tbody").text()).toContain("updated-actor");
    expect(wrapper.find('[role="alert"]').exists()).toBe(false);
  });

  it("restores route filters on back and discards a delayed response for the other query", async () => {
    const audit = vi.spyOn(fleetApi, "getAuditLog").mockResolvedValue({ entries: [entry()] });
    const router = routerFor();
    await router.push("/admin/audit?actor=root&action=login&from=2026-03-01&to=&pageSize=20");
    const wrapper = mount(AuditView, { global: { plugins: [router] } });
    await flushPromises();
    expect(audit.mock.lastCall?.[0]).not.toHaveProperty("to");

    let resolveOld!: (result: { entries: AuditRecord[] }) => void;
    audit.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveOld = resolve;
      }),
    );
    await router.push("/admin/audit?actor=other&action=user_create&from=2026-03-02&to=2026-03-03");
    await flushPromises();
    expect(audit).toHaveBeenLastCalledWith(
      expect.objectContaining({ actor: "other", action: "user_create" }),
    );

    router.back();
    await flushPromises();
    resolveOld({ entries: [entry({ actor: "other" })] });
    await flushPromises();
    expect(audit).toHaveBeenCalledTimes(3);
    expect(audit).toHaveBeenLastCalledWith(
      expect.objectContaining({ actor: "root", action: "login" }),
    );
    expect(router.currentRoute.value.query).toMatchObject({
      actor: "root",
      to: "",
      pageSize: "20",
    });
    expect(wrapper.get<HTMLInputElement>('input[type="search"]').element.value).toBe("root");
    expect(wrapper.getComponent(UiMultiSelect).props("modelValue")).toEqual(["login"]);
    expect(
      wrapper.findAll<HTMLInputElement>('input[type="date"]').map((input) => input.element.value),
    ).toEqual(["2026-03-01", ""]);
    expect(wrapper.get("tbody").text()).not.toContain("other");
  });

  it("rejects an impossible date on navigation and ignores the preceding response", async () => {
    let resolveOld!: (result: { entries: AuditRecord[] }) => void;
    const audit = vi.spyOn(fleetApi, "getAuditLog").mockReturnValueOnce(
      new Promise((resolve) => {
        resolveOld = resolve;
      }),
    );
    audit.mockResolvedValue({ entries: [entry({ actor: "current-actor" })] });
    const router = routerFor();
    await router.push("/admin/audit?actor=root&from=2026-02-25&to=2026-03-02");
    const wrapper = mount(AuditView, { global: { plugins: [router] } });
    await router.push("/admin/audit?actor=root&from=2026-02-30&to=2026-03-02&page=3#logs");
    resolveOld({ entries: [entry({ actor: "stale-actor" })] });
    window.dispatchEvent(new Event("focus"));
    await flushPromises();

    expect(audit).toHaveBeenCalledTimes(1);
    expect(wrapper.get('[role="alert"]').text()).toBe("请选择有效的起始日期");
    expect(wrapper.find("tbody").exists()).toBe(false);
    expect(wrapper.text()).not.toContain("没有符合当前筛选条件");

    await wrapper.get('input[type="date"]').setValue("2026-02-28");
    await flushPromises();
    expect(audit).toHaveBeenCalledTimes(2);
    expect(audit).toHaveBeenLastCalledWith({
      actor: "root",
      action: undefined,
      from: new Date("2026-02-28T00:00:00").toISOString(),
      to: new Date("2026-03-02T23:59:59.999").toISOString(),
    });
    expect(router.currentRoute.value.fullPath).toBe(
      "/admin/audit?actor=root&from=2026-02-28&to=2026-03-02#logs",
    );
    expect(wrapper.get("tbody").text()).toContain("current-actor");
  });

  it("does not remove the bound while a native date edit is incomplete", async () => {
    const audit = vi.spyOn(fleetApi, "getAuditLog").mockResolvedValue({ entries: [] });
    const router = routerFor();
    await router.push("/admin/audit?from=2026-03-01&to=2026-03-02");
    const wrapper = mount(AuditView, { global: { plugins: [router] } });
    const start = wrapper.get<HTMLInputElement>('input[type="date"]');
    const validity = vi.spyOn(start.element, "validity", "get");
    const nativeValidity = start.element.validity;
    validity.mockReturnValue({ ...nativeValidity, badInput: true });

    await start.setValue("");
    await flushPromises();
    expect(router.currentRoute.value.query.from).toBe("2026-03-01");
    expect(audit).toHaveBeenCalledTimes(1);

    validity.mockRestore();
    await start.setValue("");
    await flushPromises();
    expect(router.currentRoute.value.query.from).toBe("");
    expect(audit).toHaveBeenCalledTimes(2);
    expect(audit.mock.lastCall?.[0]).not.toHaveProperty("from");
  });

  it("does not replace a restored route with a pending actor draft", async () => {
    const audit = vi.spyOn(fleetApi, "getAuditLog").mockResolvedValue({ entries: [entry()] });
    const router = routerFor();
    await router.push("/admin/audit?actor=root&from=2026-03-01");
    await router.push("/admin/audit?actor=root&from=2026-03-02");
    const wrapper = mount(AuditView, { global: { plugins: [router] } });
    await flushPromises();
    vi.useFakeTimers();
    const search = wrapper.get<HTMLInputElement>('input[type="search"]');
    await search.setValue("uncommitted");
    router.back();
    await flushPromises();
    await vi.advanceTimersByTimeAsync(300);
    await flushPromises();
    expect(search.element.value).toBe("root");
    expect(router.currentRoute.value.query).toEqual({ actor: "root", from: "2026-03-01" });
    expect(audit).toHaveBeenCalledTimes(2);
  });

  it("does not present a previous query's rows as the failed query's results", async () => {
    const wrapper = await mountView([entry()]);
    vi.spyOn(fleetApi, "getAuditLog").mockRejectedValueOnce(new Error("HTTP 503"));
    wrapper.getComponent(UiMultiSelect).vm.$emit("update:modelValue", ["user_create"]);
    await flushPromises();
    expect(wrapper.find("tbody").exists()).toBe(false);
    expect(wrapper.get('[role="alert"]').text()).toBe("无法加载审计日志");
    expect(wrapper.text()).not.toContain("没有符合当前筛选条件");
  });

  it("re-queries the backend as the actor filter changes (debounced, no 查询 button)", async () => {
    const wrapper = await mountView([entry()]);
    const spy = vi.spyOn(fleetApi, "getAuditLog").mockResolvedValue({ entries: [entry()] });

    expect(wrapper.findAll("button").some((b) => b.text() === "查询")).toBe(false);
    vi.useFakeTimers();
    await wrapper.get("input[type=search]").setValue("root");
    await vi.advanceTimersByTimeAsync(300);
    await flushPromises();

    expect(spy).toHaveBeenCalledWith(expect.objectContaining({ actor: "root" }));
  });

  it("sends the picked actions as one comma-joined key, and mirrors it to the URL", async () => {
    const wrapper = await mountView([entry()]);
    const spy = vi.spyOn(fleetApi, "getAuditLog").mockResolvedValue({ entries: [entry()] });

    // The 动作 filter is a multi-select now; emitting its set should query with the actions
    // comma-joined — the single `action` key the backend parses back into a list.
    wrapper
      .findComponent(UiMultiSelect)
      .vm.$emit("update:modelValue", ["user_create", "user_delete"]);
    await flushPromises();

    expect(spy).toHaveBeenCalledWith(
      expect.objectContaining({ action: "user_create,user_delete" }),
    );
  });

  it("constrains 起/止 so an inverted range cannot be picked", async () => {
    const wrapper = await mountView([entry()]);
    const dates = wrapper.findAll("input[type=date]");
    const from = dates[0]!;
    const to = dates[1]!;
    await from.setValue("2026-03-05");
    await to.setValue("2026-03-10");
    await flushPromises();
    // 止 cannot go before the chosen 起, and 起 cannot go past the chosen 止.
    expect(to.attributes("min")).toBe("2026-03-05");
    expect(from.attributes("max")).toBe("2026-03-10");
  });

  it("sends the picked days as local day bounds, so the 止 day is included whole", async () => {
    const wrapper = await mountView([entry()]);
    const spy = vi.spyOn(fleetApi, "getAuditLog").mockResolvedValue({ entries: [entry()] });
    const dates = wrapper.findAll("input[type=date]");
    await dates[0]!.setValue("2026-10-30");
    await dates[1]!.setValue("2026-10-30");
    await flushPromises();

    expect(spy).toHaveBeenLastCalledWith(
      expect.objectContaining({
        from: new Date(2026, 9, 30, 0, 0, 0, 0).toISOString(),
        to: new Date(2026, 9, 30, 23, 59, 59, 999).toISOString(),
      }),
    );
  });

  it("defaults the date filter to the last 10 days, like 消息史", async () => {
    // No URL params: the 起止 inputs pre-fill with the last-10-days window and the first query
    // carries it, rather than fetching unbounded history. Day bounds are local, same as a pick.
    const asDateInput = (at: Date): string => {
      const pad = (n: number): string => String(n).padStart(2, "0");
      return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`;
    };
    const spy = vi.spyOn(fleetApi, "getAuditLog").mockResolvedValue({ entries: [entry()] });
    const router = routerFor();
    await router.push("/admin/audit");
    await router.isReady();
    const wrapper = mount(AuditView, { global: { plugins: [router] } });
    await flushPromises();

    const fromDay = asDateInput(new Date(Date.now() - 10 * 86_400_000));
    const toDay = asDateInput(new Date());
    expect(spy).toHaveBeenCalledWith(
      expect.objectContaining({
        from: new Date(`${fromDay}T00:00:00`).toISOString(),
        to: new Date(`${toDay}T23:59:59.999`).toISOString(),
      }),
    );
    const dates = wrapper.findAll("input[type=date]");
    expect((dates[0]!.element as HTMLInputElement).value).toBe(fromDay);
    expect((dates[1]!.element as HTMLInputElement).value).toBe(toDay);
  });

  it("labels every action the backend can record, and offers each in the 动作 filter", async () => {
    const wrapper = await mountView([entry({ action: "group_update", target: "uuid-1" })]);
    expect(wrapper.text()).toContain("更新用户组");
    const options = wrapper.findComponent(UiMultiSelect).props("options");
    expect(options.map((option) => option.value).sort()).toEqual([...AUDIT_ACTIONS].sort());
  });

  it("names the changed group and what was granted, rather than its id", async () => {
    const wrapper = await mountView([
      entry({
        action: "group_update",
        target: "8c1f-uuid",
        detail: {
          name: "夜班",
          rolesAdded: ["账号管理"],
          membersRemoved: ["bob"],
        },
      }),
      entry({
        action: "user_update",
        target: "carol",
        detail: {
          fields: ["role", "email"],
          changes: { role: { from: "viewer", to: "operator" } },
        },
      }),
    ]);
    expect(wrapper.text()).toContain("夜班 · 角色 +账号管理 · 成员 −bob");
    expect(wrapper.text()).not.toContain("8c1f-uuid");
    expect(wrapper.text()).toContain("carol · 角色 只读 → 操作员；邮箱已改");
  });

  it("paginates client-side past the page size", async () => {
    const many = Array.from({ length: 25 }, (_, i) => entry({ actor: `u${i}` }));
    const wrapper = await mountView(many);
    expect(wrapper.text()).toContain("第 1 / 3 页");

    const next = wrapper.findAll("button").find((b) => b.text() === "下一页");
    await next!.trigger("click");
    // Pagination now rides in the URL (useListPagination), so the page change is an async
    // router.replace rather than a synchronous local ref — let it propagate before asserting.
    await flushPromises();
    expect(wrapper.text()).toContain("第 2 / 3 页");
  });

  it("re-paginates when the per-page dropdown changes and returns to page 1", async () => {
    const many = Array.from({ length: 25 }, (_, i) => entry({ actor: `u${i}` }));
    const wrapper = await mountView(many);
    expect(wrapper.text()).toContain("第 1 / 3 页"); // default 10/page

    const sizeSelect = wrapper
      .findAllComponents(UiSelect)
      .find((component) => component.props("ariaLabel") === "每页条数");
    expect(sizeSelect).toBeTruthy();

    sizeSelect!.vm.$emit("update:modelValue", "50");
    await flushPromises();
    // 25 rows on one page of 50: the pager stays (jump) but 下一页 is disabled.
    const next = wrapper.findAll("button").find((b) => b.text() === "下一页");
    expect(next?.attributes("disabled")).toBeDefined();
  });
});
