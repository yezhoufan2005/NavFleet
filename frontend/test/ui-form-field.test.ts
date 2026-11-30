import { describe, expect, it } from "vitest";
import { h } from "vue";
import { mount } from "@vue/test-utils";
import UiInput from "@/components/ui/UiInput.vue";
import UiFormField from "@/components/ui/UiFormField.vue";

describe("UiFormField", () => {
  it("connects the label and control and exposes required semantics", () => {
    const wrapper = mount(UiFormField, {
      props: { id: "username", label: "用户名", required: true },
      slots: { default: ({ controlAttrs }) => h("input", controlAttrs) },
    });

    expect(wrapper.find("label").attributes("for")).toBe("username");
    expect(wrapper.find("input").attributes("id")).toBe("username");
    expect(wrapper.find("input").attributes("required")).toBeDefined();
    expect(wrapper.find("input").attributes("aria-required")).toBe("true");
    expect(wrapper.text()).toContain("（必填）");
  });

  it("chains help and error text through aria-describedby", () => {
    const wrapper = mount(UiFormField, {
      props: { id: "email", label: "邮箱", help: "用于接收报表", error: "请输入邮箱" },
      slots: {
        default: ({
          controlAttrs,
        }: {
          controlAttrs: {
            id: string;
            "aria-invalid"?: "true";
            "aria-describedby"?: string;
          };
        }) => h(UiInput, { modelValue: "", ...controlAttrs }),
      },
    });
    const input = wrapper.find("input");
    const describedBy = input.attributes("aria-describedby")!.split(" ");

    expect(input.attributes("aria-invalid")).toBe("true");
    expect(describedBy).toEqual(["email-help", "email-error"]);
    expect(wrapper.find("#email-help").text()).toContain("用于接收报表");
    expect(wrapper.find("#email-error").attributes("role")).toBe("alert");
  });
});
