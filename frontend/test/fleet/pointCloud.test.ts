import { describe, it, expect } from "vitest";
import {
  buildOccupancyGrid,
  CELL_EMPTY,
  CELL_FLOOR,
  CELL_OBSTACLE,
  classifyPoint,
  derivePointCloudGeometry,
  paintOccupancy,
  parsePcdHeader,
  readScalar,
} from "@/lib/fleet/pointCloud";
import type { PointCloudPalette } from "@/lib/fleet/pointCloud";

/**
 * The point-cloud pipeline had no tests at all in the previous console — it was 375 lines of
 * binary parsing and pixel arithmetic inside the frontend, and the only way to find
 * out whether it worked was to look at a map.
 *
 * These build real binary PCD buffers rather than mocking the parser, because the
 * offsets and the little-endian reads are exactly the part that a mock would assume
 * correct.
 */
interface TestPoint {
  x: number;
  y: number;
  z: number;
  intensity?: number;
}

const FIELD_BYTES = 4;

const buildPcd = (
  points: TestPoint[],
  options: { data?: string; fields?: string } = {},
): ArrayBuffer => {
  const fields = options.fields ?? "x y z intensity";
  const fieldCount = fields.split(" ").length;
  const header =
    `# .PCD v0.7\nVERSION 0.7\nFIELDS ${fields}\n` +
    `SIZE ${Array(fieldCount).fill(4).join(" ")}\n` +
    `TYPE ${Array(fieldCount).fill("F").join(" ")}\n` +
    `COUNT ${Array(fieldCount).fill(1).join(" ")}\n` +
    `WIDTH ${points.length}\nHEIGHT 1\nPOINTS ${points.length}\n` +
    `DATA ${options.data ?? "binary"}\n`;
  const headerBytes = new TextEncoder().encode(header);
  const stride = fieldCount * FIELD_BYTES;
  const buffer = new ArrayBuffer(headerBytes.length + points.length * stride);
  new Uint8Array(buffer).set(headerBytes, 0);

  const view = new DataView(buffer);
  points.forEach((point, index) => {
    const offset = headerBytes.length + index * stride;
    view.setFloat32(offset, point.x, true);
    view.setFloat32(offset + 4, point.y, true);
    view.setFloat32(offset + 8, point.z, true);
    if (fieldCount > 3) {
      view.setFloat32(offset + 12, point.intensity ?? 0, true);
    }
  });
  return buffer;
};

/** A 2x2 grid of 1 m cells at the origin, so cell indices are readable by hand. */
const UNIT_SCENE = {
  resolution: 1,
  origin: { x: 0, y: 0, yaw: 0 },
  width: 2,
  height: 2,
};
const BANDS = {
  floor_band: { min_z: -0.2, max_z: 0.2 },
  obstacle_band: { min_z: 0.5, max_z: 3 },
};

describe("parsePcdHeader", () => {
  it("reads the field table and lays out the offsets", () => {
    const header = parsePcdHeader(buildPcd([{ x: 0, y: 0, z: 0 }]));

    expect(header.pointCount).toBe(1);
    expect(header.pointStride).toBe(16);
    expect(header.fields.map((field) => [field.name, field.offset])).toEqual([
      ["x", 0],
      ["y", 4],
      ["z", 8],
      ["intensity", 12],
    ]);
  });

  it("refuses an ASCII cloud instead of misreading it as binary", () => {
    // The reader is deliberately narrow. Silently treating ASCII bytes as floats
    // would produce a plausible-looking grid of nonsense.
    expect(() => parsePcdHeader(buildPcd([], { data: "ascii" }))).toThrow(/DATA binary/);
  });

  it("refuses binary_compressed instead of reading LZF bytes with the uncompressed stride", () => {
    // `DATA binary_compressed` starts with `DATA binary`; matched as a prefix it parsed
    // without error and drew an empty grid.
    expect(() =>
      parsePcdHeader(buildPcd([{ x: 0, y: 0, z: 0 }], { data: "binary_compressed" })),
    ).toThrow(/binary_compressed/);
  });

  it("assumes 4-byte floats for a header that omits SIZE and TYPE", () => {
    // Not every writer emits the full set, and guessing wrong shifts every offset
    // after the missing field — which corrupts the whole cloud rather than one point.
    const header = parsePcdHeader(
      new TextEncoder().encode("FIELDS x y z\nWIDTH 1\nHEIGHT 1\nDATA binary\n\0\0\0\0").buffer,
    );

    expect(header.pointStride).toBe(12);
    expect(header.fields.map((field) => field.type)).toEqual(["F", "F", "F"]);
  });

  it("derives the point count from WIDTH x HEIGHT when POINTS is missing", () => {
    const header = parsePcdHeader(
      new TextEncoder().encode("FIELDS x\nSIZE 4\nTYPE F\nWIDTH 4\nHEIGHT 3\nDATA binary\n").buffer,
    );

    expect(header.pointCount).toBe(12);
  });

  it("reads a vector field's declared count into the stride", () => {
    const header = parsePcdHeader(
      new TextEncoder().encode(
        "FIELDS x normal\nSIZE 4 4\nTYPE F F\nCOUNT 1 3\nWIDTH 1\nHEIGHT 1\nDATA binary\n",
      ).buffer,
    );

    expect(header.pointStride).toBe(16);
    expect(header.fields[1]?.count).toBe(3);
  });
});

describe("readScalar", () => {
  const view = new DataView(new ArrayBuffer(8));

  it("returns NaN for a vector field rather than reading its first element", () => {
    expect(
      readScalar(view, 0, {
        name: "n",
        size: 4,
        type: "F",
        count: 3,
        offset: 0,
      }),
    ).toBeNaN();
  });

  it("returns NaN for a width this reader does not handle", () => {
    expect(
      readScalar(view, 0, {
        name: "n",
        size: 3,
        type: "U",
        count: 1,
        offset: 0,
      }),
    ).toBeNaN();
  });

  it("reads little-endian, which is what PCD writes", () => {
    view.setFloat32(0, 1.5, true);
    expect(
      readScalar(view, 0, {
        name: "x",
        size: 4,
        type: "F",
        count: 1,
        offset: 0,
      }),
    ).toBe(1.5);
  });

  it("handles every width the scenes in this project actually use", () => {
    // A field the reader silently returns NaN for becomes a dropped point, so the
    // whole supported set is worth stating rather than assuming.
    const cases: [string, number, (value: number) => void, number][] = [
      ["F", 8, (v) => view.setFloat64(0, v, true), 2.25],
      ["I", 1, (v) => view.setInt8(0, v), -3],
      ["I", 2, (v) => view.setInt16(0, v, true), -300],
      ["I", 4, (v) => view.setInt32(0, v, true), -70000],
      ["U", 1, (v) => view.setUint8(0, v), 200],
      ["U", 2, (v) => view.setUint16(0, v, true), 60000],
      ["U", 4, (v) => view.setUint32(0, v, true), 4000000],
    ];

    for (const [type, size, write, value] of cases) {
      write(value);
      expect(
        readScalar(view, 0, { name: "f", size, type, count: 1, offset: 0 }),
        `${type}${size}`,
      ).toBe(value);
    }
  });

  it("returns NaN when there is no descriptor for the field at all", () => {
    // `fieldMap.intensity` is simply absent in a cloud without one.
    expect(readScalar(view, 0, undefined)).toBeNaN();
  });
});

describe("derivePointCloudGeometry", () => {
  it("prefers the metadata JSON over the scene definition", () => {
    const geometry = derivePointCloudGeometry(
      {
        resolution: 0.5,
        width: 10,
        height: 10,
        origin: { x: 1, y: 1, yaw: 0 },
      },
      {
        grid_size: 0.25,
        shape: { width: 4, height: 6 },
        origin: { x: -2, y: -3 },
      },
    );

    expect(geometry).toMatchObject({
      gridSize: 0.25,
      width: 4,
      height: 6,
      originX: -2,
      originY: -3,
    });
  });

  it("falls back to the scene definition, then to a 0.2 m grid at the origin", () => {
    expect(derivePointCloudGeometry({ resolution: 0.5 })).toMatchObject({
      gridSize: 0.5,
    });
    expect(derivePointCloudGeometry()).toMatchObject({
      gridSize: 0.2,
      originX: 0,
      originY: 0,
      width: 1,
      height: 1,
    });
  });

  it("derives bounds in metres from the cell count", () => {
    expect(
      derivePointCloudGeometry({}, { grid_size: 0.5, shape: { width: 8, height: 4 } }).bounds,
    ).toEqual({ minX: 0, maxX: 4, minY: 0, maxY: 2 });
  });

  it("never produces a zero-sized grid", () => {
    // A zero width allocates a zero-length raster and the backdrop silently
    // disappears; one cell at least draws something.
    expect(derivePointCloudGeometry({}, { shape: { width: 0, height: -5 } })).toMatchObject({
      width: 1,
      height: 1,
    });
  });
});

describe("classifyPoint", () => {
  it("ranks the obstacle band above the floor band", () => {
    const overlapping = {
      floor_band: { min_z: 0, max_z: 2 },
      obstacle_band: { min_z: 1, max_z: 3 },
    };
    expect(classifyPoint(1.5, overlapping)).toBe(CELL_OBSTACLE);
  });

  it("treats everything as floor when no bands are configured", () => {
    // A cloud with no z banding still has to draw something, and "all obstacle"
    // would render the whole scene as a solid block.
    expect(classifyPoint(42, {})).toBe(CELL_FLOOR);
  });

  it("drops a point outside the only band that is configured", () => {
    expect(classifyPoint(9, { obstacle_band: { min_z: 0, max_z: 1 } })).toBe(CELL_EMPTY);
  });

  it("drops a point below a configured floor band", () => {
    expect(classifyPoint(-9, { floor_band: { min_z: 0, max_z: 1 } })).toBe(CELL_EMPTY);
  });

  it("ignores a band whose bounds are not numbers", () => {
    // Hand-written metadata does contain nulls and strings; a half-parsed band must
    // not silently classify everything as an obstacle.
    expect(
      classifyPoint(0.5, {
        obstacle_band: { min_z: "low", max_z: null },
        floor_band: { min_z: 0, max_z: 1 },
      }),
    ).toBe(CELL_FLOOR);
  });
});

describe("buildOccupancyGrid", () => {
  it("bins points into cells by world position", () => {
    const grid = buildOccupancyGrid(
      buildPcd([
        { x: 0.5, y: 0.5, z: 0 },
        { x: 1.5, y: 1.5, z: 1 },
      ]),
      BANDS,
      UNIT_SCENE,
    );

    expect([...grid.occupancy]).toEqual([CELL_FLOOR, CELL_EMPTY, CELL_EMPTY, CELL_OBSTACLE]);
  });

  it("lets an obstacle win a cell whichever order the points arrive in", () => {
    const cell = (points: TestPoint[]) =>
      buildOccupancyGrid(buildPcd(points), BANDS, UNIT_SCENE).occupancy[0];

    const floorThenObstacle: TestPoint[] = [
      { x: 0.1, y: 0.1, z: 0 },
      { x: 0.2, y: 0.2, z: 1 },
    ];
    expect(cell(floorThenObstacle)).toBe(CELL_OBSTACLE);
    expect(cell([...floorThenObstacle].reverse())).toBe(CELL_OBSTACLE);
  });

  it("ignores points outside the grid instead of wrapping them", () => {
    const grid = buildOccupancyGrid(
      buildPcd([
        { x: -5, y: 0.5, z: 0 },
        { x: 99, y: 0.5, z: 0 },
        { x: 0.5, y: -5, z: 0 },
      ]),
      BANDS,
      UNIT_SCENE,
    );
    expect([...grid.occupancy]).toEqual([0, 0, 0, 0]);
  });

  it("keeps the peak intensity of a cell, not the last one written", () => {
    const grid = buildOccupancyGrid(
      buildPcd([
        { x: 0.1, y: 0.1, z: 0, intensity: 200 },
        { x: 0.2, y: 0.2, z: 0, intensity: 30 },
      ]),
      BANDS,
      UNIT_SCENE,
    );
    expect(grid.intensity[0]).toBe(200);
  });

  it("skips a point whose coordinates are not finite", () => {
    const grid = buildOccupancyGrid(buildPcd([{ x: Number.NaN, y: 0.5, z: 0 }]), BANDS, UNIT_SCENE);
    expect([...grid.occupancy]).toEqual([0, 0, 0, 0]);
  });

  it("stops at the end of a truncated file rather than reading past it", () => {
    // A cloud cut off mid-transfer still declares its original POINTS count, so the
    // loop has to notice the buffer running out. Reading past it throws in a
    // DataView, which would turn a partial download into a blank map plus an error.
    const full = buildPcd([
      { x: 0.5, y: 0.5, z: 0 },
      { x: 1.5, y: 1.5, z: 1 },
    ]);
    const truncated = full.slice(0, full.byteLength - 8);

    const grid = buildOccupancyGrid(truncated, BANDS, UNIT_SCENE);
    expect([...grid.occupancy]).toEqual([CELL_FLOOR, CELL_EMPTY, CELL_EMPTY, CELL_EMPTY]);
  });
});

describe("paintOccupancy", () => {
  const palette: PointCloudPalette = {
    obstacle: [10, 20, 30],
    floor: [40, 50, 60],
  };

  /**
   * Single-cell grids by default, so `pixels[0..3]` really is the cell under test.
   * On a 2x2 grid the row flip puts cell (0,0) on the *last* image row, which is
   * the whole point of the first case below.
   */
  const gridOf = (
    occupancy: number[],
    intensity: number[] = [],
    size = { width: 1, height: 1 },
  ) => ({
    geometry: derivePointCloudGeometry({
      resolution: 1,
      origin: { x: 0, y: 0, yaw: 0 },
      ...size,
    }),
    occupancy: new Uint8Array(occupancy),
    intensity: new Uint8Array(intensity.length ? intensity : occupancy.map(() => 0)),
  });

  it("flips rows, because world y grows upward and image rows grow downward", () => {
    // Without the flip the backdrop is mirrored against the vehicles drawn on top
    // of it, which reads as "the map is wrong" rather than "the image is upside
    // down".
    const pixels = paintOccupancy(
      gridOf([CELL_OBSTACLE, CELL_EMPTY, CELL_EMPTY, CELL_EMPTY], [], {
        width: 2,
        height: 2,
      }),
      palette,
    );

    // Grid cell (0,0) is the bottom-left, so it lands on the *last* image row.
    expect([...pixels.slice(8, 11)]).toEqual([10, 20, 30]);
    expect(pixels[3]).toBe(0);
  });

  it("uses the palette it is given rather than a hardcoded pair", () => {
    // FIXED: the previous console wrote rgb(182,237,255) / rgb(108,132,148) into the loop —
    // values chosen for a dark canvas — so the light theme drew its backdrop for
    // the wrong background, and no CSS could undo it once it was a PNG.
    const pixels = paintOccupancy(gridOf([CELL_FLOOR]), palette);
    expect([...pixels.slice(0, 3)]).toEqual([40, 50, 60]);
  });

  it("keeps obstacles opaque enough to read at low intensity", () => {
    const dim = paintOccupancy(gridOf([CELL_OBSTACLE], [0]), palette);
    const bright = paintOccupancy(gridOf([CELL_OBSTACLE], [255]), palette);
    expect(dim[3]).toBe(164);
    expect(bright[3]).toBe(255);
  });

  it("holds floor between 64 and 146, and draws a zero-intensity cell at 82", () => {
    // The `|| 82` is load-bearing: a floor cell whose cloud reported no intensity
    // would otherwise be fully transparent and the drivable area would vanish.
    expect(paintOccupancy(gridOf([CELL_FLOOR], [0]), palette)[3]).toBe(82);
    expect(paintOccupancy(gridOf([CELL_FLOOR], [255]), palette)[3]).toBe(146);
    expect(paintOccupancy(gridOf([CELL_FLOOR], [100]), palette)[3]).toBe(75);
  });

  it("leaves an empty cell fully transparent", () => {
    const pixels = paintOccupancy(gridOf([CELL_EMPTY]), palette);
    expect([...pixels.slice(0, 4)]).toEqual([0, 0, 0, 0]);
  });

  it("takes the alpha floors from the palette when it supplies them", () => {
    // Machine-checked in `docs/tools/check-map-contrast.mjs`: on a near-white canvas
    // a 64%-opaque wash cannot reach 3:1 *whatever colour it is*, because the canvas
    // showing through the other 36% sets a luminance floor above the one 3:1 allows.
    // So the light theme raises the obstacle floor rather than re-picking the colour.
    const opaque = paintOccupancy(
      gridOf([CELL_OBSTACLE, CELL_FLOOR], [0, 0], { width: 1, height: 2 }),
      { ...palette, alpha: { obstacleMin: 220, floorDefault: 90 } },
    );

    // Row-flipped: cell (0,0) is the floor row's neighbour below, so read both.
    expect([...opaque].filter((_, index) => index % 4 === 3)).toEqual([90, 220]);
  });

  it("keeps the previous console's alphas when the palette omits them", () => {
    const legacy = paintOccupancy(gridOf([CELL_OBSTACLE], [0]), palette);
    expect(legacy[3]).toBe(164);
  });
});
