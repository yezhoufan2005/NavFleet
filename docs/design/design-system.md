# 设计系统

控制台使用克制的运维台视觉：信息层级稳定、明暗主题语义一致、颜色不代替文字。配色基于 GitHub Primer 的 Light default 与 dark_dimmed，必要的映射调整用于满足本项目的对比度要求；不是完整照搬上游组件。

## 设计源与生成链

**源数据在 [gen-design-system-preview.py](../tools/gen-design-system-preview.py)**：`RAMPS` 定义色阶，`SEMANTIC` 同时定义浅深主题的角色映射。不要直接编辑生成 CSS 来调色。

```bash
# 在仓库根执行，先 npm ci；需要 Python 3
python3 docs/tools/gen-design-system-preview.py
```

脚本使用 [design-system-preview.template.html](../tools/design-system-preview.template.html)，在 `docs/` 生成预览 HTML（输出名为 `frontend-design-system-preview.html`），并生成 `frontend/src/styles/ramp.css` 与 `semantic.css`；之后调用项目 Prettier 格式化产物。预览页是运行脚本后才存在的本地产物，不以仓库内固定链接承诺已生成。它不在普通前端构建中自动运行，改设计源时应显式重生成并一起审阅差异。

| 文件                               | 职责与维护方式                            |
| ---------------------------------- | ----------------------------------------- |
| `frontend/src/styles/ramp.css`     | 原始参考色阶；生成产物，组件不直接使用    |
| `frontend/src/styles/semantic.css` | 语义令牌；生成产物，主题差异在这里吸收    |
| `frontend/src/styles/base.css`     | reset、排版、全局焦点与滚动基线；手工维护 |
| `frontend/src/styles/index.css`    | CSS 与 Tailwind 入口；手工维护            |

主题由 `useTheme` 写根元素 `data-theme`。浅深两套语义键必须成对存在。新增角色时改生成器两主题映射，不在组件里散落字面颜色、`dark:` 或媒体查询。

## 语义角色

- 表面：`surface`、`surface-raised`、`surface-sunken`、`surface-hover`。
- 文字：`ink`、`ink-muted`、`ink-subtle`；即使弱化信息，也要在实际表面上可读。
- 描边与焦点：`border`、`border-strong`、`border-muted`、`border-focus`。
- 品牌与交互：`brand` 及 `-hover`、`-contrast`、`-ink`、`-wash`。
- 消息级别：`critical` = 告警、`warning` = 预警、`notice` = 提示；各有实心、文字与浅底映射。用词见[开发规范](../development/conventions.md#2-界面用词)。
- 地图、定位与顺序色阶使用对应语义令牌；热力用 `heat-0..4`，不另造一套级别颜色。

组件使用 `bg-surface-raised text-ink border-border` 这类工具类。前端级别 class 的单一来源是 `frontend/src/lib/severity.ts`。

## 可视化方法与检查

公开读者不需要个人技能目录或隐藏资源，按下面方法即可维护现有图表：

1. 先确定问题与单位：随时间变化用时序，比较类别用柱图，部分与整体用分布；缺读数不补成零，未知在线状态不写成正常。
2. 复用 `frontend/src/components/charts/` 的纯 option builder 和 `useChartTheme`，主题变化重建 option；只在真实响应变化时替换静态查询序列，不随实时 store 每秒重绘报表。
3. 颜色之外至少提供图例、直接标注、读数或适用的数据表。消息级别保持领域语义，类别区分与顺序强度不混用。顺序色阶应单调，不把蓝到红默认当作所有数值的高低。
4. 检查浅深主题的真实前景/背景组合，包括透明层合成。正文至少 4.5:1，大字与必要图形至少 3:1。颜色区分还应使用形状、线型和标签，不能把对比度通过等同于色觉差异下的可理解性。
5. 验证正常与超长名称、全部 TopN、零数据/缺数据、滚动边界和主题切换；只看 option 常量不能证明真实字体布局正确。

可在仓库根运行的已有检查：

```bash
npm run test -w navfleet-frontend -- test/tokens.test.ts test/charts.test.ts
npm run check:map-contrast
```

令牌测试核对主题键与对比度组合；生成预览提供对应审计；地图检查核对画布中实际 alpha 合成后的栅格、比例尺与定位标记。DOM 和交互再由 E2E/axe 检查，不能用一个脚本代替全部验证。人工复核入口见[无障碍](../../ACCESSIBILITY.md)与[incomplete 流程](accessibility-incomplete-review.md)。

## 控制台组件组合

- `PageHeader` 承载标题与页级操作；消息批量动作在页头右侧，跨页已选数量与清理入口在 `UiFilterBar` 右侧，分页接结果下方。
- `UiScrollTable` 的可见表头在正文滚动区外，覆盖滚动条上方；内容表保留原生列头关系，但只显示一套表头帮助控件，不能重复键盘停靠和读屏内容。
- `UiFormField` 关联标签、说明和错误，Reka 菜单保留键盘行为。放弃编辑提示接收焦点，继续编辑还给原控件。
- 柱图、设备曲线等适用场景保留数据表。**饼图不提供数据表**；消息级别和处置时长分布只切饼图/柱图，保留图例与读数。不要以通用图表模板消除这一例外。
- 实时曲线显示最近有效值与时间，等待时不展示 Y 轴；本帧缺指标或断流用空档，旧快照读数不能冒充新采样。
- 分类轴固定标签盒与绘图区间隙，正常名称完整显示，真正超长名称单行省略、悬停全文；排行柱厚与行距不随 TopN 改变，画布包含上下留白，只内部纵向滚动。
- 间距、卡片内边距和超长文字遵循[开发规范](../development/conventions.md)。场景地图 ROS 画布不画整幅焦点框，但地图按钮和其他可聚焦区域仍保持焦点提示，不能全局取消 outline。

设计变更先确认方案；组织理由与已确认例外见[界面决定](ux-decisions.md)。
