import { describe, expect, it } from "vitest";
import { readPcdHeader } from "../src/index";

describe("readPcdHeader", () => {
  it("lays out the field offsets and the point count", () => {
    const result = readPcdHeader(
      "VERSION .7\nFIELDS x y z intensity\nSIZE 4 4 4 1\nTYPE F F F U\nCOUNT 1 1 1 1\nWIDTH 5\nHEIGHT 2\nDATA binary\n",
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.header.pointCount).toBe(10);
    expect(result.header.pointStride).toBe(13);
    expect(result.header.fields.map((field) => field.offset)).toEqual([0, 4, 8, 12]);
  });

  it("refuses a body the renderer cannot read, naming its DATA type", () => {
    expect(readPcdHeader("FIELDS x\nDATA binary_compressed\n")).toEqual({
      ok: false,
      reason: "unsupported-data",
      dataType: "binary_compressed",
    });
    expect(readPcdHeader("FIELDS x\n")).toEqual({ ok: false, reason: "no-data-line" });
  });
});
