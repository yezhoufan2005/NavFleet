import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { createMemoryHistory } from "vue-router";
import type { Router } from "vue-router";
import { createPinia } from "pinia";
import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import App from "@/App.vue";
import AppShell from "@/components/shell/AppShell.vue";
import { createAppRouter } from "@/router";
import { useFleetStore } from "@/stores/fleet";
import { createAuthGuard } from "@/router/guards";
import { useAuth, __resetAuth } from "@/composables/useAuth";
import { __resetNotifications, useNotifications } from "@/composables/useNotifications";
import { __resetAlertSound, __setAudioContextFactory } from "@/composables/useAlertSound";
import { SIDEBAR_STORAGE_KEY } from "@/composables/useSidebar";
import { THEME_STORAGE_KEY } from "@/composables/useTheme";
import { acceptLastSocket, openedSockets, setViewportWidth } from "./setup";
import { requestUrl } from "./helpers/requestUrl";

/**
 * The shell as a whole: which of the three top-level states renders, and whether the
 * structural promises the Playwright suite matches on actually hold.
 *
 * Those promises are worth being explicit about, because the e2e specs assert them
 * by *role* and would fail somewhere confusing if the markup drifted:
 *
 * - exactly one `banner`, and it carries the product name
 * - two named `navigation` landmarks (主导航 and 面包屑) and no unnamed one
 * - no `navigation` at all while nobody is signed in
 * - a `main` that can take focus
 *
 * Every wrapper is unmounted between cases. The session is a module singleton, so a
 * wrapper left mounted keeps reacting to it with a router that has been thrown
 * away — which surfaces as "Unhandled error during execution of component update"
 * pointing at whichever test runs next.
 */
enableAutoUnmount(afterEach);

const ADMIN = { username: "admin", role: "admin" } as const;

/** A fleet whose name is not just the product name again — see `AppTopBar`. */
const FLEET = {
  fleetName: "北区仓储车队",
  topicPattern: "/fleet/{deviceId}/vehicle_info",
  devices: [{ deviceId: "agv-01", deviceName: "AGV 01", online: true }],
};

const jsonResponse = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

let fetchMock: ReturnType<typeof vi.fn>;
let router: Router;

/**
 * Answers by endpoint rather than returning one body for everything.
 *
 * Signing in now starts the fleet bootstrap, so a single canned response would feed
 * the session payload to `/api/v1/fleet/snapshot` and leave the store holding a
 * device invented out of the `user` object. The tests that follow would still pass,
 * which is precisely the problem.
 */
const routedFetch = (session: Response, fleet: Response = jsonResponse(FLEET)) =>
  vi.fn((input: RequestInfo | URL) => {
    const url = requestUrl(input);
    if (url.includes("/scenes")) return Promise.resolve(jsonResponse({ items: [] }));
    if (url.includes("/fleet/snapshot")) return Promise.resolve(fleet);
    if (url.includes("/api/v1/alerts/dispositions")) {
      const fleetStore = useFleetStore();
      return Promise.resolve(
        jsonResponse({
          items: Object.values(fleetStore.groupedAlerts)
            .flat()
            .map((alert) => ({
              deviceId: alert.deviceId,
              alertId: alert.id,
              firstSeenAt: new Date(alert.firstSeenAt).toISOString(),
              claimedBy: null,
              claimedAt: null,
              ignoredBy: null,
              ignoredAt: null,
              ignoreReason: null,
              version: 0,
            })),
        }),
      );
    }
    if (url.includes("/api/v1/alerts")) return Promise.resolve(jsonResponse({ items: [] }));
    return Promise.resolve(session);
  });

/**
 * Boots the app the way a browser does — mount first, then navigate — rather than
 * navigating before anything has asked the backend who we are. Done the other way
 * round, the guard on a gated route waits out its full timeout because the session
 * probe has not started yet.
 */
const mountApp = async (path = "/") => {
  router = createAppRouter(createMemoryHistory());
  router.beforeEach(createAuthGuard(useAuth().state));

  const wrapper = mount(App, {
    global: { plugins: [createPinia(), router] },
    attachTo: document.body,
  });

  await router.isReady();
  await flushPromises();

  if (path !== "/") {
    await router.push(path);
    await flushPromises();
  }
  return wrapper;
};

const signedIn = async (path = "/") => {
  fetchMock = routedFetch(jsonResponse({ user: ADMIN }));
  vi.stubGlobal("fetch", fetchMock);
  return mountApp(path);
};

const openSessionMenu = async (wrapper: Awaited<ReturnType<typeof mountApp>>): Promise<void> => {
  await wrapper.find("header button[aria-haspopup]").trigger("click");
  await flushPromises();
};

/** The menu renders through a portal, so it is in the body rather than the wrapper. */
const menuItems = (role: "menuitem" | "menuitemradio" | "menuitemcheckbox"): HTMLElement[] => [
  ...document.body.querySelectorAll<HTMLElement>(`[role='${role}']`),
];

/**
 * jsdom has no Web Audio, so the top bar's sound control needs a context to unlock
 * against. Only the calls `useAlertSound` makes are provided — `alert-sound.test.ts`
 * is where the tone's shape is asserted.
 */
const fakeAudioContext = (): AudioContext => {
  // `state` has to actually flip: `unlock()` resolves `resume()` and then reads the
  // state back, so a permanently "suspended" stub stays locked forever.
  let state: AudioContextState = "suspended";
  return {
    get state() {
      return state;
    },
    currentTime: 0,
    destination: {},
    resume: () => {
      state = "running";
      return Promise.resolve();
    },
    createOscillator: () => ({
      frequency: { value: 0 },
      connect: () => undefined,
      start: () => undefined,
      stop: () => undefined,
    }),
    createGain: () => ({
      gain: {
        setValueAtTime: () => undefined,
        linearRampToValueAtTime: () => undefined,
      },
      connect: () => undefined,
    }),
  } as unknown as AudioContext;
};

beforeEach(() => {
  __resetAuth();
  __resetNotifications();
  __resetAlertSound();
  __setAudioContextFactory(fakeAudioContext);
  delete document.documentElement.dataset.theme;
  // Anonymous by default, and routed — so a test that signs in mid-case does not
  // hand the session payload to the fleet endpoints.
  fetchMock = routedFetch(new Response(null, { status: 401 }));
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("session states", () => {
  it("says it is working while the session probe is in flight", async () => {
    // A blank page during the probe is indistinguishable from a broken one.
    fetchMock.mockReturnValue(new Promise(() => undefined));
    router = createAppRouter(createMemoryHistory());
    const wrapper = mount(App, {
      global: { plugins: [createPinia(), router] },
    });
    await router.isReady();

    // The product mark and a progress line, with the wait announced to screen readers.
    expect(wrapper.find('[role="status"]').text()).toBe("正在加载");
    expect(wrapper.find("nav").exists()).toBe(false);
  });

  it("renders the login form instead of the shell when anonymous", async () => {
    fetchMock.mockResolvedValue(new Response(null, { status: 401 }));
    const wrapper = await mountApp();

    expect(wrapper.text()).toContain("请登录以访问车队监控台");
    // The absence of any navigation is the access gate, not a styling choice.
    expect(wrapper.findAll("nav")).toHaveLength(0);
    expect(wrapper.find("#main-content").exists()).toBe(false);
  });

  it("renders the shell once the session is known", async () => {
    const wrapper = await signedIn();

    expect(wrapper.find("header").exists()).toBe(true);
    expect(wrapper.find("header").text()).toContain("智能车队监控平台");
    expect(wrapper.find("#main-content").exists()).toBe(true);
    expect(wrapper.text()).not.toContain("请登录以访问车队监控台");
  });

  it("signs in from the form and swaps the login screen for the shell", async () => {
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 401 }));
    const wrapper = await mountApp();

    fetchMock.mockResolvedValueOnce(jsonResponse({ user: ADMIN }));
    await wrapper.find('input[name="username"]').setValue("admin");
    await wrapper.find('input[name="password"]').setValue("secret");
    await wrapper.find("form").trigger("submit");
    await flushPromises();

    expect(wrapper.find("nav[aria-label='主导航']").exists()).toBe(true);
  });

  it("returns to the deep link it was given once signed in", async () => {
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 401 }));
    const wrapper = await mountApp("/alerts?severity=critical");
    expect(router.currentRoute.value.query.redirect).toBe("/alerts?severity=critical");

    fetchMock.mockResolvedValueOnce(jsonResponse({ user: ADMIN }));
    await wrapper.find('input[name="username"]').setValue("admin");
    await wrapper.find('input[name="password"]').setValue("secret");
    await wrapper.find("form").trigger("submit");
    await flushPromises();

    // The target view is a lazy chunk, so the navigation settles after its import.
    await vi.waitFor(
      () => expect(router.currentRoute.value.fullPath).toBe("/alerts?severity=critical"),
      { timeout: 10_000 },
    );
  });

  it("refuses to submit an empty form and explains why", async () => {
    // the previous console returned silently from the handler, so on a browser that had not
    // enforced `required` the button looked dead.
    fetchMock.mockResolvedValue(new Response(null, { status: 401 }));
    const wrapper = await mountApp();

    await wrapper.find("form").trigger("submit");
    expect(wrapper.text()).toContain("请输入用户名和密码");
    expect(fetchMock).toHaveBeenCalledTimes(1); // the probe only
  });
});

describe("landmarks", () => {
  it("has exactly one banner and two named navigations", async () => {
    const wrapper = await signedIn();

    expect(wrapper.findAll("header")).toHaveLength(1);
    // Both are named, because there are two of them: an unnamed one would make
    // "jump to navigation" a coin flip. DOM order follows the visual layout — the
    // top bar (which holds the trail) sits above the rail.
    const labels = wrapper.findAll("nav").map((nav) => nav.attributes("aria-label"));
    expect(labels).toEqual(["面包屑", "主导航"]);
  });

  it("puts a skip link ahead of the navigation", async () => {
    // Five nav links sit between the top of the document and the content on every
    // page, so this is the difference between one keystroke and six.
    const wrapper = await signedIn();
    const skip = wrapper.find("a[href='#main-content']");

    expect(skip.exists()).toBe(true);
    expect(skip.text()).toBe("跳到主内容");
  });

  it("makes the content region focusable", async () => {
    const wrapper = await signedIn();
    expect(wrapper.find("#main-content").attributes("tabindex")).toBe("-1");
  });

  it("moves focus into the content after a navigation", async () => {
    // Otherwise a keyboard user who activates a nav link is still parked in the
    // sidebar and has to tab past all of it to reach what they asked for.
    const wrapper = await signedIn();
    await router.push("/alerts");
    await flushPromises();

    expect(document.activeElement).toBe(wrapper.find("#main-content").element);
  });

  it("does not grab focus when a reload resolves straight into a deep route", async () => {
    // Acceptance testing: "刷新页面，当前 tab 的边框会高亮". A reload lands on its URL before
    // anything is mounted, and the async auth guard means the first resolve completes
    // *after* the shell exists — so `route.path` changing from `/` to `/alerts` looked
    // exactly like a navigation. Focus went to `main`, and since the reload was itself a
    // keypress, `:focus-visible` drew a ring around the whole page. 总览 was spared only
    // because its path is already `/`.
    //
    // `AppShell` is mounted directly, over a history that **already sits on the deep
    // URL** — so the router's very first navigation starts when the plugin is installed,
    // which is after this component's hooks exist. That ordering is the whole bug, and
    // `mountApp` cannot produce it: there the route has already settled by the time the
    // session probe lets the shell render, so the old `fullPath` watcher saw nothing and
    // this case passed against the defect.
    const history = createMemoryHistory();
    history.replace("/alerts");
    const bare = createAppRouter(history);
    const wrapper = mount(AppShell, {
      props: { user: ADMIN },
      global: { plugins: [createPinia(), bare] },
      attachTo: document.body,
    });
    await bare.isReady();
    await flushPromises();

    expect(bare.currentRoute.value.path).toBe("/alerts");
    expect(wrapper.find("#main-content").exists()).toBe(true);
    expect(document.activeElement).toBe(document.body);
  });

  it("leaves focus where it is when only the query changes", async () => {
    // Every filter on 告警 writes the URL, so a `fullPath` watcher pulled focus out of
    // the search box the operator was still typing in each time the debounce committed.
    const wrapper = await signedIn("/alerts");
    const skip = wrapper.find<HTMLAnchorElement>("a[href='#main-content']");
    skip.element.focus();

    await router.push("/alerts?severity=critical");
    await flushPromises();

    expect(document.activeElement).toBe(skip.element);
  });
});

describe("the alert badge in the navigation", () => {
  /** A fleet with one alert per severity, so the tone can be checked as it drains. */
  const withAlerts = async (
    codes: Record<string, unknown> = { error_code: { code: 5102, info: "" } },
  ) => {
    fetchMock = routedFetch(
      jsonResponse({ user: ADMIN }),
      jsonResponse({
        ...FLEET,
        devices: [{ deviceId: "agv-01", deviceName: "AGV 01", online: true, ...codes }],
      }),
    );
    vi.stubGlobal("fetch", fetchMock);
    return mountApp("/");
  };

  const badge = (wrapper: Awaited<ReturnType<typeof mountApp>>) =>
    wrapper.findAll("nav[aria-label='主导航'] a").find((link) => link.text().includes("消息"))!;

  it("tells the operator something is waiting without leaving the page", async () => {
    // the previous console had this (`frontend/src/App.vue:123-126`) and the port dropped it: on 设备 /
    // 报表 / 管理 there was no way to know anything had arrived. What is lost is
    // "knowing whether to switch pages without switching pages".
    const wrapper = await withAlerts();

    expect(badge(wrapper).text()).toContain("1");
  });

  it("says what the number means, rather than leaving a bare digit", async () => {
    // The old badge announced "告警 3" and 3 could have been anything.
    const wrapper = await withAlerts();

    expect(badge(wrapper).text()).toContain("待处理 1 条");
    // The severity is in the text, not only in the pill's colour — a colourblind operator
    // gets nothing from the tone.
    expect(badge(wrapper).text()).toContain("最高告警级");
  });

  it("takes its colour from the worst severity, not always red", async () => {
    // The old one was critical-red whatever was actually there, so three 提示 rows looked
    // like a fleet on fire.
    const wrapper = await withAlerts({ info_code: { code: 1101, info: "" } });
    const pill = badge(wrapper).find("[aria-hidden='true'].rounded-full");

    expect(pill.classes()).toContain("bg-notice");
    expect(pill.classes()).not.toContain("bg-critical");
  });

  it("excludes investigating and ignored messages even if they are more severe", async () => {
    const wrapper = await withAlerts({
      error_code: { code: 5102, info: "" },
      warning_code: { code: 2301, info: "" },
      info_code: { code: 1101, info: "" },
    });
    const fleet = useFleetStore();
    const claimed = fleet.groupedAlerts.critical[0]!;
    const ignored = fleet.groupedAlerts.warning[0]!;
    fleet.applyDisposition(`${claimed.deviceId}:${claimed.id}`, {
      claimedBy: "operator-a",
      claimedAt: null,
      ignoredBy: null,
      ignoredAt: null,
      version: 1,
    });
    fleet.applyDisposition(`${ignored.deviceId}:${ignored.id}`, {
      claimedBy: null,
      claimedAt: null,
      ignoredBy: "operator-b",
      ignoredAt: null,
      version: 1,
    });
    await flushPromises();
    expect(badge(wrapper).text()).toContain("待处理 1 条（最高提示级）");
  });

  it("is absent when there is nothing waiting", async () => {
    // A permanent zero is a badge people learn to stop seeing.
    const wrapper = await signedIn();

    expect(badge(wrapper).find(".rounded-full").exists()).toBe(false);
  });
});

describe("breadcrumbs", () => {
  it("shows one crumb for a top-level section", async () => {
    const wrapper = await signedIn("/alerts");
    expect(wrapper.find("nav[aria-label='面包屑']").text()).toContain("消息");
  });

  it("builds the trail from the nesting, not from a hand-kept list", async () => {
    const wrapper = await signedIn("/devices/agv-c12");
    const crumbs = wrapper
      .find("nav[aria-label='面包屑']")
      .findAll("li")
      .map((item) => item.text().replace(/^›\s*/, ""));

    // The `:deviceId` segment resolves to the id itself (not a static "设备详情"), and
    // the default tab adds 实时: 设备 › agv-c12 › 实时.
    expect(crumbs).toEqual(["设备", "agv-c12", "实时"]);
  });

  it("does not link the page you are already on", async () => {
    const wrapper = await signedIn("/devices/agv-c12");
    const trail = wrapper.find("nav[aria-label='面包屑']");

    // 设备 and the device id are links; the current tab (实时) is not.
    expect(trail.findAll("a")).toHaveLength(2);
    expect(trail.find("[aria-current='page']").text()).toBe("实时");
  });
});

describe("sidebar", () => {
  it("starts expanded and remembers being collapsed", async () => {
    const wrapper = await signedIn();
    const toggle = () => wrapper.find("header button");

    expect(toggle().attributes("aria-label")).toBe("收起侧栏");
    await toggle().trigger("click");

    expect(toggle().attributes("aria-label")).toBe("展开侧栏");
    expect(localStorage.getItem(SIDEBAR_STORAGE_KEY)).toBe("collapsed");
  });

  it("restores the remembered width on the next visit", async () => {
    localStorage.setItem(SIDEBAR_STORAGE_KEY, "collapsed");
    // The module singleton has already read storage, so re-read it the way a fresh
    // tab would by importing into a clean module registry.
    vi.resetModules();
    const { useSidebar } = await import("@/composables/useSidebar");
    expect(useSidebar().preference.value).toBe("collapsed");
  });

  it("becomes a drawer below the lg breakpoint", async () => {
    // 240px of rail on a 900px tablet leaves too little for a map, so the rail is
    // not the user's choice down there.
    const wrapper = await signedIn();
    setViewportWidth(900);
    await flushPromises();

    expect(wrapper.find("header button").attributes("aria-label")).toBe("打开导航");
  });
});

describe("session menu", () => {
  it("names the signed-in user and their role on the trigger", async () => {
    const wrapper = await signedIn();
    const trigger = wrapper.find("header button[aria-haspopup]");

    expect(trigger.text()).toContain("admin");
    expect(trigger.text()).toContain("管理员");
  });

  it("signs out and returns to the login form", async () => {
    const wrapper = await signedIn();
    await openSessionMenu(wrapper);

    const logout = menuItems("menuitem").find((item) => item.textContent?.includes("退出"));
    expect(logout).toBeDefined();

    fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }));
    logout?.click();
    await flushPromises();

    expect(wrapper.text()).toContain("请登录以访问车队监控台");
  });

  it("carries the theme preference, which is why there is no settings page", async () => {
    const wrapper = await signedIn();
    await openSessionMenu(wrapper);

    // The menu also carries the sound preferences, so this asserts the theme
    // group is intact rather than that it is the only radio group in the menu.
    const options = menuItems("menuitemradio");
    const labels = options.map((option) => option.textContent?.replace(/[\s✓]/g, ""));
    expect(labels.slice(0, 3)).toEqual(["跟随系统", "浅色", "深色"]);
    expect(
      options.slice(0, 3).every((option) => option.querySelector("svg[aria-hidden='true']")),
    ).toBe(true);
    expect(document.body.textContent).toContain("主题 · 浅色");
    expect(document.body.textContent).toContain("告警音量");
    expect(document.body.textContent).not.toContain("本机主题");

    options.find((option) => option.textContent?.includes("深色"))?.click();
    await flushPromises();

    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe("dark");
    expect(document.documentElement.dataset.theme).toBe("dark");
  });
});

describe("document title", () => {
  it("names the current section once someone is signed in", async () => {
    await signedIn("/alerts");
    expect(document.title).toBe("消息 · 智能车队监控平台");
  });

  it("does not claim to be showing a section while nobody is signed in", async () => {
    fetchMock.mockResolvedValue(new Response(null, { status: 401 }));
    await mountApp();
    expect(document.title).toBe("智能车队监控平台");
  });
});

describe("the realtime indicator", () => {
  const indicator = (wrapper: Awaited<ReturnType<typeof mountApp>>) =>
    wrapper.find("header [role='status']");

  it("names the state in words, not only in colour", async () => {
    // A dot that only changes hue says nothing to a colourblind operator and
    // nothing at all to a screen reader. `role="status"` is what makes losing the
    // link announced rather than merely recoloured.
    const wrapper = await signedIn();
    await flushPromises();

    expect(indicator(wrapper).exists()).toBe(true);
    // A socket on its way up is not a socket coming back — this said 重连中 on
    // every cold start until the store learned the difference.
    expect(indicator(wrapper).text()).toBe("连接中");

    acceptLastSocket();
    await flushPromises();
    expect(indicator(wrapper).text()).toBe("实时");
  });

  it("reports a dropped link as a retry once it has been live", async () => {
    const wrapper = await signedIn();
    await flushPromises();
    acceptLastSocket();
    await flushPromises();

    openedSockets.at(-1)?.drop();
    await flushPromises();

    expect(indicator(wrapper).text()).toBe("重连中");
  });

  it("says the backend is down rather than showing an idle dot", async () => {
    fetchMock = routedFetch(jsonResponse({ user: ADMIN }), new Response(null, { status: 503 }));
    vi.stubGlobal("fetch", fetchMock);
    const wrapper = await mountApp();
    await flushPromises();

    expect(indicator(wrapper).text()).toBe("后端离线");
  });

  it("shows the fleet's own name, and not a second copy of the product name", async () => {
    const wrapper = await signedIn();
    await flushPromises();
    expect(wrapper.find("header").text()).toContain("北区仓储车队");

    // A deployment that never named its fleet is called 智能车队, and
    // "智能车队监控平台 · 智能车队" spends the top bar restating the title.
    fetchMock = routedFetch(
      jsonResponse({ user: ADMIN }),
      jsonResponse({ ...FLEET, fleetName: "智能车队" }),
    );
    vi.stubGlobal("fetch", fetchMock);
    __resetAuth();
    const plain = await mountApp();
    await flushPromises();

    expect(plain.find("header").text()).not.toContain("· 智能车队");
    expect(plain.find("header h1").text()).toBe("智能车队监控平台");
  });

  it("drops the socket on sign-out", async () => {
    // An authenticated socket left open behind the login screen is both a live
    // subscription nobody is watching and a claim the session no longer supports.
    const wrapper = await signedIn();
    await flushPromises();
    const socket = openedSockets.at(-1);
    expect(socket?.closed).toBe(false);

    // Menu selection is covered in the session-menu tests. Isolate the shell's
    // logout event here so portal focus timing cannot bypass the lifecycle assertion.
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }));
    wrapper.getComponent(AppShell).vm.$emit("logout");
    await flushPromises();

    await vi.waitFor(() => {
      expect(useAuth().state.status).toBe("anonymous");
      expect(socket?.closed).toBe(true);
      expect(openedSockets.some((entry) => !entry.closed)).toBe(false);
    });
  });
});

describe("recovering from a dead backend", () => {
  /** Signed in, then the fleet snapshot fails so the tone reaches `critical`. */
  const withDeadBackend = async () => {
    fetchMock = routedFetch(
      jsonResponse({ user: ADMIN }),
      jsonResponse({ error: "unavailable" }, 503),
    );
    vi.stubGlobal("fetch", fetchMock);
    return mountApp("/");
  };

  const retry = (wrapper: Awaited<ReturnType<typeof mountApp>>) =>
    wrapper.findAll("header button").find((b) => b.text() === "重试");

  it("offers a retry beside the badge that reports the problem", async () => {
    // Without it, the only way to recover when the backend came back was to reload the page.
    const wrapper = await withDeadBackend();

    expect(wrapper.text()).toContain("后端离线");
    expect(retry(wrapper)).toBeDefined();
  });

  it("hides the retry while one is already in flight", async () => {
    // The tone is `pending` during the bootstrap, and a second button competing with an
    // in-flight attempt just looks broken.
    const wrapper = await signedIn();
    useFleetStore().state.realtime.bootstrapPending = true;
    await flushPromises();

    expect(retry(wrapper)).toBeUndefined();
  });

  it("re-fetches and re-opens the socket, then says so when it is still down", async () => {
    // Both, because they fail independently: a REST failure leaves the socket alone, and
    // retrying only the snapshot would leave the link still down.
    const wrapper = await withDeadBackend();
    fetchMock.mockClear();
    __resetNotifications();

    await retry(wrapper)!.trigger("click");
    await flushPromises();

    expect(fetchMock.mock.calls.some(([url]) => String(url).includes("/fleet/snapshot"))).toBe(
      true,
    );
    // Still 503, so the operator is told rather than left watching an unchanged badge.
    expect(useNotifications().items.at(-1)?.message).toContain("仍然无法连接");
  });
});

describe("the wall display", () => {
  it("renders without the shell", async () => {
    const wrapper = await signedIn("/wall");

    expect(wrapper.text()).toContain("车队大屏值班");
    // No sidebar, no top bar, no session menu: it has to be non-interactive. The wall's own
    // header region is a plain div, so a <header> element still means the shell is present.
    expect(wrapper.find("header").exists()).toBe(false);
    expect(wrapper.findAll("nav")).toHaveLength(0);
  });
});

describe("the sound control", () => {
  /**
   * The control is both the state readout and the unlock gesture, so what matters is
   * that it *reports* being unable to sound rather than being quietly silent — that
   * state is indistinguishable from "nothing is wrong".
   */
  it("asks for the one click it needs, on every login", async () => {
    // 待就绪 rather than 未启用: the operator has not turned anything off, and the only
    // thing they can act on is the click. Arming is per login, so this is the state
    // every session opens in.
    const wrapper = await signedIn();
    const control = wrapper.get("header button[aria-label^='告警声音']");

    expect(control.text()).toContain("告警待就绪");
    expect(control.attributes("aria-pressed")).toBe("false");
    expect(control.attributes("title")).toContain("浏览器要求先有一次点击");
  });

  it("carries the three sound preferences in the session menu", async () => {
    const wrapper = await signedIn();
    await openSessionMenu(wrapper);

    const labels = menuItems("menuitemradio")
      .concat(menuItems("menuitemcheckbox"))
      .map((item) => item.textContent?.replace(/[\s✓]/g, ""));

    expect(labels).toContain("静音");
    expect(labels.some((label) => label?.startsWith("音量"))).toBe(true);
    // 免打扰 moved into its own section, so its rows are the bare labels rather than
    // 免打扰 X — the section heading carries the word now.
    expect(labels).toContain("全天");
    expect(labels.some((label) => label?.startsWith("夜间"))).toBe(true);
  });

  /**
   * After unlocking, the same control mutes and unmutes.
   *
   * It used to do nothing once unlocked: a control that reports a state, invites a
   * click and then ignores it. Found by manual review, and it is the kind of dead
   * affordance no assertion here was watching for — the old tests only checked the
   * locked label.
   */
  it("becomes the mute switch once it has been unlocked", async () => {
    const wrapper = await signedIn();
    // Found by accessible name rather than visible text: the visible word *is* the
    // state, so it changes with every one of these clicks.
    const control = () => wrapper.get("header button[aria-label^='告警声音']");

    expect(control().text()).toContain("告警待就绪");

    // First click is the browser's required gesture.
    await control().trigger("click");
    await flushPromises();
    expect(control().text()).toContain("告警响应");
    expect(control().attributes("aria-pressed")).toBe("true");

    // Second click mutes, third unmutes — and the label follows both ways.
    await control().trigger("click");
    await flushPromises();
    expect(control().text()).toContain("告警静音");
    expect(control().attributes("aria-pressed")).toBe("false");

    await control().trigger("click");
    await flushPromises();
    expect(control().text()).toContain("告警响应");
  });

  it("keeps the top bar and the session menu on one mute state", async () => {
    // Two controls for the same preference, so they must not be able to disagree.
    const wrapper = await signedIn();
    const control = () => wrapper.get("header button[aria-label^='告警声音']");

    await control().trigger("click");
    await flushPromises();
    await control().trigger("click");
    await flushPromises();

    await openSessionMenu(wrapper);
    const mute = menuItems("menuitemcheckbox").find((item) => item.textContent?.includes("静音"));
    expect(mute?.getAttribute("aria-checked")).toBe("true");
  });
});
