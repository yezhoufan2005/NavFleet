# NavFleet 配置参考

本文是运行期 JSON、地图资源与部署变量的唯一字段参考。安装/升级见 [部署说明](deployment.md)，备份见 [备份与恢复](backup-and-restore.md)。MQTT、REST 与 WebSocket 的接入语义见 [集成参考](../../docs/reference/integration.md)；接口字段全集以登录后的 `/openapi.json` 和 `/docs` 为准，源码在 [openapi.ts](../../backend/src/openapi.ts)。

## 1. 配置根目录与生效

后端只使用一个配置根目录。`CONFIG_ROOT_PATH` 的代码默认是搜索工作目录及后端相邻的 `config-runtime/`；Compose 默认 `/runtime-config`，挂载来源为 `CONFIG_RUNTIME_HOST_PATH`（默认 `../config-runtime`，相对 `deploy/`）。显式路径按进程工作目录解析，生产建议使用绝对宿主路径。

| 文件              | 顶层结构 | 缺失时               | API 写能力             |
| ----------------- | -------- | -------------------- | ---------------------- |
| `fleet.json`      | 对象     | 加载错误             | 无整档写接口，宿主编辑 |
| `vehicles.json`   | 数组     | 加载错误             | `vehicles:write`       |
| `formations.json` | 数组     | 加载错误             | `formations:write`     |
| `scenes.json`     | 数组     | 加载错误             | `scenes:write`         |
| `rules.json`      | 对象     | 内置规则             | `rules:write`          |
| `codebook.json`   | 数组     | 内置报码表           | `codebook:write`       |
| `notify.json`     | 对象     | 无渠道，不外发       | `notify:write`         |
| `reports.json`    | 对象     | 无计划，不发定时报表 | `reports:write`        |

这是 [runtimePaths](../../backend/src/config.ts) 与 [CONFIG_FILES](../../backend/src/configRegistry.ts) 注册的全部八份 JSON；仓库 [config-runtime](../../config-runtime) 实际提供了全部文件，内容是示范配置，不是缺失文件时的默认值。不要用示范设备/编队/场景数量作为安装约束。

后端监听这八份 JSON，以及 `scene-maps/`（含子目录）的 `.osm`、`.svg`、`.png`、`.jpg`、`.jpeg`、`.pcd`、`.json`。JSON 热加载、OSM 重新解析；浏览器端地图缓存需要刷新页面。文件不合法时，加载器尝试逐文件退回 `.last-good/` 或可选文件的内置默认；无法隔离时保留整份内存配置。首次启动缺少必需文件且没有可用副本会失败。`/health/ready` 的 `checks.config` 与已登录的 `/api/v1/config/status` 显示是否存在回退；不能把 HTTP 200 等同于全部新配置生效。

### 1.1 校验边界

下文列出规范写入形状及 API 校验规则，依据 shared 的 [fleetConfig.ts](../../packages/shared/src/fleetConfig.ts)、[sceneConfig.ts](../../packages/shared/src/sceneConfig.ts)、[reportCodes.ts](../../packages/shared/src/reportCodes.ts) 和后端 [configRegistry.ts](../../backend/src/configRegistry.ts)。**宿主文件加载并不完全等同于 API 校验**：设备/编队加载有字符串归一化，场景加载主要检查有限几何值，`fleet.json` 只检查对象后与默认合并。不要依赖这种宽松加载写入错误类型；API 拒绝的内容不应手改绕过。本文不承诺所有路径使用同一套严格校验。

设备、编队、场景之间的引用在 API 保存时检查；删除仍被编队、默认场景、规则或外发作用范围引用的对象会返回 409。宿主编辑时，未知场景引用只告警并按未设置处理，未知编队成员仍会导致加载失败。

### 1.2 并发保存

配置读取接口带 `ETag`，保存时原样带回 `If-Match`。保存是串行的「校验 → 原子写 → 重载 → 读回」，不是向设备下发控制。

- 版本相同直接保存；版本已变且基线还在内存中时，先做三方合并。
- 设备按 `deviceId`、编队按 `formationId`、场景按 `sceneId`、报码按 `code` 合并；**一条完整记录是一个单元**，不是逐字段合并。
- 规则按顶层规则名；外发渠道按 `id`、收件人组按组名；报表计划按 `id`。
- 双方改不同单元可合并，双方作出相同修改也可合并；同一单元改成不同内容、删除对修改、或基线已因重启/历史淘汰丢失时才返回 `409 config_conflict`。
- 不带 `If-Match` 或用 `*` 的调用不执行版本保护。自动化工具也应使用版本头。
- 合并后仍须校验并能与其他配置一起生效；引用冲突或无法应用分别返回对应 409，文件回滚。底图上传也以实际生效为成功条件。

合并依据见 [configMerge.ts](../../backend/src/configMerge.ts)。接口路径、请求/响应和错误字段请查 OpenAPI，不在本文复制第二套契约。

## 2. `fleet.json`

顶层对象，字段均可省略。建议明确填写展示名称，其余按需覆盖。

| 字段                   | 规范类型  | 缺省                             | 含义                                                             |
| ---------------------- | --------- | -------------------------------- | ---------------------------------------------------------------- |
| `fleetName`            | `string`  | `智能车队`                       | 控制台车队名；加载器默认，不等同于所有链路都使用 `FLEET_NAME`    |
| `topicPattern`         | `string`  | `/fleet/{deviceId}/vehicle_info` | 展示模板；实际 MQTT 订阅和取设备 ID 由 `MQTT_TOPIC_PATTERN` 决定 |
| `defaultSceneId`       | `string`  | 空                               | 设备/编队未提供场景时的车队默认                                  |
| `defaultGpsEnabled`    | `boolean` | `true`                           | 默认 GPS 展示开关                                                |
| `defaultRosMapEnabled` | `boolean` | `true`                           | 默认场景地图展示开关                                             |

## 3. `vehicles.json`

顶层数组，可以为空。条目是配置覆盖与身份/规格元数据，**不会创建实时设备**；设备须先上报、被调试注入，或从数据库恢复后才出现在实时视图。静态名称优先于遥测名称。

| 字段                                             | 类型/校验                                                                                        | 必填/缺省                      |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------ | ------------------------------ |
| `deviceId`                                       | 非空字符串，trim 后唯一，最多 200 字符；不得含空白、`/`、`+`、`#` 或控制字符，须与 MQTT 主题一致 | 必填                           |
| `deviceName`                                     | 字符串，最多 200 字符                                                                            | 可选，空/缺省取 `deviceId`     |
| `defaultSceneId`                                 | 字符串                                                                                           | 可选，API 保存时须引用已有场景 |
| `gpsEnabled` / `rosMapEnabled`                   | 布尔值                                                                                           | 可选，沿用车队默认             |
| `tags`                                           | 非空字符串数组，trim 后去重                                                                      | 可选                           |
| `vendor` / `model` / `serialNumber` / `category` | 字符串，各最多 200 字符                                                                          | 可选，仅展示                   |
| `maxLoadKg`                                      | 有限数值 ≥ 0，单位 kg                                                                            | 可选，仅展示                   |
| `commissionedAt`                                 | 实际存在的日历日 `YYYY-MM-DD`                                                                    | 可选                           |
| `notes`                                          | 字符串，最多 200 字符                                                                            | 可选                           |

修改开关时保留完整条目和其他设备；整档 PUT 不是局部补丁。身份字段的空字符串或 `null` 按缺省处理，`tags` 若存在必须是数组。

## 4. `formations.json`

顶层数组，可以为空；编队只聚合/筛选设备，不创建设备、不分派任务。同一设备可以属于多个编队。

| 字段            | 类型/校验                                                             | 必填/缺省          |
| --------------- | --------------------------------------------------------------------- | ------------------ |
| `formationId`   | trim 后非空、唯一的字符串，最多 100 字符                              | 必填               |
| `formationName` | 字符串，最多 200 字符                                                 | 可选，空/缺省取 ID |
| `deviceIds`     | 非空字符串数组，trim 后去重，至少一个成员；每个 ID 必须存在于设备配置 | 必填               |
| `sceneId`       | 字符串，API 检查场景引用                                              | 可选               |
| `description`   | 字符串，最多 200 字符                                                 | 可选               |
| `color`         | `#RGB` 或 `#RRGGBB`                                                   | 可选               |

## 5. `scenes.json` 与地图资源

顶层数组，可以为空；场景 ID 唯一。场景定义与设备位姿必须使用同一笛卡尔坐标系：`x`/`y` 以米计，`yaw` 以弧度计、逆时针为正。原点是栅格**左下角**，绕该点旋转，图片像素向下的 Y 轴由显示层转换。

### 5.1 场景字段

| 字段                  | 类型/校验                                              | 必填/缺省                                 |
| --------------------- | ------------------------------------------------------ | ----------------------------------------- |
| `sceneId`             | trim 后非空；字母、数字、`.`、`_`、`-`，不能全是点     | 必填                                      |
| `sceneName`           | 字符串，最多 200 字符                                  | 可选，缺省取 ID                           |
| `mapFrame`            | 字符串                                                 | 可选，缺省 `map`                          |
| `resolution`          | 有限数值 > 0，米/像素                                  | 必填                                      |
| `width` / `height`    | 正整数，像素                                           | 必填                                      |
| `origin`              | 对象，存在时 `x`、`y`、`yaw` 都须为有限数值            | 可选，缺省 `{ "x": 0, "y": 0, "yaw": 0 }` |
| `imageUrl`            | `/scene-maps/` 下的 SVG/PNG/JPEG 地址                  | 可选，普通栅格底图                        |
| `osmUrl`              | `/scene-maps/` 下的 OSM 地址                           | 可选，后端解析 Lanelet2                   |
| `osmProjectionOrigin` | `{lat, lng}`，有限经纬度，纬度 -90..90、经度 -180..180 | 可选，缺省取 OSM 首个有效节点作为投影原点 |
| `pointCloudUrl`       | `/scene-maps/` 下的 PCD 地址                           | 可选                                      |
| `pointCloudMetaUrl`   | `/scene-maps/` 下的点云元数据 JSON 地址                | 可选                                      |
| `metadataUrl`         | `/scene-maps/` 下的普通地图元数据地址                  | 可选，用于关联/下载，不自动替代场景几何   |
| `bounds`              | `{minX,maxX,minY,maxY}` 有限数值，max 严格大于 min     | 可选，世界坐标外接框                      |
| `defaultView`         | `{zoom,centerX,centerY}` 均为有限数值，中心为世界坐标  | 可选                                      |
| `minZoom` / `maxZoom` | 有限数值；`minZoom` > 0，两者存在时 min ≤ max          | 可选，显示层另有回退                      |
| `description`         | 字符串                                                 | 可选                                      |

`overlayUrl`、`overlayType` 和 `boundsDerived` 是服务端派生字段，不是 API 可写配置；API 解析器丢弃 overlay 输入，并在 `boundsDerived=true` 时丢弃回传的派生边界。不要把 GET 返回的派生字段当永久配置存档。

没有 `bounds` 时，栅格按 `origin`、旋转及 `width × resolution` / `height × resolution` 求外接框；OSM 按可绘制路网求边界。手写 `bounds` 会覆盖推导，旋转地图一般不要手填。

### 5.2 Lanelet2

OSM 文件由后端解析，不需要离线生成 overlay JSON。配置 `osmUrl` 后返回 `/api/scenes/{sceneId}/overlay`；实际接入可用 `/api/v1/scenes/{sceneId}/overlay`。`osmProjectionOrigin` 约束经纬度投影后的局部米制坐标，不能拿栅格 `origin` 代替它。图片与 OSM 可以一起配置，分别作为底图与路网。

### 5.3 点云与元数据

只支持 PCD `DATA binary`；`ascii`、`binary_compressed` 上传即拒绝。PCD 须有可读取的标量坐标字段，显示按点的高度带归类。

| 元数据字段                                    | 含义/回退                                          |
| --------------------------------------------- | -------------------------------------------------- |
| `grid_size`                                   | 栅格米/格；缺省取场景 `resolution`，最终回退 0.2   |
| `origin.x` / `origin.y` / `origin.yaw`        | 栅格左下角与旋转；逐项缺省取场景原点，最终回退 0   |
| `shape.width` / `shape.height`                | 栅格尺寸；缺省取场景宽高，显示层四舍五入并至少为 1 |
| `floor_band.min_z` / `floor_band.max_z`       | 地面高度闭区间                                     |
| `obstacle_band.min_z` / `obstacle_band.max_z` | 障碍高度闭区间；与地面重叠时障碍优先               |

点云元数据上传只校验合法 JSON，不是完整数值 schema。应提供有限数值和合理区间；未提供高度带时显示层把点当作地面，有带时区间外点不绘制。元数据的栅格几何优先于场景定义，不一致会造成设备与底图错位。栅格化使用 `x` / `y` / `z`，可用 `intensity` 影响同格强度；不认识的元数据字段不自动映射成配置。普通 `metadataUrl` 仅关联资源，几何仍以场景定义为准。

### 5.4 资源路径、上传与导入

所有资源 URL 必须位于 `/scene-maps/`，映射到实际运行配置根目录的 `scene-maps/`；该静态目录需要 Cookie 或 Bearer 认证，不公开。上传类型 `image` / `pointcloud` / `osm` / `pointcloudmeta` 分别写对应 URL 字段，按内容检查文件并验证实际应用；大小上限查 OpenAPI。文件存在不代表坐标配准正确，应用后仍须核对设备位置。

CloudPoint 栅格导入工具是 [import-cloudpoint-map.py](../tools/import-cloudpoint-map.py)。在仓库根执行，先预览，再明确写入实际配置目录；替换同 ID 或追加，其余顺序保留。

```bash
python3 deploy/tools/import-cloudpoint-map.py --scene-id plant-b --scene-name 'B 厂区' --source-dir /srv/maps/plant-b
python3 deploy/tools/import-cloudpoint-map.py --scene-id plant-b --scene-name 'B 厂区' --source-dir /srv/maps/plant-b --write-scenes /srv/navfleet/config-runtime/scenes.json
```

`--variant full` 取完整图幅；`--min-zoom`、`--max-zoom`、`--default-zoom` 覆盖生成的缩放设置。工具不写 `bounds`，让后端推导旋转边界；Lanelet2 直接用 `osmUrl`，不要用此工具导入。

## 6. `rules.json`

顶层对象，可用 `{}` 表示内置规则。每条规则可独立覆盖。

| 字段                         | 类型/范围                                                | 缺省/含义                                               |
| ---------------------------- | -------------------------------------------------------- | ------------------------------------------------------- |
| `lowBattery.enabled`         | 布尔值                                                   | `true`                                                  |
| `lowBattery.thresholdPct`    | 有限数值，0 < 值 ≤ 100                                   | 20；仅有限、正电量读数低于阈值时产生预警                |
| `lowBattery.debounceSeconds` | 有限数值，0..86400                                       | 0；不再触发后保留消息的抗抖窗口                         |
| `offline.enabled`            | 布尔值                                                   | `true`                                                  |
| `offline.afterSeconds`       | 有限数值，0 < 值 ≤ 86400                                 | 未设置则用 `OFFLINE_AFTER_SECONDS`                      |
| `offline.debounceSeconds`    | 有限数值 ≥ 0                                             | 解析器接受，但离线判定不使用此字段；使用 `afterSeconds` |
| 各规则 `scope`               | 对象，`deviceIds` / `formationIds` / `tags` 为字符串数组 | 空/缺省为全车队；任一维度任一值匹配即适用（并集）       |

Broker 断开期间暂停基于静默时长的设备离线判断，不能把平台摄入中断当作车队逐渐离线。禁用规则或设备离开规则作用范围会清除对应规则消息，不向设备发送指令。

## 7. `codebook.json`

顶层数组，缺省/空数组均使用完整内置表。每条必须包含以下字段；同号覆盖内置条目，新号追加，最终按号排序。

| 字段                             | 校验                                                                                         |
| -------------------------------- | -------------------------------------------------------------------------------------------- |
| `code`                           | 唯一正整数；不强制内置四位编码规则                                                           |
| `channel`                        | `info` / `warning` / `error`                                                                 |
| `subsystem`                      | `navigation` / `motion` / `power` / `perception` / `task` / `network` / `safety` / `payload` |
| `impact`                         | `none` / `watch` / `urgent` / `blocked` / `intervention`                                     |
| `label` / `description` / `hint` | 非空字符串；分别是名称、原因、处理建议                                                       |

内置表是示范参考，不是设备固件的权威字典。未知报码仍显示为未知，不猜测含义。

## 8. `notify.json`

顶层 `{channels: [...], groups?: {...}}`；`channels` 缺省为空。`groups` 是「组名 → 收件人数组」，不是 RBAC 用户组。渠道的端点只存环境变量**键名**，绝不存含凭据 URL。

| 渠道字段           | 类型/校验                                  | 缺省/含义                                                                         |
| ------------------ | ------------------------------------------ | --------------------------------------------------------------------------------- |
| `id`               | trim 后唯一非空字符串                      | 必填                                                                              |
| `type`             | `webhook` / `wecom` / `dingtalk` / `email` | 必填                                                                              |
| `urlEnv`           | 非空环境变量名，`[A-Za-z_][A-Za-z0-9_]*`   | 必填；email 为 SMTP 连接串，其他为 HTTP 端点                                      |
| `enabled`          | 布尔值                                     | `true`                                                                            |
| `severities`       | `critical` / `warning` / `notice` 数组     | 缺省全部；启用渠道不得为空                                                        |
| `scope`            | 同规则作用范围                             | 可选，缺省全车队                                                                  |
| `from`             | 邮箱字符串                                 | 可选，email 发件人                                                                |
| `recipients`       | 收件人对象数组                             | 可选；每项至少含有效 `email` 或非空 `user` 用户名                                 |
| `groups`           | 字符串数组                                 | 可选；引用本文件已有收件人组                                                      |
| `digestSeconds`    | 有限数值 ≥ 0                               | 缺省/0 关闭汇总                                                                   |
| `digestSeverities` | 级别数组                                   | 缺省 warning + notice；critical 永远立即发送                                      |
| `renotifySeconds`  | 有限数值 ≥ 0                               | 缺省/0 不限制同事件同渠道的重发窗口                                               |
| `silenceWindows`   | `{from,to,days?}` 数组                     | 时间为 24 小时制 `HH:MM`；days 整数 0..6（周日起），空/缺省每天；to ≤ from 跨午夜 |
| `escalation`       | `{afterSeconds,channelId}`                 | 秒数有限且 > 0，目标须存在且不能是本渠道；critical 仍活跃且未认领/忽略才升级      |

启用的 email 渠道至少有一个内联收件人或组引用。`user` 引用在发送时解析账号邮箱，缺邮箱会跳过；最终收件人按地址去重。静默按 `REPORT_TIMEZONE`，静默/停用/端点变量为空不发也不伪造失败记录。只读渠道视图需要 `notify:read`，不包含端点；完整可编辑配置需要 `notify:write`。真实发送重试由 `NOTIFY_TIMEOUT_MS` / `NOTIFY_MAX_ATTEMPTS` 控制。

## 9. `reports.json`

顶层 `{schedules: [...]}`，缺省为空。每项是一个每日或每周邮件计划，报表读取可信小时汇总及必要的原始时间切片，不是每次全扫所有原始帧。在线率按时长加权，查询粒度含 hour/day/month；统计解释见 [存储与报表](../../docs/architecture/storage.md)。

| 计划字段     | 类型/校验                                 | 必填/缺省                  |
| ------------ | ----------------------------------------- | -------------------------- |
| `id`         | trim 后唯一非空字符串                     | 必填                       |
| `enabled`    | 布尔值                                    | 缺省 `true`                |
| `range`      | `24h` / `7d` / `30d`                      | 必填，发送时向前回看       |
| `time`       | 24 小时制 `HH:MM`                         | 必填，按 `REPORT_TIMEZONE` |
| `weekday`    | 整数 0..6（周日起）                       | 可选，缺省每天             |
| `smtpEnv`    | 合法非空环境变量名                        | 必填，不是 SMTP URL 本身   |
| `from`       | 有效邮箱                                  | 必填                       |
| `recipients` | 同外发收件人对象数组                      | 可选                       |
| `groups`     | 字符串数组，引用 `notify.json` 的收件人组 | 可选                       |

启用计划至少有收件人或组；组引用须存在，删除仍被计划引用的组也会被拒绝。SMTP 未配置或最终没有收件人时不发送。计划配置读写需要 `reports:write`；查看聚合报表不等于拥有计划编辑能力。

## 10. 环境变量

代码默认取自 [config.ts](../../backend/src/config.ts)，Compose 默认取自 [基础文件](../docker-compose.yml) 及对应叠加文件。下表的「同左」只指默认相同；空变量、布尔/数值/时长的转换仍由代码校验。保留期必须是 ≥ 1 的整数；令牌时长为正整数加 `s`/`m`/`h`/`d`；业务时区必须是运行时支持的 IANA 名称。普通数值 helper 仅检查有限值并在部分字段设下限，不承诺所有数值都是整数。

### 10.1 后端与摄入

| 变量                                 | 代码默认                            | Compose 默认                                               | 用途                                                     |
| ------------------------------------ | ----------------------------------- | ---------------------------------------------------------- | -------------------------------------------------------- |
| `PORT`                               | 3000                                | 同左                                                       | 监听端口；随意修改还须同步代理/探针，默认编排固定接 3000 |
| `NODE_ENV`                           | development                         | production                                                 | 生产安全审计开关                                         |
| `FLEET_NAME`                         | 智能车队                            | 同左                                                       | 内置名称，运行配置可另有名称                             |
| `MQTT_URL`                           | `mqtt://127.0.0.1:1883`             | `mqtt://mosquitto:1883`                                    | Broker 地址                                              |
| `MQTT_USERNAME` / `MQTT_PASSWORD`    | 空                                  | 取 `MQTT_SUBSCRIBER_USERNAME` / `MQTT_SUBSCRIBER_PASSWORD` | 后端订阅凭据                                             |
| `MQTT_CLIENT_ID`                     | 随机 ID                             | 空时仍由代码生成                                           | 固定值不得与其他客户端冲突                               |
| `MQTT_TOPIC_PATTERN`                 | `/fleet/{deviceId}/vehicle_info`    | 同左                                                       | 恰有一个非末段 `{deviceId}`；对应 status 主题自动生成    |
| `MQTT_CA_FILE`                       | 空                                  | 同左，MQTT TLS 叠加挂 CA                                   | 显式 PEM CA bundle；设置后替代默认信任 CA 列表，不是追加 |
| `MQTT_TLS_REJECT_UNAUTHORIZED`       | true                                | 同左                                                       | TLS 校验，正式部署保持开启                               |
| `MONGO_URI`                          | 本机 Mongo、`fleet_monitor`、无凭据 | 内置 mongo 的演示连接串                                    | 正式部署自行设置并匹配数据库凭据，不沿用演示值           |
| `MONGO_DB_NAME`                      | fleet_monitor                       | 同左                                                       | 数据库名                                                 |
| `SEED_FILE`                          | 空                                  | 同左                                                       | 可选种子文件                                             |
| `OFFLINE_AFTER_SECONDS`              | 60                                  | 同左                                                       | 默认静默离线阈值，规则可覆盖                             |
| `TELEMETRY_RETENTION_SECONDS`        | 2592000                             | 同左                                                       | 原始遥测 30 天                                           |
| `ALERTS_RETENTION_SECONDS`           | 15552000                            | 同左                                                       | 消息与外发记录 180 天                                    |
| `TELEMETRY_ROLLUP_RETENTION_SECONDS` | 15552000                            | 同左                                                       | 小时汇总与运行标记 180 天                                |
| `AUDIT_RETENTION_SECONDS`            | 31536000                            | 同左                                                       | 审计 365 天                                              |
| `MAX_HISTORY_POINTS`                 | 500                                 | 同左                                                       | 历史默认点数及请求 limit 校验上界；不是消息列表上限      |
| `REPORT_MAX_RANGE_DAYS`              | 366                                 | 同左                                                       | 历史/报表查询跨度上限                                    |
| `REPORT_QUERY_TIMEOUT_MS`            | 150000                              | 同左                                                       | 聚合与均匀历史采样的数据库超时                           |
| `MONGO_BUFFER_LIMIT`                 | 2000                                | 同左                                                       | 写失败缓冲上限，满时丢最旧项，不保证无损                 |
| `MONGO_WRITE_TIMEOUT_MS`             | 2000                                | 同左                                                       | 实时单次数据库写超时                                     |
| `INGEST_QUEUE_LIMIT`                 | 1000                                | 同左                                                       | 串行摄入队列，满时丢最旧可丢遥测，不保证完整帧           |
| `MAX_DEVICES`                        | 1000                                | 同左                                                       | 未声明设备的内存上限；声明设备不受此限制                 |
| `DEVICE_RETENTION_SECONDS`           | 86400                               | 同左                                                       | 未声明设备静默淘汰，0 禁用                               |
| `DEVICE_CLOCK_TOLERANCE_SECONDS`     | 60                                  | 同左                                                       | 超差设备时钟改用到达时间，过旧帧丢弃                     |
| `CONFIG_ROOT_PATH`                   | 搜索运行配置目录                    | /runtime-config                                            | 容器挂载目录，见第 1 节                                  |
| `CONFIG_WATCH_USE_POLLING`           | false                               | 同左                                                       | 文件监听轮询                                             |
| `CONFIG_WATCH_DEBOUNCE_MS`           | 1000                                | 同左                                                       | 热加载防抖，代码下限 100 ms                              |

消息列表默认 500 条，硬上限 10000，与 `MAX_HISTORY_POINTS` 分开；`truncated` 按返回数 ≥ limit 标记「可能还有更多」，不是证明额外记录存在。遥测是局部更新模型，削峰或缓冲溢出可能丢掉某个字段更新，不能承诺后续帧必定修复全部状态。

### 10.2 鉴权与可观测性

| 变量                                                | 代码默认                            | Compose 默认                  | 用途                                                                               |
| --------------------------------------------------- | ----------------------------------- | ----------------------------- | ---------------------------------------------------------------------------------- |
| `AUTH_ENABLED`                                      | true                                | 同左                          | 关闭后是具有全部能力的合成 admin，不是只读 kiosk                                   |
| `JWT_SECRET`                                        | 空                                  | 同左                          | 生产开启认证时必填；开发临时密钥重启失效                                           |
| `JWT_ACCESS_TTL` / `JWT_REFRESH_TTL`                | 15m / 7d                            | 同左                          | 普通会话时长                                                                       |
| `KIOSK_REFRESH_TTL`                                 | 180d                                | 同左                          | kiosk refresh 时长；组不能增加 kiosk 能力                                          |
| `BCRYPT_ROUNDS`                                     | 10                                  | 同左                          | 口令哈希成本                                                                       |
| `ADMIN_USERNAME`                                    | admin                               | 同左                          | 受保护的初始账号用户名                                                             |
| `ADMIN_PASSWORD`                                    | 空                                  | 同左                          | 生产初次创建账号必填；缺失记录错误并跳过种子，不保证有可登录账号                   |
| `COOKIE_SECURE`                                     | false                               | false；HTTP TLS 叠加固定 true | Secure Cookie                                                                      |
| `CORS_ORIGINS`                                      | 本机 5173 的 localhost 与 127.0.0.1 | 空                            | 同源无需跨域；生产 `*` 拒绝启动                                                    |
| `DEBUG_INGEST_ENABLED`                              | false                               | 同左                          | 开启仍需 `debug:ingest`；生产开启拒绝启动                                          |
| `TRUST_PROXY`                                       | 0                                   | 1                             | 受信反代跳数，避免限流全部归入 nginx                                               |
| `RATE_LIMIT_WINDOW_MS` / `RATE_LIMIT_MAX`           | 60000 / 600                         | 同左                          | `/api` 每 IP 限流                                                                  |
| `AUTH_RATE_LIMIT_WINDOW_MS` / `AUTH_RATE_LIMIT_MAX` | 900000 / 50                         | 同左                          | 登录等凭据请求限流                                                                 |
| `AUTH_REFRESH_RATE_LIMIT_MAX`                       | 300                                 | 同左                          | 同窗口独立 refresh 配额                                                            |
| `AUTH_LOCK_THRESHOLD` / `AUTH_LOCK_WINDOW_MS`       | 5 / 900000                          | 同左                          | 账号连续失败锁定                                                                   |
| `LOG_LEVEL`                                         | info                                | 同左                          | 日志级别                                                                           |
| `METRICS_ENABLED`                                   | true                                | 同左                          | 未鉴权 `/metrics`，仅容器网络抓取，边缘不代理                                      |
| `NOTIFY_TIMEOUT_MS` / `NOTIFY_MAX_ATTEMPTS`         | 5000 / 3                            | 同左                          | 外发每次超时/最多尝试数（含首发）                                                  |
| `REPORT_TIMEZONE`                                   | Asia/Shanghai                       | 同左                          | 报表分桶、计划与静默时间；模拟器部分任务日期 helper 固定 UTC+8，不承诺全部时区统一 |

`NOTIFY_WECOM_URL`、`NOTIFY_SMTP_URL`、`NOTIFY_DINGTALK_URL`、`NOTIFY_TICKET_WEBHOOK_URL`、`NOTIFY_VENDOR_WEBHOOK_URL`、`NOTIFY_SMS_WEBHOOK_URL`、`NOTIFY_DEV_WEBHOOK_URL`、`REPORTS_SMTP_URL` 在基础 Compose 中均为空透传。自定义 `urlEnv` / `smtpEnv` 键名还须显式传入容器，仅编辑宿主 `.env` 不会自动注入未声明的变量。

### 10.3 Compose 与构建入口

这些变量不是后端配置 schema，不应误称为代码默认。

| 变量                                                   | Compose 默认                          | 用途                                                |
| ------------------------------------------------------ | ------------------------------------- | --------------------------------------------------- |
| `HTTP_HOST_PORT` / `HTTPS_HOST_PORT`                   | 8080 / 443（TLS 叠加）                | Web 宿主端口                                        |
| `MQTT_HOST_PORT`                                       | 1883                                  | 只绑定 127.0.0.1                                    |
| `CONFIG_RUNTIME_HOST_PATH`                             | ../config-runtime                     | 运行配置宿主路径                                    |
| `NPM_CONFIG_REGISTRY`                                  | https://registry.npmjs.org/           | 构建时 npm 下载源，不能修复基础镜像拉取             |
| `MQTT_SUBSCRIBER_USERNAME` / `MQTT_PUBLISHER_USERNAME` | navfleet-backend / navfleet-publisher | 两个用户名有默认值                                  |
| `MQTT_SUBSCRIBER_PASSWORD` / `MQTT_PUBLISHER_PASSWORD` | 无，必填                              | 任一为空则 Compose 拒绝启动                         |
| `MQTT_ACL_TOPIC_PATTERN`                               | /fleet/#                              | 订阅方只读、发布方只写                              |
| `MONGO_INITDB_ROOT_USERNAME`                           | root                                  | 仅首次数据卷初始化                                  |
| `MONGO_INITDB_ROOT_PASSWORD`                           | 演示默认                              | 正式必须替换；已有卷改变量不会改数据库用户          |
| `VITE_AMAP_KEY` / `VITE_AMAP_SECURITY_JS_CODE`         | 空                                    | 前端构建变量；写入浏览器资源，改变必须重建 frontend |
| `ROLLBACK_FRONTEND_IMAGE`                              | 无，回滚叠加必填                      | 已验证兼容的发布镜像                                |

### 10.4 可选叠加文件

| 变量                                                | 叠加默认                    | 用途                                     |
| --------------------------------------------------- | --------------------------- | ---------------------------------------- |
| `BACKUP_HOST_PATH`                                  | ./backups                   | 备份目录，相对 deploy；手动备份/演练同源 |
| `BACKUP_INTERVAL_SECONDS` / `BACKUP_RETENTION_DAYS` | 86400 / 14                  | 备份周期/归档保留                        |
| `PROMETHEUS_HOST_PORT` / `ALERTMANAGER_HOST_PORT`   | 9090 / 9093                 | 只绑 loopback                            |
| `PROMETHEUS_RETENTION`                              | 15d                         | 监控时序保留                             |
| `GRAFANA_HOST_PORT` / `GRAFANA_ADMIN_USER`          | 3001 / admin                | Grafana 入口/账号                        |
| `GRAFANA_ADMIN_PASSWORD`                            | 无，必填                    | 监控叠加凭据                             |
| `MQTT_MONITOR_USERNAME` / `MQTT_MONITOR_PASSWORD`   | navfleet-monitor / 无，必填 | 监控叠加的只读 `$SYS/#` 用户             |
| `SIM_SHARDS` / `SIM_CPUS`                           | 4 / 4.00                    | 演示历史分片/CPU 配额，不保证固定耗时    |
| `MAILPIT_HOST_PORT`                                 | 8025                        | 演示邮件收件箱，只绑 loopback            |

备份操作只在 [备份与恢复](backup-and-restore.md) 维护；模拟器操作见 [模拟器指南](../../docs/guides/simulator.md)。环境变量与凭据文件须私有保管，只记录键名，不把实际值贴进日志、工单或仓库。
