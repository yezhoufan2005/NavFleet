import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { h, ref } from "vue";
import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import UiScrollTable from "@/components/ui/UiScrollTable.vue";
import UiHelpTip from "@/components/ui/UiHelpTip.vue";

enableAutoUnmount(afterEach);
const observers: TestObserver[] = [];
class TestObserver {
  readonly elements = new Set<Element>();
  disconnected = false;
  constructor(private readonly callback: ResizeObserverCallback) {
    observers.push(this);
  }
  observe(element: Element) {
    this.elements.add(element);
  }
  unobserve(element: Element) {
    this.elements.delete(element);
  }
  disconnect() {
    this.disconnected = true;
  }
  fire() {
    this.callback([], this);
  }
}
beforeEach(() => {
  observers.length = 0;
  vi.stubGlobal("ResizeObserver", TestObserver);
});
afterEach(() => vi.unstubAllGlobals());

const mountTable = (help = false) =>
  mount(UiScrollTable, {
    props: { label: "读数", height: 200, minWidth: "20rem" },
    slots: {
      colgroup: () => h("colgroup", [h("col", { class: "w-20" }), h("col", { class: "w-20" })]),
      head: () =>
        h("tr", [
          h("th", { scope: "col" }, [
            "速度 (m/s)",
            ...(help ? [h(UiHelpTip, { text: "实际速度" })] : []),
          ]),
          h("th", { scope: "col" }, "电量 (%)"),
        ]),
      default: () => h("tr", [h("td", "1.20"), h("td", "80")]),
    },
  });

describe("UiScrollTable header and content", () => {
  it("keeps the visible header outside the content scroller and retains native headings", async () => {
    const wrapper = mountTable();
    await flushPromises();
    const head = wrapper.get("[data-table-head]");
    const body = wrapper.get("[data-table-body]");
    expect(body.find("[data-table-head]").exists()).toBe(false);
    expect(head.attributes("aria-hidden")).toBe("true");
    expect(head.get("table").attributes("role")).toBe("presentation");
    expect(
      body
        .get("table")
        .findAll("thead th")
        .map((cell) => cell.text()),
    ).toEqual(["速度 (m/s)", "电量 (%)"]);
    expect(body.get("caption").text()).toBe("读数");
    expect(wrapper.findAll("caption")).toHaveLength(1);
    expect(body.findAll("tbody tr")).toHaveLength(1);
    expect(wrapper.attributes("style")).toContain("height: 200px");
  });

  it("preserves one accessible help control instead of cloning it into the body", async () => {
    const wrapper = mountTable(true);
    await flushPromises();
    expect(wrapper.findAll("button")).toHaveLength(1);
    expect(wrapper.get("[data-table-head]").attributes("aria-hidden")).toBeUndefined();
    expect(wrapper.get("[data-table-body] thead th").text()).toBe("速度 (m/s)");
  });

  it("updates native column labels when the visible header changes", async () => {
    const name = ref("速度");
    const wrapper = mount(UiScrollTable, {
      slots: {
        head: () => h("tr", [h("th", { scope: "col" }, name.value)]),
        default: () => h("tr", [h("td", "1")]),
      },
    });
    await flushPromises();
    name.value = "电量";
    await flushPromises();
    expect(wrapper.get("[data-table-body] th").text()).toBe("电量");
  });

  it("synchronizes horizontal scrolling and compensates for a classic vertical scrollbar", async () => {
    const wrapper = mountTable();
    await flushPromises();
    const body = wrapper.get<HTMLElement>("[data-table-body]");
    Object.defineProperties(body.element, {
      offsetWidth: { value: 240 },
      clientWidth: { value: 220 },
      offsetHeight: { value: 160 },
      clientHeight: { value: 160 },
    });
    const owned = observers.filter((observer) => observer.elements.has(body.element));
    for (const observer of owned) observer.fire();
    await flushPromises();
    expect(wrapper.get("[data-table-head] > div").attributes("style")).toContain(
      "padding-right: 20px",
    );
    body.element.scrollLeft = 64;
    await body.trigger("scroll");
    expect(wrapper.get<HTMLElement>("[data-table-head]").element.scrollLeft).toBe(64);
    await wrapper.get("[data-table-head]").trigger("wheel", { deltaX: 16 });
    expect(body.element.scrollLeft).toBe(80);
    wrapper.unmount();
    expect(owned.every((observer) => observer.disconnected)).toBe(true);
  });
});
