/**
 * The header of a PCD point-cloud file, read the same way by the backend's upload check and the
 * console's renderer. One reader means the upload refuses exactly the files the renderer cannot
 * draw: a compressed or ASCII body would otherwise be accepted and then render as an empty grid.
 *
 * Callers decode the first `PCD_HEADER_SCAN_BYTES` bytes as Latin-1 or ASCII themselves (Node and
 * the browser decode differently); this module only reads text, so it stays environment-free.
 */

/** How far into the file the header is looked for. */
export const PCD_HEADER_SCAN_BYTES = 64 * 1024;

export interface PcdFieldDescriptor {
  name: string;
  size: number;
  type: string;
  count: number;
  offset: number;
}

export interface PcdHeader {
  /** Bytes from the start of the file to the first point. */
  headerLength: number;
  pointCount: number;
  /** Bytes per point. */
  pointStride: number;
  fields: PcdFieldDescriptor[];
}

export type PcdHeaderResult =
  | { ok: true; header: PcdHeader }
  | { ok: false; reason: "no-data-line" }
  | { ok: false; reason: "unsupported-data"; dataType: string };

export const readPcdHeader = (headerText: string): PcdHeaderResult => {
  // The DATA token itself, not a prefix: `binary_compressed` is LZF-packed, and reading it with
  // the uncompressed stride yields an empty grid with no error.
  const match = headerText.match(/(?:^|\n)DATA[ \t]+(\S+)[^\r\n]*\r?\n/i);
  if (!match || match.index === undefined) {
    return { ok: false, reason: "no-data-line" };
  }
  const dataType = (match[1] ?? "").toLowerCase();
  if (dataType !== "binary") {
    return { ok: false, reason: "unsupported-data", dataType };
  }

  const headerLength = match.index + match[0].length;
  const header: Record<string, string[]> = {};
  for (const line of headerText.slice(0, headerLength).split(/\r?\n/)) {
    const [keyword, ...rest] = line.trim().split(/\s+/);
    if (keyword) header[keyword.toUpperCase()] = rest;
  }

  const fields = header.FIELDS ?? [];
  const sizes = (header.SIZE ?? []).map(Number);
  const types = header.TYPE ?? [];
  const counts = (header.COUNT ?? []).map(Number);

  let stride = 0;
  const descriptors = fields.map((name, index): PcdFieldDescriptor => {
    const descriptor = {
      name,
      size: sizes[index] || 4,
      type: types[index] || "F",
      count: counts[index] || 1,
      offset: stride,
    };
    stride += descriptor.size * descriptor.count;
    return descriptor;
  });

  const width = Number(header.WIDTH?.[0] || 0);
  const height = Number(header.HEIGHT?.[0] || 1);
  return {
    ok: true,
    header: {
      headerLength,
      pointCount: Number(header.POINTS?.[0] || width * height || 0),
      pointStride: stride,
      fields: descriptors,
    },
  };
};
