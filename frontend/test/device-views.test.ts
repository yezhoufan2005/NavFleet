import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createPinia, setActivePinia } from "pinia";
import { createMemoryHistory, createRouter } from "vue-router";
import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import { fleetApi, formatStamp } from "@/lib/fleet";
import DevicesView from "@/views/DevicesView.vue";
import UiSelect from "@/components/ui/UiSelect.vue";
import UiMultiSelect from "@/components/ui/UiMultiSelect.vue";
import SceneMap from "@/components/map/SceneMap.vue";
import GpsMap from "@/components/map/GpsMap.vue";
import { useFleetStore } from "@/stores/fleet";
import {
  DEVICE_LAYOUT_STORAGE_KEY,
  MAP_READABLE_LIMIT,
  __resetDeviceView,
} from "@/composables/useDeviceView";
import { setViewportWidth } from "./setup";
import { __resetTheme } from "@/composables/useTheme";
import { usePointCloudPalette } from "@/composables/usePointCloudPalette";

/**
 * The devices page and the two maps it hosts.
 *
 * The first case is the most valuable one in this file: the Playwright suite proves
 * "the map opened on the selected vehicle" by measuring the screen box of
 * `.map-surface svg .ros-marker.fusion .ros-marker-core`. That selector is a contract
 * between a component and a spec in another workspace, and nothing but a test says so.
 */
enableAutoUnmount(afterEach);

const device = (patch: Record<string, unknown> = {}) => ({
  deviceId: "agv-01",
  deviceName: "AGV 01",
  online: true,
  sceneId: "yard",
  fusion_loc: { x: 10, y: 20, yaw: 0 },
  gps: { lat: 31.2, lng: 121.4 },
  ...patch,
});

const SCENE = {
  sceneId: "yard",
  sceneName: "北区堆场",
  resolution: 1,
  origin: { x: 0, y: 0, yaw: 0 },
  width: 100,
  height: 60,
};

const PANEL = {
  width: 800,
  height: 600,
  top: 0,
  left: 0,
  right: 800,
  bottom: 600,
  x: 0,
  y: 0,
  toJSON: () => ({}),
};

let store: ReturnType<typeof useFleetStore>;

const seed = (count = 1) => {
  store.ingestPayload(
    {
      fleetName: "示范车队",
      topicPattern: "/fleet/{deviceId}/vehicle_info",
      devices: Array.from({ length: count }, (_unused, index) =>
        device({
          deviceId: `agv-${String(index + 1).padStart(2, "0")}`,
          deviceName: `AGV ${index + 1}`,
        }),
      ),
    },
    "api",
  );
};

beforeEach(() => {
  setActivePinia(createPinia());
  localStorage.clear();
  __resetDeviceView();
  __resetTheme();
  vi.spyOn(fleetApi, "getScenes").mockResolvedValue({ items: [] });
  vi.spyOn(fleetApi, "getScene").mockRejectedValue(new Error("no scene"));
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue(PANEL);
  store = useFleetStore();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("the marker contract the e2e suite measures", () => {
  it("puts a core shape inside .ros-marker.fusion, centred on the pose", async () => {
    const wrapper = mount(SceneMap, {
      props: {
        selectedDevice: {
          deviceId: "agv-01",
          fusionLoc: { x: 10, y: 20, yaw: 0 },
        } as never,
        sceneDefinition: SCENE,
        sceneDevices: [],
        trails: {},
      },
    });
    await flushPromises();

    const marker = wrapper.find(".ros-marker.fusion");
    expect(marker.exists()).toBe(true);
    // Centred on 0,0 inside the pose-translated group: the spec reads this shape's
    // box, so an offset here would silently move what it measures.
    const core = marker.find(".ros-marker-core");
    expect(core.exists()).toBe(true);
    expect(core.attributes("cx") ?? "0").toBe("0");
    expect(marker.attributes("transform")).toContain("translate(10 20)");
  });

  it("labels the surface so the spec can find it by role", async () => {
    const wrapper = mount(SceneMap, {
      props: {
        selectedDevice: null,
        sceneDefinition: SCENE,
        sceneDevices: [],
        trails: {},
      },
    });
    await flushPromises();

    expect(wrapper.find("svg[aria-label='ROS 场景地图']").exists()).toBe(true);
  });

  it("draws a peer marker per other vehicle in the scene", async () => {
    const wrapper = mount(SceneMap, {
      props: {
        selectedDevice: {
          deviceId: "agv-01",
          fusionLoc: { x: 5, y: 5 },
        } as never,
        sceneDefinition: SCENE,
        sceneDevices: [
          { deviceId: "agv-01", fusionLoc: { x: 5, y: 5 } },
          {
            deviceId: "agv-02",
            deviceName: "AGV 2",
            fusionLoc: { x: 30, y: 30 },
          },
        ] as never,
        trails: {},
      },
    });
    await flushPromises();

    expect(wrapper.findAll(".ros-secondary-marker")).toHaveLength(1);
  });

  it("says the scene is unusable rather than drawing an empty grid", async () => {
    const wrapper = mount(SceneMap, {
      props: {
        selectedDevice: null,
        sceneDefinition: null,
        sceneDevices: [],
        trails: {},
      },
    });
    await flushPromises();

    expect(wrapper.text()).toContain("暂无可用地图");
  });
});

describe("what else the scene map draws", () => {
  const mountScene = async (props: Record<string, unknown> = {}) => {
    const wrapper = mount(SceneMap, {
      props: {
        selectedDevice: {
          deviceId: "agv-01",
          fusionLoc: { x: 10, y: 20, yaw: 0 },
          lidarLoc: { x: 12, y: 22, yaw: 0.5 },
        },
        sceneDefinition: SCENE,
        sceneDevices: [],
        trails: {},
        ...props,
      } as never,
      attachTo: document.body,
    });
    await flushPromises();
    return wrapper;
  };

  it("draws both fixes and the line between them", async () => {
    // Two independent position sources, and the gap between them is the information:
    // a large one means the fusion and the lidar disagree about where the vehicle is.
    const wrapper = await mountScene();

    expect(wrapper.find(".ros-marker.fusion").exists()).toBe(true);
    expect(wrapper.find(".ros-marker.lidar").exists()).toBe(true);
    expect(wrapper.find(".ros-link-line").exists()).toBe(true);
  });

  it("draws a trail per device that has one", async () => {
    const wrapper = await mountScene({
      sceneDevices: [
        { deviceId: "agv-01", fusionLoc: { x: 10, y: 20 } },
        { deviceId: "agv-02", fusionLoc: { x: 40, y: 30 } },
      ],
      trails: {
        "agv-01": [
          { x: 1, y: 1 },
          { x: 2, y: 2 },
        ],
        "agv-02": [
          { x: 5, y: 5 },
          { x: 6, y: 6 },
        ],
      },
    });

    expect(wrapper.find(".device-trail.selected").exists()).toBe(true);
    expect(wrapper.findAll(".device-trail.peer")).toHaveLength(1);
  });

  it("puts an image-backed scene under the markers", async () => {
    const wrapper = await mountScene({
      sceneDefinition: { ...SCENE, imageUrl: "/scenes/yard.png" },
    });

    expect(wrapper.find("image").attributes("href")).toBe("/scenes/yard.png");
    // Unrotated: the plain corner translate + upright flip, no rotate().
    expect(wrapper.find("image").attributes("transform")).toBe(
      "translate(0 0) translate(0 60) scale(1 -1)",
    );
  });

  it("rotates an image backdrop by origin.yaw about its lower-left corner", async () => {
    const wrapper = await mountScene({
      sceneDefinition: {
        ...SCENE,
        origin: { x: 5, y: -2, yaw: Math.PI / 2 },
        imageUrl: "/scenes/yard.png",
      },
    });

    expect(wrapper.find("image").attributes("transform")).toBe(
      "translate(5 -2) rotate(90) translate(0 60) scale(1 -1)",
    );
  });

  it("says so when the raster backdrop cannot be loaded", async () => {
    // The browser fetches this one, so the only signal is an `error` event on the
    // element — without handling it the operator gets a silently broken image while
    // the point-cloud path beside it reports failures properly.
    const wrapper = await mountScene({
      sceneDefinition: { ...SCENE, imageUrl: "/scenes/missing.png" },
    });
    expect(wrapper.text()).not.toContain("底图加载失败");

    await wrapper.find("image").trigger("error");

    expect(wrapper.text()).toContain("底图加载失败");
  });

  it("clears the backdrop failure when another scene is shown", async () => {
    // Keyed by href rather than by a boolean, so this needs no reset of its own —
    // and a stale "failed" notice over a perfectly good map is its own defect.
    const wrapper = await mountScene({
      sceneDefinition: { ...SCENE, imageUrl: "/scenes/missing.png" },
    });
    await wrapper.find("image").trigger("error");
    expect(wrapper.text()).toContain("底图加载失败");

    await wrapper.setProps({
      sceneDefinition: { ...SCENE, imageUrl: "/scenes/yard.png" },
    } as never);
    await flushPromises();

    expect(wrapper.text()).not.toContain("底图加载失败");
  });

  it("breaks a trail at a bad sample instead of drawing across the gap", async () => {
    // Dropping the point and joining the rest paints a straight line the vehicle
    // never drove — in a monitoring map that is a fabricated route, not a cosmetic
    // glitch. A gap has to read as a gap, so the sub-path restarts with `M`.
    const wrapper = await mountScene({
      sceneDevices: [{ deviceId: "agv-01", fusionLoc: { x: 10, y: 20 } }],
      trails: {
        "agv-01": [
          { x: 1, y: 1 },
          { x: 2, y: 2 },
          { x: Number.NaN, y: 3 },
          { x: 4, y: 4 },
        ],
      },
    });

    const path = wrapper.find(".device-trail.selected").attributes("d") ?? "";
    expect(path.match(/M/g)).toHaveLength(2);
    expect(path).toBe("M 1 1 L 2 2 M 4 4");
  });

  it("still starts the path with a moveto when the first sample is the bad one", async () => {
    // The old implementation keyed `M` off the array index, so a dropped first point
    // left the path starting with `L` — which is not a valid path at all.
    const wrapper = await mountScene({
      sceneDevices: [{ deviceId: "agv-01", fusionLoc: { x: 10, y: 20 } }],
      trails: {
        "agv-01": [
          { x: Number.NaN, y: Number.NaN },
          { x: 2, y: 2 },
          { x: 3, y: 3 },
        ],
      },
    });

    expect(wrapper.find(".device-trail.selected").attributes("d")).toBe("M 2 2 L 3 3");
  });

  it("responds to the two view controls", async () => {
    // The map already opens focused on the vehicle, so 适应场景 is the one that moves
    // first — and 定位设备 has to bring it back.
    const wrapper = await mountScene();
    const zoom = () => wrapper.text().match(/缩放\s*([\d.]+)x/)?.[1];
    const focused = zoom();

    const buttons = wrapper.findAll("button");
    await buttons.find((button) => button.text() === "适应场景")?.trigger("click");
    expect(zoom()).not.toBe(focused);

    // 定位设备 is an icon button now, so it is found by its accessible name.
    await wrapper.find("button[aria-label='定位设备']").trigger("click");
    expect(zoom()).toBe(focused);
  });

  it("wires the pointer and wheel handlers to the surface", async () => {
    // The handlers themselves are covered in `scene-viewport.test.ts`; what this
    // proves is that the template actually binds them. Events are constructed rather
    // than passed as trigger options because `clientX` is read-only on a real event.
    const wrapper = await mountScene();
    const svg = wrapper.find("svg").element;
    const zoom = () => wrapper.text().match(/缩放\s*([\d.]+)x/)?.[1];
    const before = zoom();

    svg.dispatchEvent(new WheelEvent("wheel", { deltaY: -100, clientX: 400, clientY: 300 }));
    await flushPromises();
    expect(zoom()).not.toBe(before);

    svg.dispatchEvent(
      new PointerEvent("pointerdown", { pointerId: 1, button: 0, clientX: 100, clientY: 100 }),
    );
    await flushPromises();
    expect(wrapper.find("svg").classes()).toContain("cursor-grabbing");

    svg.dispatchEvent(new PointerEvent("pointerup", { pointerId: 1, clientX: 100, clientY: 100 }));
    await flushPromises();
    expect(wrapper.find("svg").classes()).toContain("cursor-grab");
  });

  it("names the scene it is showing", async () => {
    const wrapper = await mountScene();
    expect(wrapper.text()).toContain("北区堆场");
  });

  it("reports a failed backdrop on the map, not in a toast", async () => {
    // The backdrop is what the operator is looking at; a toast about it scrolls away
    // while the missing thing stays missing.
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(new Response(null, { status: 404 }))),
    );
    const wrapper = await mountScene({
      sceneDefinition: { ...SCENE, pointCloudUrl: "/scenes/yard.pcd" },
    });
    await flushPromises();

    expect(wrapper.text()).toContain("点云背景加载失败");
    expect(wrapper.text()).toContain("点云背景");
    vi.unstubAllGlobals();
  });

  it("skips a peer that has no position yet", async () => {
    const wrapper = await mountScene({
      sceneDevices: [
        { deviceId: "agv-01", fusionLoc: { x: 10, y: 20 } },
        { deviceId: "agv-02", deviceName: "AGV 2" },
      ],
    });

    expect(wrapper.findAll(".ros-secondary-marker")).toHaveLength(0);
  });

  it("draws a vehicle that only has a lidar fix", async () => {
    const wrapper = await mountScene({
      selectedDevice: { deviceId: "agv-01", lidarLoc: { x: 30, y: 30 } },
    });

    expect(wrapper.find(".ros-marker.lidar").exists()).toBe(true);
    expect(wrapper.find(".ros-marker.fusion").exists()).toBe(false);
    expect(wrapper.find(".ros-link-line").exists()).toBe(false);
  });
});

describe("the GPS map without credentials", () => {
  it("explains what to configure instead of showing an empty map", async () => {
    const amap = await import("@/lib/amap");
    // A blank grey map here is worse than a sentence, and the previous console's sentence named the
    // wrong project's file.
    //
    // The absent state is **stubbed**, not inherited from the ambient environment. This
    // case used to rely on there being no `frontend/.env` — true on a fresh
    // checkout, and false the moment anyone configures AMap locally, at which point the
    // test failed for a reason that had nothing to do with the code. A test whose result
    // depends on a gitignored file is a test that reports the developer's machine.
    vi.spyOn(amap, "hasAmapConfig").mockReturnValue(false);
    vi.spyOn(amap, "getAmapConfigError").mockReturnValue(
      "未配置高德地图 Key，请在 frontend/.env 中填写 VITE_AMAP_KEY（见 .env.example）",
    );
    const wrapper = mount(GpsMap, {
      props: { devices: [], selectedDeviceId: "" },
    });

    expect(wrapper.text()).toContain("等待 GPS 地图接入");
    expect(wrapper.text()).toContain("frontend/.env");
  });
});

describe("the GPS map against a fake SDK", () => {
  /**
   * AMap is a third-party script that cannot run here, so the SDK is faked. What that
   * buys is coverage of the parts with judgement in them: which vehicles get markers,
   * when the fleet is framed, and what counts as a reason to redraw.
   */
  interface FakeMarker {
    position: [number, number];
    zIndex: number;
    contents: number;
    setPosition: (position: [number, number]) => void;
    setContent: (content: HTMLElement) => void;
    setzIndex: (index: number) => void;
    on: (event: "click", handler: () => void) => void;
    click: () => void;
  }

  const markers: FakeMarker[] = [];
  const calls = {
    fitView: 0,
    fitCount: 0,
    zoomAndCenter: 0,
    style: [] as string[],
  };

  const fakeAmap = () => {
    markers.length = 0;
    calls.fitView = 0;
    calls.fitCount = 0;
    calls.zoomAndCenter = 0;
    calls.style = [];

    return {
      Map: class {
        setMapStyle = (style: string): void => {
          calls.style.push(style);
        };
        setZoomAndCenter = (): void => {
          calls.zoomAndCenter += 1;
        };
        setFitView = (framed: FakeMarker[]): void => {
          calls.fitView += 1;
          calls.fitCount = framed.length;
        };
        getZoom = (): number => 12;
        add = (): void => undefined;
        remove = (marker: FakeMarker): void => {
          const index = markers.indexOf(marker);
          if (index >= 0) markers.splice(index, 1);
        };
        addControl = (): void => undefined;
        destroy = (): void => undefined;
      },
      Marker: class {
        position: [number, number];
        zIndex: number;
        contents = 1;
        private handler: (() => void) | null = null;

        constructor(options: { position: [number, number]; zIndex: number }) {
          this.position = options.position;
          this.zIndex = options.zIndex;
          markers.push(this);
        }
        setPosition = (position: [number, number]): void => {
          this.position = position;
        };
        setContent = (): void => {
          this.contents += 1;
        };
        setzIndex = (index: number): void => {
          this.zIndex = index;
        };
        on = (_event: "click", handler: () => void): void => {
          this.handler = handler;
        };
        click = (): void => this.handler?.();
      },
      Scale: class {},
      ToolBar: class {},
    };
  };

  const mountMap = async (props: {
    devices: unknown[];
    selectedDeviceId: string;
    fitDeviceIds?: string[];
  }) => {
    const amap = await import("@/lib/amap");
    vi.spyOn(amap, "hasAmapConfig").mockReturnValue(true);
    vi.spyOn(amap, "loadAmap").mockResolvedValue(fakeAmap());

    const wrapper = mount(GpsMap, { props: props as never });
    await flushPromises();
    return wrapper;
  };

  const gpsDevice = (id: string, lat: number, lng: number) => ({
    deviceId: id,
    deviceName: id.toUpperCase(),
    online: true,
    gps: { lat, lng, heading: 90 },
  });

  it("draws one marker per vehicle that reports a fix", async () => {
    await mountMap({
      devices: [
        gpsDevice("agv-01", 31.2, 121.4),
        gpsDevice("agv-02", 31.3, 121.5),
        // No fix: it belongs in the list, not on the map.
        { deviceId: "agv-03", deviceName: "AGV 03", online: true },
      ],
      selectedDeviceId: "agv-01",
    });

    expect(markers).toHaveLength(2);
  });

  it("frames the fleet once, and does not yank the view on later updates", async () => {
    // The demo fleet has a vehicle that goes offline and back, and re-fitting on every
    // device-set change pulled the map away from wherever the operator had panned it.
    const wrapper = await mountMap({
      devices: [gpsDevice("agv-01", 31.2, 121.4), gpsDevice("agv-02", 31.3, 121.5)],
      selectedDeviceId: "agv-01",
    });
    expect(calls.fitView).toBe(1);

    await wrapper.setProps({
      devices: [gpsDevice("agv-01", 31.25, 121.45), gpsDevice("agv-02", 31.3, 121.5)],
    } as never);
    await flushPromises();

    expect(calls.fitView).toBe(1);
  });

  it("frames only the active formation when 适应车队 has a filter set", async () => {
    // The GPS surface keeps every marker on the map, but 适应车队 should zoom to the
    // selected formation rather than the whole fleet. Three vehicles with a fix, two of
    // them in the filter → the fit frames two, not three.
    await mountMap({
      devices: [
        gpsDevice("agv-01", 31.2, 121.4),
        gpsDevice("agv-02", 31.3, 121.5),
        gpsDevice("agv-03", 31.4, 121.6),
      ],
      selectedDeviceId: "",
      fitDeviceIds: ["agv-01", "agv-02"],
    });

    expect(markers).toHaveLength(3);
    expect(calls.fitView).toBe(1);
    expect(calls.fitCount).toBe(2);
  });

  it("disables 适应车队 and never fits all when the formation has no GPS vehicle", async () => {
    // 仓储编队 Beta is indoor (gpsEnabled false), so filtering it leaves nothing to frame
    // on the GPS surface. The button must not silently zoom out to the whole fleet — it is
    // disabled instead. (fitDeviceIds names a device with no marker here.)
    const wrapper = await mountMap({
      devices: [gpsDevice("agv-01", 31.2, 121.4), gpsDevice("agv-02", 31.3, 121.5)],
      selectedDeviceId: "",
      fitDeviceIds: ["agv-w01"],
    });

    expect(calls.fitView).toBe(0);
    const fit = wrapper.findAll("button").find((button) => button.text() === "适应车队");
    expect(fit?.attributes("disabled")).toBeDefined();
  });

  it("re-frames when the formation filter changes, both directions", async () => {
    const wrapper = await mountMap({
      devices: [
        gpsDevice("agv-01", 31.2, 121.4),
        gpsDevice("agv-02", 31.3, 121.5),
        gpsDevice("agv-03", 31.4, 121.6),
      ],
      selectedDeviceId: "",
      fitDeviceIds: [],
    });
    // Opens framed over the whole fleet.
    expect(calls.fitCount).toBe(3);

    // 全部 → 具体: frames just that formation.
    await wrapper.setProps({ fitDeviceIds: ["agv-01", "agv-02"] } as never);
    await flushPromises();
    expect(calls.fitCount).toBe(2);

    // 具体 → 全部: frames the whole fleet again (the direction that used to do nothing).
    await wrapper.setProps({ fitDeviceIds: [] } as never);
    await flushPromises();
    expect(calls.fitCount).toBe(3);
  });

  it("redraws a marker only when something it shows has changed", async () => {
    // The watcher used to be `{ deep: true }` over the device array, so a tick that
    // moved nothing but the state of charge redrew every marker.
    const wrapper = await mountMap({
      devices: [gpsDevice("agv-01", 31.2, 121.4)],
      selectedDeviceId: "agv-01",
    });
    const drawnOnce = markers[0]?.contents;

    await wrapper.setProps({
      devices: [{ ...gpsDevice("agv-01", 31.2, 121.4), soc: 42 }],
    } as never);
    await flushPromises();

    expect(markers[0]?.contents).toBe(drawnOnce);
  });

  it("follows the theme, because the base map has its own styles", async () => {
    const { setPreference } = await import("@/composables/useTheme").then((module) =>
      module.useTheme(),
    );
    await mountMap({
      devices: [gpsDevice("agv-01", 31.2, 121.4)],
      selectedDeviceId: "agv-01",
    });

    setPreference("dark");
    await flushPromises();
    expect(calls.style.at(-1)).toContain("darkblue");
  });

  it("reports the selection when a marker is clicked", async () => {
    const wrapper = await mountMap({
      devices: [gpsDevice("agv-01", 31.2, 121.4)],
      selectedDeviceId: "",
    });

    markers[0]?.click();
    expect(wrapper.emitted("select")?.[0]).toEqual(["agv-01"]);
  });

  it("takes a vehicle off the map when it stops reporting a fix", async () => {
    const wrapper = await mountMap({
      devices: [gpsDevice("agv-01", 31.2, 121.4), gpsDevice("agv-02", 31.3, 121.5)],
      selectedDeviceId: "agv-01",
    });
    expect(markers).toHaveLength(2);

    await wrapper.setProps({
      devices: [gpsDevice("agv-01", 31.2, 121.4)],
    } as never);
    await flushPromises();

    expect(markers).toHaveLength(1);
  });

  it("draws a vehicle that reports no heading", async () => {
    // Plenty of fixes have a position and no bearing; the marker is still the point.
    await mountMap({
      devices: [
        {
          deviceId: "agv-01",
          deviceName: "AGV 01",
          online: true,
          gps: { lat: 31.2, lng: 121.4 },
        },
      ],
      selectedDeviceId: "agv-01",
    });

    expect(markers).toHaveLength(1);
  });
});

describe("the devices page", () => {
  /**
   * With a router, because the list now links to each vehicle's detail page rather than
   * only moving the map's selection — see the note in `DevicesView.vue`. Without one,
   * `RouterLink` throws from inside its own resolve.
   */
  const mountPage = async (location = "/devices") => {
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: "/:rest(.*)*", component: { template: "<i />" } }],
    });
    await router.push(location);
    await router.isReady();
    const wrapper = mount(DevicesView, {
      attachTo: document.body,
      global: { plugins: [router] },
    });
    await flushPromises();
    return wrapper;
  };

  it("opens on the map for a fleet a map can show", async () => {
    seed(3);
    const wrapper = await mountPage();

    expect(wrapper.find(".map-surface").exists()).toBe(true);
    expect(wrapper.text()).toContain("自动按车队规模选择视图");
  });

  it("opens on the list once the fleet outgrows the map", async () => {
    seed(MAP_READABLE_LIMIT + 1);
    const wrapper = await mountPage();

    expect(wrapper.find(".map-surface").exists()).toBe(false);
    expect(wrapper.find("table").exists()).toBe(true);
  });

  it("switches on request, and stops calling itself automatic", async () => {
    seed(3);
    const wrapper = await mountPage();

    // Scoped to the 视图 group. The old form — the first `aria-pressed="false"`
    // button on the page — silently started hitting the 底图 toggle when that group
    // moved ahead of this one, and then asserted nothing.
    await wrapper
      .get("[aria-label='视图']")
      .findAll("button")
      .find((button) => button.text() === "列表")!
      .trigger("click");
    await flushPromises();

    expect(wrapper.text()).not.toContain("自动按车队规模选择视图");
  });

  it("puts the appearing group before the permanent one, so buttons stay put", async () => {
    // `PageHeader` right-anchors the actions, so a group that appears on the *right*
    // pushes 视图 sideways every time you switch to the map — the control moves out
    // from under the pointer. Ordering it first is what keeps 视图 anchored.
    seed(3);
    const wrapper = await mountPage();
    const groups = wrapper.findAll("[role='group']").map((group) => group.attributes("aria-label"));

    expect(groups).toEqual(["底图", "视图"]);
  });

  it("opens the selected vehicle from the map's own list", async () => {
    // The map panel's rows select rather than navigate — that is their job, the map has
    // to be told what to centre on. But detail still has to be reachable from the map
    // (the current route structure: from the list, the map or an alert), so the selection carries
    // one link.
    seed(3);
    const wrapper = await mountPage();
    const link = wrapper.findAll("aside a").find((anchor) => anchor.text().includes("打开详情"));

    expect(link?.attributes("href")).toBe(`/devices/${store.state.selectedDeviceId}`);
  });

  it("does not mark the first row as chosen when nobody chose it", async () => {
    // `ensureSelectedDevice` auto-selects the first vehicle on every ingest, because
    // the *map* needs a subject. Painting that in the list made row one come up
    // highlighted with nothing clicked — it read as "this row is special" when it only
    // meant "this is row one". Manual review reported it as a bug, correctly.
    seed(3);
    const wrapper = await mountPage();
    await wrapper
      .get("[aria-label='视图']")
      .findAll("button")
      .find((button) => button.text() === "列表")!
      .trigger("click");
    await flushPromises();

    // The store did select one — the list just does not claim it.
    expect(store.state.selectedDeviceId).toBe("agv-01");
    for (const row of wrapper.findAll("tbody tr")) {
      expect(row.classes()).not.toContain("bg-brand-wash");
    }
  });

  it("offers the surface toggle only while a map is showing", async () => {
    seed(3);
    const wrapper = await mountPage();
    expect(wrapper.find("[aria-label='底图']").exists()).toBe(true);

    const list = wrapper.findAll("button").find((button) => button.text() === "列表");
    await list?.trigger("click");
    await flushPromises();

    expect(wrapper.find("[aria-label='底图']").exists()).toBe(false);
  });

  it("swaps the GPS surface for the scene surface", async () => {
    seed(3);
    const wrapper = await mountPage();
    expect(wrapper.findComponent(GpsMap).exists()).toBe(true);

    const scene = wrapper.findAll("button").find((button) => button.text() === "ROS");
    await scene?.trigger("click");
    await flushPromises();

    expect(wrapper.findComponent(SceneMap).exists()).toBe(true);
  });

  it("lists every device, and each row opens that vehicle", async () => {
    // The bug the manual review found: this cell used to be a button that only moved
    // the map's selection, so a healthy vehicle's detail page — and the four tabs on
    // it — could not be reached by clicking anything at all.
    seed(2);
    const wrapper = await mountPage();
    const list = wrapper.findAll("button").find((button) => button.text() === "列表");
    await list?.trigger("click");
    await flushPromises();

    expect(wrapper.text()).toContain("AGV 1");
    expect(wrapper.text()).toContain("AGV 2");

    const second = wrapper.findAll("tbody a").find((link) => link.text() === "AGV 2");
    expect(second?.attributes("href")).toBe("/devices/agv-02");

    await second?.trigger("click");
    await flushPromises();
    // Navigation is the point, and the selection still follows — so coming back to
    // the map lands on the vehicle you just looked at.
    expect(store.state.selectedDeviceId).toBe("agv-02");
  });

  it("returns an explicit layout to automatic and remembers that choice", async () => {
    seed(3);
    const wrapper = await mountPage();
    const view = wrapper.get("[aria-label='视图']");
    const choose = (name: string) => view.findAll("button").find((b) => b.text() === name)!;

    await choose("列表").trigger("click");
    expect(wrapper.find("table").exists()).toBe(true);
    expect(localStorage.getItem(DEVICE_LAYOUT_STORAGE_KEY)).toBe("list");

    await choose("自动").trigger("click");
    expect(wrapper.find(".map-surface").exists()).toBe(true);
    expect(localStorage.getItem(DEVICE_LAYOUT_STORAGE_KEY)).toBe("auto");
    expect(choose("自动").attributes("aria-pressed")).toBe("true");
  });

  it("keeps the compact roster collapsed and restores focus after dismissing it", async () => {
    setViewportWidth(900);
    seed(3);
    const wrapper = await mountPage("/devices?q=AGV+2");
    const toggle = wrapper.get<HTMLButtonElement>("button[aria-controls='device-map-roster']");
    const roster = wrapper.get("#device-map-roster");
    const map = wrapper.get(".map-surface").element;
    const detail = () => wrapper.get("[aria-label^='打开 AGV']");
    expect(toggle.attributes("aria-expanded")).toBe("false");
    expect(roster.isVisible()).toBe(false);
    expect(detail().attributes("href")).toBe("/devices/agv-01");

    await toggle.trigger("click");
    const row = roster.get("button[aria-pressed='false']");
    expect(roster.isVisible()).toBe(true);
    expect(toggle.attributes("aria-expanded")).toBe("true");
    expect(row.text()).toContain("AGV 2");
    expect(document.activeElement).toBe(row.element);
    await row.trigger("click");
    expect(row.attributes("aria-pressed")).toBe("true");
    expect(detail().attributes("href")).toBe("/devices/agv-02");

    await row.trigger("keydown", { key: "Escape" });
    expect(roster.isVisible()).toBe(false);
    expect(toggle.attributes("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(toggle.element);
    expect(wrapper.get(".map-surface").element).toBe(map);
    expect(store.state.selectedDeviceId).toBe("agv-02");
  });

  it("keeps focus in the device controls when crossing the roster breakpoint", async () => {
    seed(3);
    const wrapper = await mountPage();
    const row = wrapper.get<HTMLButtonElement>("#device-map-roster button[aria-pressed='true']");
    row.element.focus();

    setViewportWidth(900);
    await flushPromises();
    expect(row.isVisible()).toBe(true);
    expect(document.activeElement).toBe(row.element);
    const toggle = wrapper.get<HTMLButtonElement>("button[aria-controls='device-map-roster']");
    toggle.element.focus();

    setViewportWidth(1440);
    await flushPromises();
    expect(document.activeElement).toBe(row.element);
  });

  it("distinguishes loading, unavailable, and an empty snapshot", async () => {
    vi.useFakeTimers();
    const wrapper = await mountPage();
    expect(wrapper.get("[aria-busy='true']").text()).toBe("");
    expect(wrapper.text()).not.toContain("暂无设备");
    expect(wrapper.text()).not.toContain("0 台");

    await vi.advanceTimersByTimeAsync(250);
    expect(wrapper.get("[role='status']").text()).toBe("正在加载设备");

    store.state.realtime.bootstrapFailure = "unreachable";
    await flushPromises();
    expect(wrapper.get("[role='alert']").text()).toContain("无法连接后端");
    expect(wrapper.text()).not.toContain("暂无设备");

    seed(0);
    await flushPromises();
    expect(wrapper.text()).toContain("暂无设备");
    expect(wrapper.find("[role='alert']").exists()).toBe(false);
  });
});

describe("what the device list has to answer at a glance", () => {
  /** The list layout directly — the map is not the subject of any of these. */
  const mountList = async (patch: Record<string, unknown>[] = [], location = "/devices") => {
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: "/:rest(.*)*", component: { template: "<i />" } }],
    });
    await router.push(location);
    await router.isReady();
    store.ingestPayload(
      {
        fleetName: "示范车队",
        topicPattern: "/fleet/{deviceId}/vehicle_info",
        devices: patch.map((item, index) =>
          device({
            deviceId: `agv-${String(index + 1).padStart(2, "0")}`,
            deviceName: `AGV ${index + 1}`,
            ...item,
          }),
        ),
      },
      "api",
    );
    const wrapper = mount(DevicesView, {
      attachTo: document.body,
      global: { plugins: [router] },
    });
    await flushPromises();
    await wrapper
      .get("[aria-label='视图']")
      .findAll("button")
      .find((button) => button.text() === "列表")!
      .trigger("click");
    await flushPromises();
    return wrapper;
  };

  it("multi-selects status and narrows the scene options to match (faceted)", async () => {
    // Three devices across two scenes: a 预警 (warning) in dock, a 正常 and a 提示 in yard.
    const wrapper = await mountList([
      { sceneId: "yard" }, // normal
      { sceneId: "dock", warning_code: { code: 2301, info: "" } }, // 预警
      { sceneId: "yard", info_code: { code: 1101, info: "" } }, // 提示
    ]);
    const multi = (label: string) =>
      wrapper
        .findAllComponents(UiMultiSelect)
        .find((component) => component.props("ariaLabel") === label)!;

    // Pick 状态 = 预警; only the one warning device survives…
    multi("状态筛选").vm.$emit("update:modelValue", ["warning"]);
    await flushPromises();
    expect(wrapper.findAll("tbody tr.device-row")).toHaveLength(1);

    // …and 场景 now offers only the scene that has a 预警 vehicle (faceted/cascading).
    const sceneValues = multi("场景筛选")
      .props("options")
      .map((option: { value: string }) => option.value);
    expect(sceneValues).toEqual(["dock"]);
  });

  it("keeps a selected scene listed even when no device is in it any more", async () => {
    const wrapper = await mountList([{ sceneId: "yard" }]);
    const scene = wrapper
      .findAllComponents(UiMultiSelect)
      .find((component) => component.props("ariaLabel") === "场景筛选")!;
    scene.vm.$emit("update:modelValue", ["gone"]);
    await flushPromises();
    const values = scene.props("options").map((option: { value: string }) => option.value);
    expect(values).toContain("gone");
    expect(values).toContain("yard");
  });

  it("reproduces shared filters and ignores malformed query values", async () => {
    const wrapper = await mountList(
      [
        { sceneId: "yard", deviceName: "北区 1" },
        { sceneId: "dock", deviceName: "北区 2" },
        { sceneId: "yard", deviceName: "北区 3", online: false },
      ],
      "/devices?q=北区&status=normal&status=bogus&status=normal&scene=yard&scene&formation=constructor",
    );
    const names = () => wrapper.findAll("tbody a").map((link) => link.text());
    const search = wrapper.get<HTMLInputElement>("input[aria-label='搜索设备']");
    expect(search.element.value).toBe("北区");
    expect(names()).toEqual(["北区 1"]);

    await wrapper.vm.$router.push("/devices?q=北区&q=dock&scene=&status=bogus");
    await flushPromises();
    expect(search.element.value).toBe("");
    expect(names()).toEqual(["北区 1", "北区 2", "北区 3"]);
  });

  it("merges nearby filter edits and encodes a scene id as a query value", async () => {
    const sceneId = "北区&1+2";
    const wrapper = await mountList([{ sceneId }], "/devices?q=AGV&sort=name&pageSize=20");
    const multi = (label: string) =>
      wrapper.findAllComponents(UiMultiSelect).find((c) => c.props("ariaLabel") === label)!;
    const router = wrapper.vm.$router;

    multi("状态筛选").vm.$emit("update:modelValue", ["normal"]);
    multi("场景筛选").vm.$emit("update:modelValue", [sceneId]);
    await flushPromises();
    const shared = router.resolve(router.currentRoute.value.fullPath);
    expect(shared.query).toEqual({
      q: "AGV",
      sort: "name",
      pageSize: "20",
      status: "normal",
      scene: sceneId,
    });

    multi("状态筛选").vm.$emit("update:modelValue", []);
    multi("场景筛选").vm.$emit("update:modelValue", []);
    await flushPromises();
    expect(router.currentRoute.value.query).toEqual({ q: "AGV", sort: "name", pageSize: "20" });
  });

  it("batches search typing and keeps other URL options, input focus and map selection", async () => {
    const wrapper = await mountList(
      Array.from({ length: 12 }, () => ({})),
      "/devices?sort=name&page=2&from=overview#devices",
    );
    vi.useFakeTimers();
    const router = wrapper.vm.$router;
    const replace = vi.spyOn(router, "replace");
    const search = wrapper.get<HTMLInputElement>("input[aria-label='搜索设备']");
    search.element.focus();
    store.selectDevice("agv-03");

    await search.setValue("A");
    await vi.advanceTimersByTimeAsync(150);
    await search.setValue("agv-02");
    await vi.advanceTimersByTimeAsync(100);
    expect(replace).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(150);
    await flushPromises();
    expect(replace).toHaveBeenCalledTimes(1);
    expect(router.currentRoute.value.query).toEqual({
      q: "agv-02",
      sort: "name",
      from: "overview",
    });
    expect(router.currentRoute.value.hash).toBe("#devices");
    expect(document.activeElement).toBe(search.element);
    expect(store.state.selectedDeviceId).toBe("agv-03");
    expect(wrapper.findAll("tbody a").map((link) => link.text())).toEqual(["AGV 2"]);

    await search.setValue("");
    await search.trigger("keydown", { key: "Enter" });
    await flushPromises();
    expect(router.currentRoute.value.query.q).toBeUndefined();
  });

  it("search is a boolean query over name / id / scene", async () => {
    // Scenes aren't loaded in this harness, so the scene label is the raw id (yard / dock).
    const wrapper = await mountList([
      { sceneId: "yard" }, // agv-01, AGV 1
      { sceneId: "dock" }, // agv-02, AGV 2
    ]);
    const search = wrapper.get("input[aria-label='搜索设备']");

    // `agv-01 and yard` → both terms must hit; only the yard device qualifies.
    await search.setValue("agv-01 and yard");
    await search.trigger("keydown", { key: "Enter" });
    await flushPromises();
    let rows = wrapper.findAll("tbody tr.device-row");
    expect(rows).toHaveLength(1);
    expect(rows[0]!.text()).toContain("agv-01");

    // `yard or dock` → both devices come back.
    await search.setValue("yard or dock");
    await search.trigger("keydown", { key: "Enter" });
    await flushPromises();
    expect(wrapper.findAll("tbody tr.device-row")).toHaveLength(2);

    // `not dock` → excludes the dock device.
    await search.setValue("not dock");
    await search.trigger("keydown", { key: "Enter" });
    await flushPromises();
    rows = wrapper.findAll("tbody tr.device-row");
    expect(rows).toHaveLength(1);
    expect(rows[0]!.text()).toContain("agv-01");
  });

  const headers = (wrapper: Awaited<ReturnType<typeof mountList>>) =>
    wrapper.findAll("thead th").map((cell) => cell.text());

  it("carries 最近上报 and 电量, the two columns the port dropped", async () => {
    // Without them "谁快没电了、谁的数据停了" takes one detail page per vehicle instead
    // of one glance — the single largest hit to shift-duty efficiency in the parity pass.
    const wrapper = await mountList([
      { vehicle_info: { soc: 82 }, stamp: "2026-08-30T02:00:00.000Z" },
    ]);

    expect(headers(wrapper)).toEqual([
      // The expand column's header is `sr-only` text, not an empty cell — a blank
      // header announces nothing, leaving its buttons without context.
      "展开",
      "状态",
      "设备",
      // 编号 carries the arrow because it is the default sort, and the arrow is drawn
      // only on the active column — see the sorting cases below. No space between the
      // two: the label is its own element now (so its edge can be measured against the
      // column's numbers) and the gap is `gap-1` rather than a text node.
      "编号↑",
      "场景",
      "最近上报",
      "电量",
    ]);
    const cells = wrapper.findAll("tbody td").map((cell) => cell.text());
    expect(cells).toContain("82%");
    expect(cells).toContain(formatStamp("2026-08-30T02:00:00.000Z"));
  });

  it("marks the rows that need attention, and fades the ones that are gone", async () => {
    // the previous console tinted critical/warning rows and dropped offline ones to .74; the port kept
    // only the status dot. A dot answers "what state is this row in" once you are
    // already reading the row — the row treatment is what gets the answer to you before
    // you read anything, which is the entire job of a list you scan.
    const wrapper = await mountList([
      { error_code: { code: 5102, info: "" } },
      { warning_code: { code: 2301, info: "" } },
      { online: false },
      {},
    ]);

    const tones = wrapper.findAll("tbody tr").map((row) => row.attributes("data-tone"));
    expect(tones).toContain("critical");
    expect(tones).toContain("warning");
    expect(tones).toContain("offline");
    expect(tones).toContain("normal");
    // Every row carries the hook the scoped rules key on, so none of them can be
    // silently left out of the treatment.
    for (const row of wrapper.findAll("tbody tr")) {
      expect(row.classes()).toContain("device-row");
      expect(row.attributes("data-tone")).toBeTruthy();
    }
  });

  it("says 未配置场景 instead of `--` for a device with no scene", async () => {
    const wrapper = await mountList([{ sceneId: "" }]);
    expect(wrapper.text()).toContain("未配置场景");
  });

  it("prefers the scene's name over its id once the definition is known", async () => {
    const wrapper = await mountList([{ sceneId: "yard" }]);
    expect(wrapper.findAll("tbody td").map((c) => c.text())).toContain("yard");

    store.state.sceneDefinitions.yard = SCENE;
    await flushPromises();

    expect(wrapper.findAll("tbody td").map((c) => c.text())).toContain("北区堆场");
  });
});

describe("sorting the device list", () => {
  /**
   * Same shape as `mountList`, but the router is kept so a case can read the query
   * string — the sort lives there rather than in the store, so that a sorted view can
   * be pasted to a colleague (the argument 告警 already makes for its filters).
   */
  const mountSortable = async (patch: Record<string, unknown>[]) => {
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: "/:rest(.*)*", component: { template: "<i />" } }],
    });
    await router.push("/devices");
    await router.isReady();
    store.ingestPayload(
      {
        fleetName: "示范车队",
        topicPattern: "/fleet/{deviceId}/vehicle_info",
        devices: patch.map((item, index) =>
          device({
            deviceId: `agv-${String(index + 1).padStart(2, "0")}`,
            deviceName: `AGV ${index + 1}`,
            ...item,
          }),
        ),
      },
      "api",
    );
    const wrapper = mount(DevicesView, {
      attachTo: document.body,
      global: { plugins: [router] },
    });
    await flushPromises();
    await wrapper
      .get("[aria-label='视图']")
      .findAll("button")
      .find((button) => button.text() === "列表")!
      .trigger("click");
    await flushPromises();
    return { wrapper, router };
  };

  /** Row order by device id, which is the column nothing else here sorts on. */
  const orderOf = (wrapper: { findAll: (s: string) => { text: () => string }[] }) =>
    wrapper.findAll("tbody tr.device-row td:nth-child(4)").map((cell) => cell.text());

  const headerButton = (
    wrapper: Awaited<ReturnType<typeof mountSortable>>["wrapper"],
    label: string,
  ) => wrapper.findAll("thead button").find((button) => button.text().startsWith(label))!;

  const MIXED = [
    { error_code: { code: 5102, info: "" }, vehicle_info: { soc: 90 } },
    { vehicle_info: { soc: 20 } },
    { warning_code: { code: 2301, info: "" }, vehicle_info: { soc: 55 } },
  ];

  it("opens in 编号 order, so the register keeps its place while faults come and go", async () => {
    // An earlier version briefly defaulted to 状态; acceptance asked for the id order back.
    // 总览's 待处理项 is the list that answers "who needs me now" — this one is the register,
    // and a register that reorders itself as vehicles develop faults cannot be scanned.
    const { wrapper } = await mountSortable(MIXED);

    expect(orderOf(wrapper)).toEqual(["agv-01", "agv-02", "agv-03"]);
    // 编号 is the fourth column, after the expand cell, 状态 and 设备.
    expect(wrapper.get("thead th:nth-child(4)").attributes("aria-sort")).toBe("ascending");
    expect(wrapper.get("thead th:nth-child(2)").attributes("aria-sort")).toBe("none");
  });

  it("puts the vehicles in trouble first when 状态 is clicked", async () => {
    const { wrapper } = await mountSortable(MIXED);

    await headerButton(wrapper, "状态").trigger("click");
    await flushPromises();
    expect(orderOf(wrapper)).toEqual(["agv-01", "agv-03", "agv-02"]);
  });

  it("sorts by the column that was clicked, and reverses on a second click", async () => {
    const { wrapper, router } = await mountSortable(MIXED);

    await headerButton(wrapper, "电量").trigger("click");
    await flushPromises();
    // Emptiest first: the question someone clicks 电量 to ask.
    expect(orderOf(wrapper)).toEqual(["agv-02", "agv-03", "agv-01"]);
    expect(router.currentRoute.value.query).toMatchObject({ sort: "soc" });

    await headerButton(wrapper, "电量").trigger("click");
    await flushPromises();
    expect(orderOf(wrapper)).toEqual(["agv-01", "agv-03", "agv-02"]);
    expect(router.currentRoute.value.query).toMatchObject({
      sort: "soc",
      dir: "desc",
    });
  });

  it("cycles a column off on the third click, back to the default", async () => {
    // Two states cannot express "stop sorting by this": a column clicked once could only
    // ever be replaced by another, never undone. The third click writes no query params
    // at all, so it lands in the same state a fresh /devices is in.
    const { wrapper, router } = await mountSortable(MIXED);

    await headerButton(wrapper, "电量").trigger("click");
    await flushPromises();
    expect(router.currentRoute.value.query).toMatchObject({ sort: "soc" });

    await headerButton(wrapper, "电量").trigger("click");
    await flushPromises();
    expect(router.currentRoute.value.query).toMatchObject({ dir: "desc" });

    await headerButton(wrapper, "电量").trigger("click");
    await flushPromises();
    expect(router.currentRoute.value.query.sort).toBeUndefined();
    expect(router.currentRoute.value.query.dir).toBeUndefined();
    expect(orderOf(wrapper)).toEqual(["agv-01", "agv-02", "agv-03"]);
    expect(wrapper.get("thead th:nth-child(7)").attributes("aria-sort")).toBe("none");
  });

  it("reserves the arrow's slot on every header, so 电量 does not shift when selected", async () => {
    /*
     * The shift acceptance testing reported, and the one column it could happen on.
     *
     * 电量 is right-aligned, so an arrow rendered only when active appeared *between* the
     * label and the cell edge: clicking 电量 moved its own label left by the arrow's width.
     * The slot is now always in the DOM and only the glyph inside it is conditional.
     *
     * The reserve is mirrored onto the **values only**. The first attempt put it on the
     * `th` as well, which reserved the space twice there (the padding plus the slot inside
     * the button) and left the header 14px left of its own numbers — the next acceptance
     * report. Which edge actually lines up is measured in `devices.spec.ts`; what is
     * checkable here is that the two cells carry different padding on purpose.
     */
    const { wrapper } = await mountSortable(MIXED);
    const slotOf = (label: string) => headerButton(wrapper, label).find("span.w-2\\.5");

    // Present on the inactive column, and empty — the glyph says which column is in
    // effect, so putting one on all six would say nothing.
    expect(slotOf("电量").exists()).toBe(true);
    expect(slotOf("电量").text()).toBe("");

    await headerButton(wrapper, "电量").trigger("click");
    await flushPromises();
    expect(slotOf("电量").text()).toBe("↑");

    // Only the value cell reserves the slot; the header's reserve is the slot itself.
    const reserve = "pr-[1.625rem]";
    expect(wrapper.get("tbody tr.device-row td:nth-child(7)").classes()).toContain(reserve);
    expect(wrapper.get("thead th:nth-child(7)").classes()).not.toContain(reserve);
    expect(wrapper.get("thead th:nth-child(7)").classes()).toContain("px-3");
  });

  it("reads the sort out of the URL a link arrived with", async () => {
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: "/:rest(.*)*", component: { template: "<i />" } }],
    });
    await router.push("/devices?sort=id&dir=desc");
    await router.isReady();
    store.ingestPayload(
      {
        fleetName: "示范车队",
        topicPattern: "/fleet/{deviceId}/vehicle_info",
        devices: MIXED.map((item, index) =>
          device({
            deviceId: `agv-${String(index + 1).padStart(2, "0")}`,
            ...item,
          }),
        ),
      },
      "api",
    );
    const wrapper = mount(DevicesView, {
      attachTo: document.body,
      global: { plugins: [router] },
    });
    await flushPromises();
    await wrapper
      .get("[aria-label='视图']")
      .findAll("button")
      .find((button) => button.text() === "列表")!
      .trigger("click");
    await flushPromises();

    expect(orderOf(wrapper)).toEqual(["agv-03", "agv-02", "agv-01"]);
  });

  it("puts a vehicle with no reading last in both directions, not at zero", async () => {
    // The 1.0.3 lesson, applied to ordering: a missing battery reading is not 0%, and
    // sorting it as though it were would park it at whichever end reads as "extreme".
    const { wrapper } = await mountSortable([
      { vehicle_info: { soc: 40 } },
      { vehicle_info: {} },
      { vehicle_info: { soc: 10 } },
    ]);

    await headerButton(wrapper, "电量").trigger("click");
    await flushPromises();
    expect(orderOf(wrapper)).toEqual(["agv-03", "agv-01", "agv-02"]);

    await headerButton(wrapper, "电量").trigger("click");
    await flushPromises();
    expect(orderOf(wrapper)).toEqual(["agv-01", "agv-03", "agv-02"]);
  });

  it("puts the silent vehicle on top when 最近上报 is clicked", async () => {
    // Oldest first, which is the only reason to sort by this column: newest-first on a
    // healthy 1 Hz fleet reorders on millisecond noise every tick.
    const { wrapper } = await mountSortable([
      { stamp: "2026-08-30T02:00:00.000Z" },
      { stamp: "2026-08-30T00:30:00.000Z" },
      { stamp: "2026-08-30T01:00:00.000Z" },
    ]);

    await headerButton(wrapper, "最近上报").trigger("click");
    await flushPromises();
    expect(orderOf(wrapper)).toEqual(["agv-02", "agv-03", "agv-01"]);

    await headerButton(wrapper, "最近上报").trigger("click");
    await flushPromises();
    expect(orderOf(wrapper)).toEqual(["agv-01", "agv-03", "agv-02"]);
  });

  it("collates the text columns, so 设备 and 场景 find a vehicle by name", async () => {
    store.state.sceneDefinitions.yard = SCENE;
    const { wrapper } = await mountSortable([
      { deviceName: "丙车", sceneId: "yard" },
      { deviceName: "甲车", sceneId: "" },
      { deviceName: "乙车", sceneId: "yard" },
    ]);

    await headerButton(wrapper, "设备").trigger("click");
    await flushPromises();
    // zh-Hans-CN collation, i.e. pinyin: 丙 bǐng, 甲 jiǎ, 乙 yǐ.
    expect(orderOf(wrapper)).toEqual(["agv-01", "agv-02", "agv-03"]);

    await headerButton(wrapper, "场景").trigger("click");
    await flushPromises();
    // Two share 北区堆场 and fall back to the device id; 未配置场景 sorts after both.
    expect(orderOf(wrapper)).toEqual(["agv-01", "agv-03", "agv-02"]);
  });
});

describe("expanding a device row", () => {
  const mountList = async (patch: Record<string, unknown>[]) => {
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: "/:rest(.*)*", component: { template: "<i />" } }],
    });
    await router.push("/devices");
    await router.isReady();
    store.ingestPayload(
      {
        fleetName: "示范车队",
        topicPattern: "/fleet/{deviceId}/vehicle_info",
        devices: patch.map((item, index) =>
          device({
            deviceId: `agv-${String(index + 1).padStart(2, "0")}`,
            deviceName: `AGV ${index + 1}`,
            ...item,
          }),
        ),
      },
      "api",
    );
    const wrapper = mount(DevicesView, {
      attachTo: document.body,
      global: { plugins: [router] },
    });
    await flushPromises();
    await wrapper
      .get("[aria-label='视图']")
      .findAll("button")
      .find((button) => button.text() === "列表")!
      .trigger("click");
    await flushPromises();
    return wrapper;
  };

  it("turns the status dot into a sentence without leaving the list", async () => {
    const wrapper = await mountList([
      { vehicle_info: { control_mode: 1, gear: 1, speed: 1.25, soc: 60 } },
    ]);

    expect(wrapper.text()).not.toContain("控制模式");

    await wrapper.get("tbody tr.device-row").trigger("click");
    await flushPromises();

    // The enum label with its raw code, which is `formatEnum`'s contract.
    expect(wrapper.text()).toContain("自动驾驶 (1)");
    expect(wrapper.text()).toContain("1.25 m/s");
    // And the way out, for everything the card deliberately does not carry.
    expect(wrapper.findAll("tbody a").some((a) => a.text().includes("打开详情"))).toBe(true);
  });

  it("says so in aria-expanded, and points at the card it opens", async () => {
    const wrapper = await mountList([{}]);
    const toggle = wrapper.get("tbody button[aria-controls]");

    expect(toggle.attributes("aria-expanded")).toBe("false");
    await toggle.trigger("click");
    await flushPromises();

    expect(toggle.attributes("aria-expanded")).toBe("true");
    const id = toggle.attributes("aria-controls")!;
    expect(document.getElementById(id)).not.toBeNull();
  });

  it("opens one row at a time — opening another closes the first", async () => {
    // An accordion, by request: a stack of open cards turns the scannable list into a
    // wall, so opening a second row collapses the first.
    const wrapper = await mountList([{}, {}]);
    const rows = wrapper.findAll("tbody tr.device-row");

    await rows[0]!.trigger("click");
    await flushPromises();
    expect(wrapper.findAll("tbody button[aria-expanded='true']")).toHaveLength(1);

    await rows[1]!.trigger("click");
    await flushPromises();

    const open = wrapper.findAll("tbody button[aria-expanded='true']");
    expect(open).toHaveLength(1);
    // …and it is the second row's toggle that is now open, not the first.
    expect(open[0]!.attributes("aria-controls")).toContain("agv-02");
  });

  it("lets the device link navigate instead of expanding the row", async () => {
    // A click target inside a click target: without `@click.stop` on the link, opening
    // a vehicle would also toggle the card it is leaving.
    const wrapper = await mountList([{}]);
    const link = wrapper.findAll("tbody a").find((anchor) => anchor.text() === "AGV 1")!;

    await link.trigger("click");
    await flushPromises();

    expect(wrapper.get("tbody button[aria-controls]").attributes("aria-expanded")).toBe("false");
    expect(store.state.selectedDeviceId).toBe("agv-01");
  });

  it("forgets a row that left the fleet, so the open set cannot grow forever", async () => {
    const wrapper = await mountList([{}, {}]);
    await wrapper.findAll("tbody tr.device-row")[1]!.trigger("click");
    await flushPromises();
    expect(wrapper.findAll("tbody button[aria-expanded='true']")).toHaveLength(1);

    // The device is evicted from the fleet — which the backend now really does, after
    // DEVICE_RETENTION_SECONDS of silence.
    store.ingestPayload(
      {
        fleetName: "示范车队",
        topicPattern: "/fleet/{deviceId}/vehicle_info",
        devices: [device({ deviceId: "agv-01", deviceName: "AGV 1" })],
      },
      "api",
    );
    await flushPromises();

    expect(wrapper.findAll("tbody button[aria-expanded='true']")).toHaveLength(0);
  });
});

describe("the visual encodings the port flattened", () => {
  /**
   * These are asserted at all because **nothing in the repo guarded a map colour**. The
   * geometry contract has four separate guards (two e2e specs plus the marker-box cases in
   * this file), which is why the port's geometry survived intact — and why two *semantic*
   * recolours went in silently: a healthy peer painted brand, and the laser marker moved
   * from amber to blue. A rule with no test is a rule that changes by accident.
   */
  const mountScene = async (props: Record<string, unknown> = {}) => {
    const wrapper = mount(SceneMap, {
      props: {
        selectedDevice: {
          deviceId: "agv-01",
          fusionLoc: { x: 10, y: 20, yaw: 0 },
        },
        sceneDefinition: SCENE,
        sceneDevices: [],
        trails: {},
        ...props,
      } as never,
      attachTo: document.body,
    });
    await flushPromises();
    return wrapper;
  };

  it("keeps brand for the selected vehicle rather than for any healthy one", async () => {
    // The port added `[data-tone="normal"] { fill: var(--color-brand) }` for peers — the
    // same fill as the selected vehicle's own core — so on a scene of healthy vehicles
    // colour said nothing about which one you had picked.
    const wrapper = await mountScene({
      sceneDevices: [
        { deviceId: "agv-01", online: true, fusionLoc: { x: 10, y: 20 } },
        {
          deviceId: "agv-02",
          deviceName: "AGV 2",
          online: true,
          fusionLoc: { x: 30, y: 30 },
        },
      ],
    });

    // The attribute the scoped rules key on.
    expect(wrapper.get(".ros-secondary-marker").attributes("data-tone")).toBe("normal");

    /*
     * And no rule paints that tone brand. Asserted against the stylesheet text because the
     * absence of a rule is the contract — jsdom applies no scoped CSS, so a computed style
     * here would report nothing either way.
     */
    const scoped = readFileSync(resolve(__dirname, "../src/components/map/SceneMap.vue"), "utf8");
    expect(scoped).not.toMatch(/\[data-tone="normal"\]\s*\.ros-secondary-core/);
    // Offline, by contrast, does get its own rule — it is a status, not the absence of one.
    expect(scoped).toMatch(/\[data-tone="offline"\]\s*\.ros-secondary-core/);
  });

  it("pulses the selection without touching the box the e2e suite measures", async () => {
    // `.ros-marker-core`'s screen box is read by two specs. The pulse is a *sibling*
    // circle, because SVG siblings do not affect each other's bounding boxes — and a
    // `transform` animation on any ancestor group would scale the core too, which is
    // precisely what a verbatim port of the previous console's keyframe would have done.
    const wrapper = await mountScene();
    const marker = wrapper.get(".ros-marker.fusion");

    const pulse = marker.get(".ros-marker-pulse");
    const core = marker.get(".ros-marker-core");
    expect(pulse.element.parentElement).toBe(core.element.parentElement);
    // Still centred on the pose, still the contracted radius.
    expect(core.attributes("cx") ?? "0").toBe("0");
    expect(core.attributes("r")).toBe("10");
  });

  it("reads a distance off the map, not a bare multiplier", async () => {
    // `--color-map-scale` was defined in all three theme blocks and read by nothing, and
    // `check-map-contrast.mjs` already contrast-checks it against the *scene* canvas —
    // which is what says the bar belonged here rather than on the GPS map. `3.2x` is
    // relative to a fit that depends on the panel size and the scene extent, so it answers
    // nothing anyone asks.
    const wrapper = await mountScene();

    const bar = wrapper.find(".scale-bar");
    expect(bar.exists()).toBe(true);
    // A round number of metres, not whatever the panel happens to make 120px.
    // No leading `\b`: the zoom chip ends in `x`, and `x5` has no word boundary in it.
    expect(wrapper.text()).toMatch(/(?:1|2|5)0*\s?(?:km|m)\b/);
    // And a real width, so the label describes something measurable.
    expect(
      parseFloat(bar.attributes("style")?.match(/width:\s*([\d.]+)px/)?.[1] ?? "0"),
    ).toBeGreaterThan(0);
  });

  it("gives a lanelet-only scene its own ground", async () => {
    // `--color-ros-lanelet-bg` was a token with no consumer: the previous console switched the world
    // rect's fill when a scene had lane lines and no backdrop, and the port kept the token
    // and dropped the switch. Lane lines over a faint tint are hard to place.
    const plain = await mountScene();
    expect(plain.get(".ros-world-bg").classes()).not.toContain("lanelet-mode");
  });
});

describe("clearing a trail", () => {
  const mountMap = async () => {
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: "/:rest(.*)*", component: { template: "<i />" } }],
    });
    await router.push("/devices");
    await router.isReady();
    seed(2);
    const wrapper = mount(DevicesView, {
      attachTo: document.body,
      global: { plugins: [router] },
    });
    await flushPromises();
    return wrapper;
  };

  const clearButton = (wrapper: ReturnType<typeof mount>) =>
    wrapper.findAll("button").find((b) => b.text().includes("清除轨迹"));

  it("offers no control until the trail is long enough to see", async () => {
    // One point arrives with the first telemetry message and draws nothing — a bare
    // `M x y`. Counting it would put the button on screen permanently, offering to clear
    // something the operator cannot see.
    const wrapper = await mountMap();
    expect(store.trailsByDeviceId["agv-01"]).toHaveLength(1);
    expect(clearButton(wrapper)).toBeUndefined();
  });

  it("clears the selected vehicle's trail, and only that one", async () => {
    // `clearTrail` has been exported by the store with no caller: a trail
    // accumulates for as long as a vehicle is watched, so after a shift it is a scribble
    // over the whole site with no way back short of a reload.
    const wrapper = await mountMap();
    store.state.trailsByDeviceId = {
      "agv-01": [
        { x: 1, y: 1 },
        { x: 2, y: 2 },
      ],
      "agv-02": [{ x: 5, y: 5 }],
    };
    await flushPromises();

    const button = clearButton(wrapper);
    expect(button?.text()).toContain("2 点");

    await button!.trigger("click");
    await flushPromises();

    expect(store.trailsByDeviceId["agv-01"]).toBeUndefined();
    expect(store.trailsByDeviceId["agv-02"]).toHaveLength(1);
    expect(clearButton(wrapper)).toBeUndefined();
  });
});

describe("the formation filter that was declared and never built", () => {
  /**
   * `sortedFormations` / `selectFormation` / `clearFormationSelection` were exported
   * from the store with zero callers, so `selectedFormationId` was permanently `""` and
   * `filteredDevices` was always the whole fleet. These pin the control that drives them.
   */
  const FORMATIONS = [
    {
      formationId: "f-north",
      formationName: "北区编队",
      deviceIds: ["agv-01", "agv-02"],
    },
    { formationId: "f-dock", formationName: "码头编队", deviceIds: ["agv-03"] },
  ];

  const mountWithFormations = async (query = "") => {
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: "/:rest(.*)*", component: { template: "<i />" } }],
    });
    await router.push(`/devices${query}`);
    await router.isReady();
    store.ingestPayload(
      {
        fleetName: "示范车队",
        topicPattern: "/fleet/{deviceId}/vehicle_info",
        formations: FORMATIONS,
        devices: [1, 2, 3].map((index) =>
          device({
            deviceId: `agv-0${index}`,
            deviceName: `AGV ${index}`,
            sceneId: index === 3 ? "dock" : "yard",
          }),
        ),
      },
      "api",
    );
    const wrapper = mount(DevicesView, {
      attachTo: document.body,
      global: { plugins: [router] },
    });
    await flushPromises();
    return { wrapper, router };
  };

  /**
   * The filter is a `UiSelect`, whose list lives in a portal that jsdom cannot open
   * meaningfully — so these cases read its `options` prop and drive its emission. That is
   * the boundary this view owns; the primitive's own value mapping is covered in
   * `ui-select.test.ts`, and the popup's placement in `shell.spec.ts`.
   */
  const filter = (wrapper: ReturnType<typeof mount>) =>
    wrapper
      .findAllComponents(UiSelect)
      .find((component) => component.props("ariaLabel") === "编队筛选")!;

  const choose = async (wrapper: ReturnType<typeof mount>, value: string): Promise<void> => {
    filter(wrapper).vm.$emit("update:modelValue", value);
    await flushPromises();
  };

  it("offers one option per formation, plus 全部编队", async () => {
    const { wrapper } = await mountWithFormations();
    const options = filter(wrapper)
      .props("options")
      .map((option) => option.label);

    expect(options[0]).toBe("全部编队");
    expect(options).toHaveLength(3);
    // Order comes from `sortedFormations` (by id), so assert the set rather than
    // restating that sort here — pinning it twice means changing it in two places.
    expect(options.slice(1).join(" ")).toContain("北区编队");
    expect(options.slice(1).join(" ")).toContain("码头编队");
    // The member count rides along, because "which formation" and "how big is it" get
    // asked together.
    expect(options.find((text: string) => text.includes("北区编队"))).toContain("2");
  });

  it("stays out of the way when no formation is configured", async () => {
    // An empty filter is worse than no filter — 总览 already says 未配置编队.
    seed(2);
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: "/:rest(.*)*", component: { template: "<i />" } }],
    });
    await router.push("/devices");
    await router.isReady();
    const wrapper = mount(DevicesView, { global: { plugins: [router] } });
    await flushPromises();

    expect(wrapper.findComponent(UiSelect).exists()).toBe(false);
  });

  it("puts the choice in the URL rather than in a local ref", async () => {
    // 告警 already treats the query string as the source of truth for its filters, so a
    // pasted link reproduces the view. The same has to hold here.
    const { wrapper, router } = await mountWithFormations();

    await choose(wrapper, "f-north");

    expect(router.currentRoute.value.query.formation).toBe("f-north");
    expect(store.state.selectedFormationId).toBe("f-north");
  });

  it("actually narrows the list, which is the whole point", async () => {
    const { wrapper } = await mountWithFormations();
    await choose(wrapper, "f-dock");
    await wrapper
      .get("[aria-label='视图']")
      .findAll("button")
      .find((button) => button.text() === "列表")!
      .trigger("click");
    await flushPromises();

    const names = wrapper.findAll("tbody a").map((link) => link.text());
    expect(names).toEqual(["AGV 3"]);
  });

  it("arrives filtered from a deep link, even before the fleet does", async () => {
    // `selectFormation` ignores an id it does not know, and formations land with the
    // first snapshot — so the watcher has to depend on the formation count too, or a
    // pasted link is dropped on the floor in exactly the case it exists for.
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: "/:rest(.*)*", component: { template: "<i />" } }],
    });
    await router.push("/devices?formation=f-dock");
    await router.isReady();
    const wrapper = mount(DevicesView, { global: { plugins: [router] } });
    await flushPromises();
    expect(store.state.selectedFormationId).toBe("");

    store.ingestPayload(
      {
        fleetName: "示范车队",
        topicPattern: "/fleet/{deviceId}/vehicle_info",
        formations: FORMATIONS,
        devices: [device({ deviceId: "agv-03", sceneId: "dock" })],
      },
      "api",
    );
    await flushPromises();

    expect(store.state.selectedFormationId).toBe("f-dock");
    wrapper.unmount();
  });

  it("clears back to the whole fleet through the store, not by blanking the id", async () => {
    const { wrapper, router } = await mountWithFormations();
    await choose(wrapper, "f-north");

    await choose(wrapper, "");

    expect(store.state.selectedFormationId).toBe("");
    expect(router.currentRoute.value.query.formation).toBeUndefined();
    expect(store.filteredDevices).toHaveLength(3);
  });

  it("keeps the GPS map on the whole fleet while the list narrows", async () => {
    // The asymmetry the previous console had and the port flattened: the GPS map answers "where is the
    // fleet", so a filter must not make vehicles vanish from it — a half-empty site map
    // reads as "those vehicles are gone". `DashboardView.vue:303` passed the unfiltered
    // set for the same reason.
    const { wrapper } = await mountWithFormations();
    await choose(wrapper, "f-dock");

    expect(store.filteredDevices).toHaveLength(1);
    expect(wrapper.findComponent(GpsMap).props("devices")).toHaveLength(3);
  });
});

describe("the point-cloud palette", () => {
  it("reads the tokens rather than hardcoding a pair", () => {
    document.documentElement.style.setProperty("--color-ros-cloud-obstacle", "#010203");
    document.documentElement.style.setProperty("--ros-cloud-obstacle-alpha", "220");

    const { palette } = usePointCloudPalette();
    expect(palette.value.obstacle).toEqual([1, 2, 3]);
    expect(palette.value.alpha?.obstacleMin).toBe(220);
  });

  it("falls back to the previous console's values when no stylesheet has loaded", () => {
    document.documentElement.style.removeProperty("--color-ros-cloud-obstacle");
    const { palette } = usePointCloudPalette();

    expect(palette.value.obstacle).toEqual([182, 237, 255]);
  });
});
