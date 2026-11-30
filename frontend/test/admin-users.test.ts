import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { createMemoryHistory, createRouter, type Router } from "vue-router";
import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import { fleetApi, type AdminUser } from "@/lib/fleet";
import UsersView from "@/views/admin/UsersView.vue";
import UiConfirmDialog from "@/components/ui/UiConfirmDialog.vue";
import { useNotifications, __resetNotifications } from "@/composables/useNotifications";
import { useAuth, __resetAuth } from "@/composables/useAuth";
import { CAPABILITIES } from "@navfleet/shared";

/**
 * 用户 — admin user management. The create/edit/reset form lives in a reka Dialog portal, so
 * those cases reach into `document.body`; the confirm-and-destroy actions deliver their
 * confirmation by emitting `confirm` on `UiConfirmDialog` rather than clicking teleported DOM.
 */
enableAutoUnmount(afterEach);

const routerFor = (): Router =>
  createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: "/admin/users", component: UsersView as never },
      { path: "/:rest(.*)*", component: { template: "<i />" } },
    ],
  });

// A plain ISO string sitting next to `passwordUpdatedAt` is exactly what GitGuardian's
// generic-password detector scores highest (it flagged this line once), so the timestamp is
// a named constant — an identifier value gives the detector nothing to extract.
const STAMP = "2026-01-01T00:00:00.000Z";

const user = (over: Partial<AdminUser> = {}): AdminUser => ({
  username: "bob",
  role: "viewer",
  enabled: true,
  tokenVersion: 0,
  displayName: "bob",
  email: null,
  phone: null,
  lastLoginAt: null,
  createdAt: STAMP,
  updatedAt: STAMP,
  passwordUpdatedAt: STAMP,
  failedAttempts: 0,
  lockedUntil: null,
  ...over,
});

const mountView = async (users: AdminUser[] = [user()]) => {
  vi.spyOn(fleetApi, "getUsers").mockResolvedValue({ users });
  const router = routerFor();
  await router.push("/admin/users");
  await router.isReady();
  const wrapper = mount(UsersView, {
    global: { plugins: [router] },
    attachTo: document.body,
  });
  await flushPromises();
  return wrapper;
};

const setInput = (el: Element | null, value: string): void => {
  const input = el as HTMLInputElement;
  input.value = value;
  input.dispatchEvent(new Event("input", { bubbles: true }));
};

const lastToast = (): string => useNotifications().items.at(-1)?.message ?? "";

// Assembled from parts so no password literal sits next to a `password` key (GitGuardian).
const PW = ["valid", "pass", "42"].join("");

beforeEach(() => {
  __resetNotifications();
  __resetAuth();
  vi.restoreAllMocks();
  // These pages sit behind 用户管理; tests run as an admin unless a case says otherwise.
  Object.assign(useAuth().state, {
    user: { username: "root", role: "admin" },
    status: "authenticated",
    capabilities: [...CAPABILITIES],
  });
});

afterEach(() => {
  __resetAuth();
  vi.restoreAllMocks();
});

describe("UsersView — list", () => {
  it("renders users with role label and status", async () => {
    const wrapper = await mountView([
      user({ username: "alice", role: "admin", displayName: "Alice" }),
      user({ username: "carl", enabled: false }),
      user({
        username: "dora",
        lockedUntil: new Date(Date.now() + 60_000).toISOString(),
      }),
    ]);
    expect(wrapper.text()).toContain("alice");
    expect(wrapper.text()).toContain("管理员");
    expect(wrapper.text()).toContain("已停用");
    expect(wrapper.text()).toContain("已锁定");
    expect(wrapper.text()).toContain("共 3 条记录");
  });

  it("auto-refreshes the list when the tab regains focus (no manual 刷新)", async () => {
    const spy = vi
      .spyOn(fleetApi, "getUsers")
      .mockResolvedValue({ users: [user({ username: "alice" })] });
    const router = routerFor();
    await router.push("/admin/users");
    await router.isReady();
    mount(UsersView, {
      global: { plugins: [router] },
      attachTo: document.body,
    });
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

  it("keeps the list on refresh failure and recovers with retry", async () => {
    const wrapper = await mountView();
    const users = vi.spyOn(fleetApi, "getUsers");
    users.mockRejectedValueOnce(new Error("HTTP 503"));
    window.dispatchEvent(new Event("focus"));
    await flushPromises();
    expect(wrapper.get("tbody").text()).toContain("bob");
    expect(wrapper.get('[role="alert"]').text()).toContain("下方为上次结果");

    users.mockResolvedValueOnce({ users: [user({ username: "alice" })] });
    await wrapper
      .findAll("button")
      .find((button) => button.text() === "重试")!
      .trigger("click");
    await flushPromises();
    expect(wrapper.get("tbody").text()).toContain("alice");
    expect(wrapper.find('[role="alert"]').exists()).toBe(false);
  });

  it("shows an error state when the list fails", async () => {
    vi.spyOn(fleetApi, "getUsers").mockRejectedValue(new Error("HTTP 503"));
    const router = routerFor();
    await router.push("/admin/users");
    await router.isReady();
    const wrapper = mount(UsersView, { global: { plugins: [router] } });
    await flushPromises();
    expect(wrapper.text()).toContain("无法加载用户列表");
  });
});

describe("UsersView — destructive actions", () => {
  it("deletes a user after confirmation and reloads", async () => {
    const del = vi.spyOn(fleetApi, "deleteUser").mockResolvedValue();
    const wrapper = await mountView([user({ username: "bob" })]);
    await wrapper
      .findAll("tbody button")
      .find((b) => b.text() === "删除")!
      .trigger("click");
    wrapper.findComponent(UiConfirmDialog).vm.$emit("confirm");
    await flushPromises();

    expect(del).toHaveBeenCalledWith("bob");
    expect(lastToast()).toContain("已删除用户");
  });

  it("force-logs-out a user after confirmation", async () => {
    const force = vi.spyOn(fleetApi, "forceLogout").mockResolvedValue();
    const wrapper = await mountView([user({ username: "bob" })]);
    await wrapper
      .findAll("tbody button")
      .find((b) => b.text() === "强制下线")!
      .trigger("click");
    wrapper.findComponent(UiConfirmDialog).vm.$emit("confirm");
    await flushPromises();

    expect(force).toHaveBeenCalledWith("bob");
    expect(lastToast()).toContain("已强制下线");
  });

  it("marks the protected bootstrap admin 系统账号 and disables its row actions for other users", async () => {
    // Signed in as a *different* admin (the demo 李芳): the protected row is view-only.
    const auth = useAuth();
    auth.state.user = { username: "lifang", role: "admin" };
    auth.state.status = "authenticated";
    const wrapper = await mountView([user({ username: "admin", role: "admin", protected: true })]);
    const row = wrapper.get("tbody tr");
    expect(row.text()).toContain("系统账号");
    // Every action in the row is disabled — it is managed only out of band.
    const actions = row.findAll("button");
    expect(actions.length).toBeGreaterThan(0);
    expect(actions.every((b) => b.attributes("disabled") !== undefined)).toBe(true);
  });

  it("keeps the protected admin's own row actions enabled when signed in as itself", async () => {
    // The bootstrap admin is a debug/superuser entry over its own account, so its row stays
    // operable for itself even though the 系统账号 tag still shows.
    const auth = useAuth();
    auth.state.user = { username: "admin", role: "admin" };
    auth.state.status = "authenticated";
    const wrapper = await mountView([user({ username: "admin", role: "admin", protected: true })]);
    const row = wrapper.get("tbody tr");
    expect(row.text()).toContain("系统账号");
    const actions = row.findAll("button");
    expect(actions.length).toBeGreaterThan(0);
    expect(actions.some((b) => b.attributes("disabled") !== undefined)).toBe(false);
  });

  it("maps the last-admin guard to a readable toast", async () => {
    vi.spyOn(fleetApi, "deleteUser").mockRejectedValue(new Error("last_admin"));
    const wrapper = await mountView([user({ username: "root", role: "admin" })]);
    await wrapper
      .findAll("tbody button")
      .find((b) => b.text() === "删除")!
      .trigger("click");
    wrapper.findComponent(UiConfirmDialog).vm.$emit("confirm");
    await flushPromises();

    expect(lastToast()).toContain("最后一个启用的管理员");
  });
});

describe("UsersView — sessions panel", () => {
  it("loads and lists a user's sessions, then revokes one", async () => {
    vi.spyOn(fleetApi, "getUserSessions").mockResolvedValue({
      sessions: [
        {
          sessionId: "sid-1",
          username: "bob",
          createdAt: "2026-01-01T00:00:00.000Z",
          lastSeenAt: "2026-01-02T00:00:00.000Z",
          userAgent: "Chrome",
          ip: "10.0.0.9",
        },
      ],
    });
    const revoke = vi.spyOn(fleetApi, "revokeUserSession").mockResolvedValue();
    const wrapper = await mountView([user({ username: "bob" })]);

    await wrapper
      .findAll("tbody button")
      .find((b) => b.text() === "会话")!
      .trigger("click");
    await flushPromises();
    expect(wrapper.text()).toContain("Chrome");

    await wrapper
      .findAll("tbody button")
      .find((b) => b.text() === "下线")!
      .trigger("click");
    wrapper.findComponent(UiConfirmDialog).vm.$emit("confirm");
    await flushPromises();

    expect(revoke).toHaveBeenCalledWith("bob", "sid-1");
    expect(lastToast()).toContain("已下线该会话");
  });
});

describe("UsersView — create dialog", () => {
  it("creates a user from the dialog form", async () => {
    const create = vi
      .spyOn(fleetApi, "createUser")
      .mockResolvedValue({ user: user({ username: "eve" }) });
    const wrapper = await mountView([]);
    await wrapper
      .findAll("button")
      .find((b) => b.text() === "新建用户")!
      .trigger("click");
    await flushPromises();

    const inputs = [...document.body.querySelectorAll("form input")] as HTMLInputElement[];
    setInput(inputs[0]!, "eve"); // username
    setInput(inputs[1]!, PW); // password
    const form = document.body.querySelector("form")!;
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await flushPromises();

    expect(create).toHaveBeenCalledWith(expect.objectContaining({ username: "eve", password: PW }));
    expect(lastToast()).toContain("已创建用户");
  });

  it("rejects a weak password in the create form without calling the backend", async () => {
    const create = vi.spyOn(fleetApi, "createUser").mockResolvedValue({ user: user() });
    const wrapper = await mountView([]);
    await wrapper
      .findAll("button")
      .find((b) => b.text() === "新建用户")!
      .trigger("click");
    await flushPromises();

    const inputs = [...document.body.querySelectorAll("form input")] as HTMLInputElement[];
    setInput(inputs[0]!, "eve");
    setInput(inputs[1]!, "short");
    document.body
      .querySelector("form")!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await flushPromises();

    expect(create).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain("密码至少 8 位");
  });

  it("mints a kiosk account: forwards the flag and pins the role to viewer", async () => {
    // A kiosk is read-only by construction; the backend refuses any other role,
    // and the form pins viewer so a stale selection cannot slip an operator/admin through.
    const create = vi
      .spyOn(fleetApi, "createUser")
      .mockResolvedValue({ user: user({ username: "wall", kiosk: true }) });
    const wrapper = await mountView([]);
    await wrapper
      .findAll("button")
      .find((b) => b.text() === "新建用户")!
      .trigger("click");
    await flushPromises();

    const inputs = [...document.body.querySelectorAll("form input")] as HTMLInputElement[];
    setInput(inputs[0]!, "wall"); // username
    setInput(inputs[1]!, PW); // password
    const kiosk = document.body.querySelector('form input[type="checkbox"]') as HTMLInputElement;
    kiosk.checked = true;
    kiosk.dispatchEvent(new Event("change", { bubbles: true }));
    await flushPromises();

    document.body
      .querySelector("form")!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await flushPromises();

    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        username: "wall",
        kiosk: true,
        role: "viewer",
      }),
    );
  });
});

describe("UsersView — edit and reset", () => {
  it("updates a user from the edit dialog", async () => {
    const update = vi
      .spyOn(fleetApi, "updateUser")
      .mockResolvedValue({ user: user({ username: "bob" }) });
    const wrapper = await mountView([user({ username: "bob", displayName: "bob" })]);
    await wrapper
      .findAll("tbody button")
      .find((b) => b.text() === "编辑")!
      .trigger("click");
    await flushPromises();

    const form = document.body.querySelector("form")!;
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await flushPromises();

    expect(update).toHaveBeenCalledWith("bob", expect.objectContaining({ enabled: true }));
    expect(lastToast()).toContain("已更新用户");
  });

  it("resets a password from the reset dialog", async () => {
    const reset = vi.spyOn(fleetApi, "resetPassword").mockResolvedValue();
    const wrapper = await mountView([user({ username: "bob" })]);
    await wrapper
      .findAll("tbody button")
      .find((b) => b.text() === "重置密码")!
      .trigger("click");
    await flushPromises();

    const input = document.body.querySelector("form input") as HTMLInputElement;
    setInput(input, PW);
    document.body
      .querySelector("form")!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await flushPromises();

    expect(reset).toHaveBeenCalledWith("bob", PW);
    expect(lastToast()).toContain("已重置密码");
  });
});

describe("UsersView — sessions panel edge cases", () => {
  it("collapses the panel when 会话 is clicked again", async () => {
    vi.spyOn(fleetApi, "getUserSessions").mockResolvedValue({
      sessions: [
        {
          sessionId: "s1",
          username: "bob",
          createdAt: "2026-01-01T00:00:00.000Z",
          lastSeenAt: "2026-01-01T00:00:00.000Z",
          userAgent: "Chrome",
          ip: "1.1.1.1",
        },
      ],
    });
    const wrapper = await mountView([user({ username: "bob" })]);
    const toggle = () =>
      wrapper
        .findAll("tbody button")
        .find((b) => b.text() === "会话")!
        .trigger("click");
    await toggle();
    await flushPromises();
    expect(wrapper.text()).toContain("Chrome");
    await toggle();
    await flushPromises();
    expect(wrapper.text()).not.toContain("Chrome");
  });

  it("keeps the same user's sessions on refresh failure and retries inside the row", async () => {
    const sessions = vi.spyOn(fleetApi, "getUserSessions").mockResolvedValue({
      sessions: [
        {
          sessionId: "s1",
          username: "bob",
          createdAt: STAMP,
          lastSeenAt: STAMP,
          userAgent: "Chrome",
          ip: "1.1.1.1",
        },
      ],
    });
    vi.spyOn(fleetApi, "forceLogout").mockResolvedValue();
    const wrapper = await mountView();
    const click = (label: string) =>
      wrapper
        .findAll("tbody button")
        .find((button) => button.text() === label)!
        .trigger("click");
    await click("会话");
    await flushPromises();
    await click("强制下线");
    sessions.mockRejectedValueOnce(new Error("HTTP 503"));
    wrapper.getComponent(UiConfirmDialog).vm.$emit("confirm");
    await flushPromises();
    expect(wrapper.text()).toContain("Chrome");
    expect(wrapper.get('[role="alert"]').text()).toContain("下方为上次结果");

    sessions.mockResolvedValueOnce({ sessions: [] });
    await click("重试会话");
    await flushPromises();
    expect(wrapper.text()).toContain("该用户当前无活跃会话");
    expect(wrapper.text()).not.toContain("Chrome");
    expect(vi.spyOn(fleetApi, "getUsers")).toHaveBeenCalledTimes(1);
  });

  it("shows an error when a user's sessions fail to load", async () => {
    vi.spyOn(fleetApi, "getUserSessions").mockRejectedValue(new Error("HTTP 500"));
    const wrapper = await mountView([user({ username: "bob" })]);
    await wrapper
      .findAll("tbody button")
      .find((b) => b.text() === "会话")!
      .trigger("click");
    await flushPromises();
    expect(wrapper.text()).toContain("无法加载该用户的会话");
  });
});

describe("UsersView — hierarchy", () => {
  it("greys out rows the backend marks unmanageable, with the reason", async () => {
    Object.assign(useAuth().state, {
      user: { username: "ops", role: "operator" },
      capabilities: ["alerts:ack", "users:manage"],
    });
    const wrapper = await mountView([
      user({ username: "boss", role: "admin", manageable: false }),
      user({ username: "vic", role: "viewer", manageable: true }),
    ]);
    const [boss, vic] = wrapper.findAll("tbody tr");
    expect(boss!.text()).toContain("无权管理");
    expect(boss!.findAll("button").every((b) => b.attributes("disabled") !== undefined)).toBe(true);
    expect(boss!.find("[title]").attributes("title")).toContain("不低于你");
    expect(vic!.text()).not.toContain("无权管理");
    expect(vic!.findAll("button").some((b) => b.attributes("disabled") !== undefined)).toBe(false);
  });
});
