import { describe, expect, it } from "vitest";
import { SEVERITIES, compareSeverity, worstSeverity, type Severity } from "../src/index";

describe("severity order", () => {
  it("sorts worst first", () => {
    const input: Severity[] = ["notice", "critical", "warning"];
    expect(input.sort(compareSeverity)).toEqual([...SEVERITIES]);
  });

  it("picks the worst of a set, and notice for none", () => {
    expect(worstSeverity(["notice", "warning", "notice"])).toBe("warning");
    expect(worstSeverity(["warning", "critical"])).toBe("critical");
    expect(worstSeverity([])).toBe("notice");
  });
});
