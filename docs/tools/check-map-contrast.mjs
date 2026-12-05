/**
 * Check map grid, scale, localization markers and point-cloud class contrast.
 * These graphics render on ros-canvas, outside the preview's semantic text/surface pairs,
 * so they need their own thresholds rather than the text table's 4.5:1 rule.
 * Read generated tokens directly: perceptual lightness is not a WCAG luminance ratio,
 * and restating colours here would test a duplicate palette rather than production values.
 *
 * Scale and localization markers are essential content graphics and use 3:1. The grid
 * is decorative reference geometry: losing it does not remove devices, roads or free space.
 * Its 1.3:1 visibility floor is a product constraint, not a WCAG conformance claim, and
 * cannot replace reviewing its prominence on the actual map.
 *
 * Usage: node docs/tools/check-map-contrast.mjs
 * Exits 1 if any pair misses its own threshold. See docs/design/design-system.md.
 */

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const STYLES = resolve(HERE, "..", "..", "frontend", "src", "styles");

/** Foreground/background pairs with their purpose-specific threshold and CLI explanation. */
const PAIRS = [
  ["map-grid", "ros-canvas", 1.3, "装饰参考线：只保可见"],
  ["map-scale", "ros-canvas", 3, "内容图形：WCAG 1.4.11"],
  // Lidar is a content marker distinct from fused localization, so it uses the 3:1 floor.
  ["ros-lidar", "ros-canvas", 3, "激光定位：必须看得见"],
];

/**
 * Point-cloud classes are translucent, so check composited colours rather than opaque
 * swatches. The canvas and each theme's obstacle-floor/floor-default alphas come from
 * generated semantic tokens, matching the values supplied to paintOccupancy.
 * Obstacle/floor separation is also essential: they encode collision vs traversability.
 */
const CLOUD_PAIRS = [
  ["ros-cloud-obstacle", "ros-canvas", 3, "障碍物：必须看得见"],
  ["ros-cloud-floor", "ros-canvas", 1.3, "可通行区：可见但不抢戏"],
  ["ros-cloud-obstacle", "ros-cloud-floor", 3, "两类之间：混淆才是真失效"],
];

/**
 * Every custom property in a block, keyed without the `--color-` prefix so that
 * colours read as `ros-canvas` and the non-colour ones (the point-cloud alphas) read
 * under their own names.
 */
const readTokens = (css) => {
  const tokens = new Map();
  for (const [, name, value] of css.matchAll(/--([\w-]+):\s*([^;]+);/g)) {
    const key = name.startsWith("color-") ? name.slice("color-".length) : name;
    if (!tokens.has(key)) tokens.set(key, value.trim());
  }
  return tokens;
};

/**
 * Read the light @theme block and explicit dark block from generated semantic.css.
 * Match the selector followed by its opening brace, not a bare mention: explanatory
 * comments can contain both selector names and example CSS without defining real tokens.
 */
const blockAfter = (css, pattern) => {
  const header = css.match(pattern);
  if (header?.index === undefined) {
    throw new Error(`semantic.css 里找不到 ${pattern}`);
  }
  const open = css.indexOf("{", header.index);
  let depth = 0;
  for (let index = open; index < css.length; index += 1) {
    if (css[index] === "{") depth += 1;
    if (css[index] === "}") {
      depth -= 1;
      if (depth === 0) return css.slice(open + 1, index);
    }
  }
  throw new Error(`${pattern} 的花括号没有闭合`);
};

const srgbToLinear = (channel) =>
  channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
const linearToSrgb = (channel) =>
  channel <= 0.0031308 ? 12.92 * channel : 1.055 * channel ** (1 / 2.4) - 0.055;
const clamp01 = (value) => Math.min(1, Math.max(0, value));

/** OKLCH to linear sRGB using Bjorn Ottosson's conversion matrices. */
const oklchToLinear = (lightness, chroma, hue) => {
  const radians = (hue * Math.PI) / 180;
  const a = chroma * Math.cos(radians);
  const b = chroma * Math.sin(radians);
  const l = (lightness + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (lightness - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (lightness - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ];
};

/**
 * Gamut-clamp and quantize to 8-bit sRGB before converting back to linear luminance;
 * unconstrained floating-point colours would test ideal values instead of displayable ones.
 */
const toLinearRgb = (value) => {
  const hex = value.match(/^#([0-9a-f]{6})$/i);
  if (hex) {
    const int = Number.parseInt(hex[1], 16);
    return [(int >> 16) & 255, (int >> 8) & 255, int & 255].map((channel) =>
      srgbToLinear(channel / 255),
    );
  }
  const oklch = value.match(/^oklch\(\s*([\d.]+)\s+([\d.]+)\s+([\d.]+)\s*\)$/);
  if (oklch) {
    return oklchToLinear(Number(oklch[1]), Number(oklch[2]), Number(oklch[3])).map((channel) =>
      srgbToLinear(Math.round(clamp01(linearToSrgb(clamp01(channel))) * 255) / 255),
    );
  }
  // Translucent colours need a known background; reject them here instead of silently passing.
  throw new Error(`无法解析颜色: ${value}（只支持 #rrggbb 与 oklch(L C H)）`);
};

const luminance = ([r, g, b]) => 0.2126 * r + 0.7152 * g + 0.0722 * b;

const contrast = (fg, bg) => {
  const [light, dark] = [luminance(fg), luminance(bg)].sort((a, b) => b - a);
  return (light + 0.05) / (dark + 0.05);
};

const ramp = readTokens(readFileSync(resolve(STYLES, "ramp.css"), "utf8"));
const semanticCss = readFileSync(resolve(STYLES, "semantic.css"), "utf8");
const themes = {
  浅色: readTokens(blockAfter(semanticCss, /^@theme\s*\{/m)),
  深色: readTokens(blockAfter(semanticCss, /^:root\[data-theme="dark"\]\s*\{/m)),
};

/** Follow one semantic var(--color-...) reference into the primitive ramp. */
const resolve1 = (tokens, name) => {
  const value = tokens.get(name);
  if (value === undefined) throw new Error(`token 缺失: --color-${name}`);
  const indirect = value.match(/^var\(--color-([\w-]+)\)$/);
  return indirect ? (ramp.get(indirect[1]) ?? tokens.get(indirect[1])) : value;
};

/**
 * This check composites in linear light before calculating luminance; interpolating
 * gamma-encoded sRGB channels would produce a different, darker result.
 */
const composite = (fgLinear, bgLinear, alpha) =>
  fgLinear.map((channel, index) => channel * alpha + bgLinear[index] * (1 - alpha));

let failed = 0;
const report = (themeName, label, ratio, floor, why) => {
  const pass = ratio >= floor;
  if (!pass) failed += 1;
  console.log(
    `  ${themeName}  ${label.padEnd(38)} ${ratio.toFixed(2)}:1  ≥${floor}  ` +
      `${pass ? "PASS" : "FAIL"}  ${why}`,
  );
};

console.log("地图非文本图形对比度（下限按各自用途，见文件头）\n");
for (const [themeName, tokens] of Object.entries(themes)) {
  for (const [fgName, bgName, floor, why] of PAIRS) {
    const ratio = contrast(
      toLinearRgb(resolve1(tokens, fgName)),
      toLinearRgb(resolve1(tokens, bgName)),
    );
    report(themeName, `${fgName} on ${bgName}`, ratio, floor, why);
  }

  const canvas = toLinearRgb(resolve1(tokens, "ros-canvas"));
  // Read the alphas rather than restating them: the point of generating the tokens
  // is that this check and the renderer cannot disagree about what will be drawn.
  const alphaOf = (name) => {
    const raw = tokens.get(`${name}-alpha`);
    if (raw === undefined) throw new Error(`token 缺失: --${name}-alpha`);
    return Number(raw) / 255;
  };
  const washed = (name) =>
    name === "ros-canvas"
      ? canvas
      : composite(toLinearRgb(resolve1(tokens, name)), canvas, alphaOf(name));

  for (const [fgName, bgName, floor, why] of CLOUD_PAIRS) {
    report(
      themeName,
      `${fgName} on ${bgName}`,
      contrast(washed(fgName), washed(bgName)),
      floor,
      why,
    );
  }
}

if (failed > 0) {
  console.error(`\n${failed} 组不达下限。`);
  process.exit(1);
}
console.log("\n全部达标。");
