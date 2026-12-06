#!/usr/bin/env python3
"""Generate the ignored docs/frontend-design-system-preview.html and frontend token CSS.

Preview and production ramp/semantic CSS use the same data so colour pairs cannot drift.
Light/dark semantics are defined together; ramps use literal Primer values rather than
interpolated colours. See docs/design/design-system.md for the design contract.

Named placeholders avoid str.format's conflicts with CSS braces. Generated HTML/CSS is
passed through Prettier to keep output stable across generation and repository formatting.

Usage: python3 docs/tools/gen-design-system-preview.py
"""

import subprocess
from pathlib import Path

ORDER = [25, 50, 100, 200, 300, 400, 500, 600, 700, 800, 900, 950]

# Primitive ramps use literal Primer values so surfaces, text and borders keep a consistent
# reference palette. Slate combines light canvas/border steps with dark_dimmed dark steps;
# light and dark surface/border references occupy separate ranges.
# Text, brand and status semantics use literals where theme-specific values are needed.
# Dark text uses brighter Primer greys so even the raised surface keeps readable contrast;
# the soft appearance comes from the background, not from dimming text.
# Other ramps remain reference swatches; semantics need not reference every primitive.
RAMPS = [
    ("indigo", {25: "#f2f8ff", 50: "#ddf4ff", 100: "#b6e3ff", 200: "#80ccff",
                300: "#54aeff", 400: "#218bff", 500: "#0969da", 600: "#0550ae",
                700: "#033d8b", 800: "#0a3069", 900: "#002155", 950: "#001129"},
     "品牌 / accent（GitHub blue）"),
    ("slate", {25: "#f6f8fa", 50: "#eaeef2", 100: "#d8dee4", 200: "#d1d9e0",
               300: "#afb8c1", 400: "#8c959f", 500: "#636e7b", 600: "#545d68",
               700: "#444c56", 800: "#2d333b", 900: "#22272e", 950: "#1c2128"},
     "中性（浅端=Primer light 灰，深端=Primer dark_dimmed / Soft dark）"),
    ("blue", {25: "#f2f8ff", 50: "#ddf4ff", 100: "#b6e3ff", 200: "#80ccff",
              300: "#54aeff", 400: "#218bff", 500: "#0969da", 600: "#0550ae",
              700: "#033d8b", 800: "#0a3069", 900: "#002155", 950: "#001129"},
     "notice（同 accent，GitHub 信息蓝）"),
    ("amber", {25: "#fffbe6", 50: "#fff8c5", 100: "#fae17d", 200: "#eac54f",
               300: "#d4a72c", 400: "#bf8700", 500: "#9a6700", 600: "#7d4e00",
               700: "#633c01", 800: "#4d2d00", 900: "#3b2300", 950: "#2a1800"},
     "warning（GitHub attention/yellow）"),
    ("rose", {25: "#fff5f4", 50: "#ffebe9", 100: "#ffcecb", 200: "#ffaba8",
              300: "#ff8182", 400: "#fa4549", 500: "#cf222e", 600: "#a40e26",
              700: "#82071e", 800: "#660018", 900: "#4c0014", 950: "#37000d"},
     "critical（GitHub danger/red）"),
    ("zinc", {25: "#f6f8fa", 50: "#eaeef2", 100: "#e4e8ec", 200: "#d0d7de",
              300: "#afb8c1", 400: "#8c959f", 500: "#6e7781", 600: "#57606a",
              700: "#424a53", 800: "#32383f", 900: "#24292f", 950: "#1c2128"},
     "offline / 禁用（GitHub neutral 灰）"),
]

SEMANTIC = [
    # Surface/border references use separate light and dark slate steps.
    ("surface", "slate-25", "slate-900"),
    ("surface-raised", "white", "slate-800"),
    ("surface-sunken", "slate-50", "slate-950"),
    # Translucent neutral hover differs from both the sunken header and raised card.
    ("surface-hover", "rgba(31, 35, 40, 0.06)", "rgba(144, 157, 171, 0.10)"),
    # Literal text colours are checked even against the brightest dark raised surface.
    ("ink", "#1f2328", "#cdd9e5"),
    ("ink-muted", "#424a53", "#adbac7"),
    ("ink-subtle", "#59636e", "#909dab"),
    ("border", "slate-200", "slate-700"),  # border.default / dark_dimmed #444c56
    ("border-strong", "slate-300", "slate-600"),
    # Recessive list separators are distinct from the border/surface inequality checks.
    ("border-muted", "#e4e8ec", "#373e47"),
    # Shared near-black scrim is used with alpha, not audited as opaque text.
    ("scrim", "#010409", "#010409"),
    # Focus rings are non-text UI, outside the preview's 4.5:1 text-pair table.
    ("border-focus", "#0969da", "#539bf5"),
    # Brand uses accent blue: emphasis for white-on-solid, foreground for links/washes.
    # Dark inline links need the brighter foreground to stay readable on raised surfaces.
    ("brand", "#0969da", "#316dca"),  # accent.emphasis / dark_dimmed accent.emphasis
    ("brand-hover", "#0550ae", "#4184e4"),
    ("brand-contrast", "#ffffff", "#ffffff"),
    ("brand-ink", "#0969da", "#58a6ff"),  # accent foreground; dark links use brighter blue for raised-surface contrast.
    ("brand-wash", "#ddf4ff", "#212d40"),  # accent wash; dark uses an opaque fill for predictable contrast.
    # Notice shares accent blue; healthy status uses independent success green.
    ("notice", "#0969da", "#316dca"),
    ("notice-contrast", "#ffffff", "#ffffff"),
    ("notice-ink", "#0969da", "#58a6ff"),
    ("notice-wash", "#ddf4ff", "#212d40"),
    # Attention emphasis supports white text in both themes.
    ("warning", "#9a6700", "#966600"),
    ("warning-contrast", "#ffffff", "#ffffff"),
    ("warning-ink", "#9a6700", "#c69026"),  # attention.fg
    ("warning-wash", "#fff8c5", "#2b2517"),
    # Danger emphasis supports white text in both themes.
    ("critical", "#cf222e", "#c93c37"),  # danger.emphasis / dark_dimmed danger.emphasis
    ("critical-contrast", "#ffffff", "#ffffff"),
    ("critical-ink", "#d1242f", "#ff7b72"),  # Error text must contrast on both cards and the critical wash.
    ("critical-wash", "#ffebe9", "#2e2124"),
    # Offline uses neutral emphasis that preserves white-text contrast.
    ("offline", "#6e7781", "#545d68"),
    ("offline-contrast", "#ffffff", "#ffffff"),
    ("offline-ink", "#59636e", "#909dab"),
    ("offline-wash", "#eaeef2", "#2d333b"),
    # Success green separates healthy state from notice blue. Emphasis supports white
    # text while foreground/wash pairs carry quieter status text.
    ("success", "#1a7f37", "#347d39"),
    ("success-contrast", "#ffffff", "#ffffff"),
    ("success-ink", "#1a7f37", "#57ab5a"),
    ("success-wash", "#dafbe1", "#132a1c"),
]

# Chart series colours are independent of status colours and primitive ramps: repeating
# two shades of one hue would imply a relationship between unrelated categories.
# Fixed slot order is part of colour-vision-deficiency separation, not a sorting choice.
# Labels and data tables remain necessary reading channels; palette checks do not certify
# the complete chart's accessibility. See docs/design/design-system.md.
CHART = [
    ("chart-1", "#2a78d6", "#3987e5"),  # blue
    ("chart-2", "#eb6834", "#d95926"),  # orange
    ("chart-3", "#1baf7a", "#199e70"),  # aqua
    ("chart-4", "#eda100", "#c98500"),  # yellow
    ("chart-5", "#e87ba4", "#d55181"),  # magenta
    ("chart-6", "#008300", "#008300"),  # green
    ("chart-7", "#4a3aa7", "#9085e9"),  # violet
    ("chart-8", "#e34948", "#e66767"),  # red
    ("chart-9", "#1098ad", "#3ab7cc"),
    ("chart-10", "#8250df", "#a371f7"),
]

HEAT = [
    ("heat-0", "#ebedf0", "#161b22"),
    ("heat-1", "#9be9a8", "#0e4429"),
    ("heat-2", "#40c463", "#006d32"),
    ("heat-3", "#30a14e", "#26a641"),
    ("heat-4", "#216e39", "#39d353"),
]

# Chart frame tokens are not text; the 4.5:1 text-pair table does not audit them.
CHART_FRAME = [
    ("chart-grid", "slate-200", "slate-700"),
    ("chart-axis", "slate-400", "slate-500"),
]

# Map surfaces are literal colours because point-cloud ImageData needs resolved channels.
# Canvas/free/lanelet relationships affect map interpretation, so colour changes require
# reviewing the actual map rather than treating this table as an isolated palette.
MAP = [
    ("ros-canvas", "#e9eef4", "#071119"),
    ("ros-free", "#c4cfdc", "#8c9498"),
    ("ros-lanelet-bg", "#dbe3ec", "#09131b"),
    ("ros-lanelet-line", "rgba(37, 99, 235, 0.55)", "rgba(133, 214, 255, 0.5)"),
    ("ros-lanelet-center", "rgba(30, 41, 59, 0.32)", "rgba(255, 255, 255, 0.28)"),
    ("ros-link", "rgba(30, 41, 59, 0.5)", "rgba(255, 255, 255, 0.72)"),
    # Point-cloud classes are checked after compositing their actual theme alpha over
    # ros-canvas, including obstacle/floor separation: they encode collision vs traversability.
    ("ros-cloud-obstacle", "#123a52", "#b6edff"),
    ("ros-cloud-floor", "#5a6b7a", "#6c8494"),
    # Violet distinguishes lidar localization from fused brand-blue position, not a status.
    # check-map-contrast.mjs verifies it against the canvas in both themes.
    ("ros-lidar", "#7c3aed", "#a371f7"),
]

# Alpha is not a colour token. Obstacle opacity must vary by theme because a translucent
# foreground over a bright canvas can have a contrast ceiling independent of hue.
# check-map-contrast.mjs reads these exact alphas and tests the composited class colours.
MAP_CLOUD_ALPHA = [
    ("ros-cloud-obstacle-alpha", 220, 164),
    ("ros-cloud-floor-alpha", 82, 82),
]

# Map grid and scale reference the primitive ramp but render on ros-canvas, not a semantic
# text surface. check-map-contrast.mjs uses separate thresholds: scale is content at 3:1;
# the decorative grid has a 1.3:1 visibility floor rather than a claimed WCAG text requirement.
MAP_FRAME = [
    ("map-grid", "slate-300", "slate-600"),
    ("map-scale", "slate-600", "slate-300"),
]

PAIRS = [
    # Enumerate supported text/surface pairs: passing on surface alone does not imply
    # passing on the brighter dark raised surface used by cards, menus and drawers.
    # Sunken areas require at least ink-muted; ink-subtle/sunken is intentionally excluded.
    # See docs/design/design-system.md for that usage constraint.
    ("ink", "surface", "正文"),
    ("ink", "surface-raised", "卡片上的正文"),
    ("ink", "surface-sunken", "凹陷区上的正文"),
    ("ink-muted", "surface", "次要文本"),
    ("ink-muted", "surface-raised", "卡片上的次要文本"),
    ("ink-muted", "surface-sunken", "凹陷区上的次要文本（凹陷区的下限）"),
    ("ink-subtle", "surface", "第三级文本（仅非关键信息）"),
    ("ink-subtle", "surface-raised", "卡片上的第三级文本"),
    ("brand-contrast", "brand", "实心 brand 表面上的文字"),
    ("brand-ink", "brand-wash", "brand 薄底上的文字"),
    ("notice-contrast", "notice", "实心 notice 表面"),
    ("notice-ink", "notice-wash", "notice 薄底"),
    ("warning-contrast", "warning", "实心 warning 表面"),
    ("warning-ink", "warning-wash", "warning 薄底"),
    ("critical-contrast", "critical", "实心 critical 表面"),
    ("critical-ink", "critical-wash", "critical 薄底"),
    ("offline-contrast", "offline", "实心 offline 表面"),
    ("offline-ink", "offline-wash", "offline 薄底"),
    ("success-contrast", "success", "实心 success 表面（正常态）"),
    ("success-ink", "success-wash", "success 薄底"),
]

TYPE_SCALE = [
    ("2xs", 11, 1.45, "表格里的次要注记"),
    ("xs", 12, 1.5, "标签、徽标"),
    ("sm", 13, 1.55, "辅助文本"),
    ("base", 14, 1.6, "正文基准（控制台密度，不是文章）"),
    ("md", 15, 1.6, "强调正文"),
    ("lg", 17, 1.45, "卡片标题"),
    ("xl", 20, 1.35, "统计数值、区块标题"),
    ("2xl", 24, 1.25, "页面标题"),
    ("3xl", 30, 1.2, "总览页的关键数字"),
    ("4xl", 38, 1.1, "少用"),
]

WALL_SCALE = [
    ("wall-sm", 20, "大屏标签"),
    ("wall-base", 26, "大屏正文"),
    ("wall-lg", 34, "大屏卡片标题"),
    ("wall-xl", 48, "大屏统计值"),
    ("wall-2xl", 72, "大屏主指标（两米外可读）"),
]

SPACING_STEPS = (1, 2, 3, 4, 5, 6, 8, 10, 12, 16)


def _is_literal(value):
    """Emit literal CSS colours directly; other values reference primitive tokens."""
    return value.startswith(("#", "rgb", "oklch", "hsl"))


def _color_decl(token, value):
    if _is_literal(value):
        return f"    --color-{token}: {value};"
    return f"    --color-{token}: var(--color-{value});"


def ramp_css():
    out = []
    for name, scale, _ in RAMPS:
        for step in ORDER:
            out.append(f"    --color-{name}-{step}: {scale[step]};")
        out.append("")
    return "\n".join(out).rstrip()


def semantic_css(index):
    """Semantic, chart and map layers: shared ramp references plus theme-specific literals."""
    lines = [_color_decl(r[0], r[index]) for r in SEMANTIC]
    lines.append("")
    lines.append("    /* Literal chart-series colours; axis/grid colours come from the primitive ramp. */")
    lines += [f"    --color-{r[0]}: {r[index]};" for r in CHART]
    lines += [f"    --color-{r[0]}: var(--color-{r[index]});" for r in CHART_FRAME]
    lines.append("")
    lines.append("    /* Sequential history-heatmap colours, low to high. */")
    lines += [_color_decl(r[0], r[index]) for r in HEAT]
    lines.append("")
    lines.append("    /* Literal ROS map colours; grid/scale colours come from the primitive ramp. */")
    lines += [f"    --color-{r[0]}: {r[index]};" for r in MAP]
    lines += [f"    --color-{r[0]}: var(--color-{r[index]});" for r in MAP_FRAME]
    lines.append("")
    lines.append("    /* Point-cloud alpha floors are not colours and intentionally omit the --color- prefix. */")
    lines += [f"    --{r[0]}: {r[index]};" for r in MAP_CLOUD_ALPHA]
    return "\n".join(lines)


def chart_chips():
    """Series swatches use semantic tokens so the preview follows theme changes."""
    return "".join(
        f'<i style="background: var(--color-{name})" title="{name}">'
        f"<em>{index}</em></i>"
        for index, (name, _light, _dark) in enumerate(CHART, start=1)
    )


def map_chips():
    """Map swatches sit on ros-canvas, the surface they actually render against."""
    return "".join(
        f'<i style="background: var(--color-{name})" title="{name}">'
        f"<em>{name.replace('ros-', '').replace('map-', '')}</em></i>"
        for name, _light, _dark in MAP + MAP_FRAME
    )


def ramp_rows():
    rows = []
    for name, _, use in RAMPS:
        chips = "".join(
            f'<i style="background: var(--color-{name}-{s})" title="{name}-{s}"><em>{s}</em></i>'
            for s in ORDER
        )
        rows.append(
            f'<div class="ramp"><div class="ramp-label"><b>{name}</b>'
            f"<span>{use}</span></div>"
            f'<div class="ramp-strip">{chips}</div></div>'
        )
    return "\n        ".join(rows)


def pair_rows():
    rows = []
    for fg, bg, note in PAIRS:
        rows.append(
            f'<tr data-fg="{fg}" data-bg="{bg}">'
            f"<td><code>{fg}</code></td><td><code>{bg}</code></td><td>{note}</td>"
            f'<td><span class="sample" style="background: var(--color-{bg});'
            f' color: var(--color-{fg})">车队 42 台在线 Aa</span></td>'
            f'<td class="ratio" data-role="ratio">—</td>'
            f'<td class="verdict" data-role="verdict">—</td></tr>'
        )
    return "\n          ".join(rows)


def type_rows():
    return "\n          ".join(
        f"<tr><td><code>text-{k}</code></td><td class=\"num\">{px}px</td>"
        f'<td class="num">{lh}</td>'
        f'<td style="font-size: {px}px; line-height: {lh}">在线设备 42 / 48 · Fleet ready</td>'
        f"<td>{use}</td></tr>"
        for k, px, lh, use in TYPE_SCALE
    )


def wall_rows():
    rows = []
    for k, px, use in WALL_SCALE:
        shown = min(px, 44)
        note = use + (f"（此处按 {shown}px 截显，实际 {px}px）" if px > shown else "")
        rows.append(
            f'<tr><td><code>text-{k}</code></td><td class="num">{px}px</td>'
            f'<td style="font-size: {shown}px; line-height: 1.1; font-weight: 600">42 / 48</td>'
            f"<td>{note}</td></tr>"
        )
    return "\n          ".join(rows)


def spacing_rows():
    return "\n          ".join(
        f'<div class="sp"><i style="width: calc(var(--spacing) * {n})"></i>'
        f"<span>{n} · {4 * n}px</span></div>"
        for n in SPACING_STEPS
    )


HERE = Path(__file__).resolve().parent
TEMPLATE = HERE / "design-system-preview.template.html"
OUTPUT = HERE.parent / "frontend-design-system-preview.html"


def main():
    html = TEMPLATE.read_text(encoding="utf-8")
    for placeholder, value in (
        ("__RAMP_CSS__", ramp_css()),
        ("__SEMANTIC_LIGHT__", semantic_css(1)),
        ("__SEMANTIC_DARK__", semantic_css(2)),
        ("__RAMP_ROWS__", ramp_rows()),
        ("__CHART_CHIPS__", chart_chips()),
        ("__MAP_CHIPS__", map_chips()),
        ("__PAIR_ROWS__", pair_rows()),
        ("__TYPE_ROWS__", type_rows()),
        ("__WALL_ROWS__", wall_rows()),
        ("__SPACING_ROWS__", spacing_rows()),
        ("__RAMP_COUNT__", str(len(RAMPS))),
        ("__STEP_COUNT__", str(len(ORDER))),
        ("__PAIR_COUNT__", str(len(PAIRS))),
        ("__SEMANTIC_COUNT__", str(len(SEMANTIC))),
    ):
        html = html.replace(placeholder, value)
    leftover = [token for token in ("__RAMP", "__SEMANTIC", "__PAIR", "__TYPE", "__WALL", "__SPACING", "__STEP", "__CHART", "__MAP") if token in html]
    if leftover:
        raise SystemExit(f"模板里还有未替换的占位符: {leftover}")
    OUTPUT.write_text(html, encoding="utf-8")
    subprocess.run(
        ["npx", "prettier", "--write", str(OUTPUT)],
        cwd=HERE.parent.parent,
        check=False,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    html = OUTPUT.read_text(encoding="utf-8")
    print(f"已写出 {OUTPUT.relative_to(HERE.parent.parent)}（{len(html)} 字节，已 prettier 定型）")
    print(f"  色阶 {len(RAMPS)} × {len(ORDER)} = {len(RAMPS) * len(ORDER)} 个值")
    print(f"  语义 token {len(SEMANTIC)} 个 + 图表 {len(CHART) + len(CHART_FRAME)} 个"
          f" + 地图 {len(MAP) + len(MAP_FRAME)} 个 × 双主题成对定义")
    print(f"  待机检的对比度配对 {len(PAIRS)} 组")
    write_styles()



# Production CSS and preview colours are generated from the same source data.

STYLES = HERE.parent.parent / "frontend" / "src" / "styles"

TYPE_CSS = "\n".join(
    f"  --text-{k}: {px}px;\n  --text-{k}--line-height: {lh};" for k, px, lh, _ in TYPE_SCALE
)
WALL_CSS = "\n".join(f"  --text-{k}: {px}px;" for k, px, _ in WALL_SCALE)

RAMP_FILE = '''/* Generated by docs/tools/gen-design-system-preview.py; edit the generator, not these tokens. */

/*
 * Theme-independent primitives live in @theme so Tailwind can generate utilities.
 * Colour ramps use literal GitHub Primer values, not an interpolation formula.
 * A perceptual lightness step does not guarantee a WCAG luminance ratio: semantic
 * foreground/background pairs need separate validation. See docs/design/design-system.md.
 */
@theme {
__RAMPS__

  --color-white: oklch(1 0 0);

  /* A 14px base suits console density rather than long-form reading. */
__TYPE__

  /* Wall type scale is reserved for the wall breakpoint and distance reading. */
__WALL__

  --spacing: 4px;

  --radius-xs: 6px;
  --radius-sm: 8px;
  --radius-md: 12px;
  --radius-lg: 16px;

  --shadow-raised: 0 1px 2px oklch(0.2 0.02 205 / 0.06), 0 8px 20px oklch(0.2 0.02 205 / 0.07);
  --shadow-overlay: 0 4px 10px oklch(0.2 0.02 205 / 0.1), 0 20px 40px oklch(0.2 0.02 205 / 0.12);
  --shadow-drawer: 0 0 0 1px oklch(0.2 0.02 205 / 0.08), -12px 0 32px oklch(0.2 0.02 205 / 0.14);
  --shadow-modal: 0 8px 20px oklch(0.2 0.02 205 / 0.14), 0 32px 64px oklch(0.2 0.02 205 / 0.18);

  /* State changes, entrance and exit use different motion curves. */
  --ease-standard: cubic-bezier(0.4, 0, 0.2, 1);
  --ease-entrance: cubic-bezier(0.16, 1, 0.3, 1);
  --ease-exit: cubic-bezier(0.4, 0, 1, 1);

  /* Breakpoints span tablet consoles through wall displays. */
  --breakpoint-md: 768px;
  --breakpoint-lg: 1024px;
  --breakpoint-xl: 1280px;
  --breakpoint-2xl: 1536px;
  --breakpoint-3xl: 1920px;
  --breakpoint-wall: 2560px;

  --font-sans: "IBM Plex Sans", "PingFang SC", "Microsoft YaHei", system-ui, sans-serif;
  --font-mono: "IBM Plex Mono", ui-monospace, "SFMono-Regular", Menlo, monospace;
}
'''

SEMANTIC_FILE = '''/* Generated by docs/tools/gen-design-system-preview.py; edit the generator, not these tokens. */

/*
 * Semantic tokens must stay in @theme without inline: utilities need to reference the
 * semantic variable itself so theme overrides remain effective. Light and dark must
 * define identical token sets, generated from paired data. Components should consume
 * these tokens rather than reproduce theme differences with dark: utilities.
 */
@theme {
__LIGHT__
}

/* Follow the system unless light mode was explicitly selected. */
@media (prefers-color-scheme: dark) {
  :root:not([data-theme="light"]) {
__DARK__
  }
}

/* Explicit dark mode overrides the system preference. */
:root[data-theme="dark"] {
__DARK__
}
'''


def write_styles():
    STYLES.mkdir(parents=True, exist_ok=True)
    ramp = RAMP_FILE.replace("__RAMPS__", ramp_css()).replace("__TYPE__", TYPE_CSS).replace("__WALL__", WALL_CSS)
    (STYLES / "ramp.css").write_text(ramp, encoding="utf-8")
    semantic = SEMANTIC_FILE.replace("__LIGHT__", semantic_css(1)).replace("__DARK__", semantic_css(2))
    (STYLES / "semantic.css").write_text(semantic, encoding="utf-8")
    subprocess.run(
        ["npx", "prettier", "--write", str(STYLES / "ramp.css"), str(STYLES / "semantic.css")],
        cwd=HERE.parent.parent, check=False, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    )
    print(f"  也写出了 frontend/src/styles/{{ramp,semantic}}.css（与预览页同源）")

if __name__ == "__main__":
    main()
