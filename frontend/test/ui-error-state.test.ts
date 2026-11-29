import { describe, expect, it } from "vitest";
import { mount } from "@vue/test-utils";
import UiErrorState from "@/components/ui/UiErrorState.vue";

describe("UiErrorState", () => {
  it("announces the supplied error and keeps the domain message in a slot", () => {
    const wrapper = mount(UiErrorState, {
      props: { message: "无法加载用户" },
    });
    expect(wrapper.attributes("role")).toBe("alert");
    expect(wrapper.text()).toBe("无法加载用户");
  });

  it("renders slotted error content", () => {
    const wrapper = mount(UiErrorState, {
      slots: { default: "报表加载失败，请稍后重试" },
    });
    expect(wrapper.text()).toContain("报表加载失败");
  });
});
