# NavFleet 配置参考

本文档说明运行期配置、环境变量、MQTT payload 和地图资源的写法。部署流程见 [deployment.md](./deployment.md)。

## 1. 配置目录

后端只读取一个运行期配置根目录，由 `CONFIG_ROOT_PATH` 指定。

Docker 默认：

```text
CONFIG_ROOT_PATH=/runtime-config
```

本地开发示例（相对仓库根运行，或用绝对路径）：

```text
CONFIG_ROOT_PATH=./config-runtime
```

目录结构：

```text
config-runtime/
├─ fleet.json
├─ vehicles.json
├─ formations.json
├─ scenes.json
└─ scene-maps/
```

职责：

- `fleet.json`：车队级默认值。
- `vehicles.json`：车辆静态配置。
- `formations.json`：编队配置。
- `scenes.json`：场景地图配置。
- `scene-maps/`：图片、点云、OSM、元数据等资源。

## 2. 热加载规则

后端启动时读取全部配置文件。运行时监听：

- 八份 JSON：`fleet.json`、`vehicles.json`、`formations.json`、`scenes.json`、`rules.json`、`codebook.json`、`notify.json`、`reports.json`
- `scene-maps/` 下的 `.osm`、`.svg`、`.png`、`.jpg`、`.jpeg`、`.pcd`、`.json`（含子目录）

生效规则：

- 修改 JSON 配置文件：自动热加载。
- 修改 `.osm`：自动重新解析 Lanelet2 overlay。
- 修改图片、点云、点云元数据：后端重新加载，浏览器刷新后显示新文件。

某份文件写坏或校验失败时，只有这一份退回上一份可用版本，其余文件的修改照常生效；`/health/ready` 标为
degraded，「系统 / 状态」页写明是哪份文件、原因和正在使用的版本。

经控制台上传的底图同样以「生效」为准：上传后配置无法一起加载时，文件退回原样，接口回 409。点云只支持 `DATA binary`，`binary_compressed` 和 `ascii` 在上传时就会被拒绝。

## 3. `fleet.json`

示例：

```json
{
  "fleetName": "NavFleet",
  "topicPattern": "/fleet/{deviceId}/vehicle_info",
  "defaultSceneId": "kangcheng-airy",
  "defaultGpsEnabled": true,
  "defaultRosMapEnabled": true
}
```

字段：

| 字段                   | 类型      | 必填 | 说明                                                                           |
| ---------------------- | --------- | ---- | ------------------------------------------------------------------------------ |
| `fleetName`            | `string`  | 是   | 页面显示的车队名称                                                             |
| `topicPattern`         | `string`  | 是   | 页面展示用 MQTT topic 模板；实际订阅与从 topic 取车号都按 `MQTT_TOPIC_PATTERN` |
| `defaultSceneId`       | `string`  | 否   | 默认场景 ID                                                                    |
| `defaultGpsEnabled`    | `boolean` | 是   | 默认是否启用 GPS 视图                                                          |
| `defaultRosMapEnabled` | `boolean` | 是   | 默认是否启用场景地图                                                           |

## 4. `vehicles.json`

顶层必须是数组。

示例：

```json
[
  {
    "deviceId": "agv-a01",
    "deviceName": "A01 巡检车",
    "defaultSceneId": "kangcheng-airy",
    "gpsEnabled": true,
    "rosMapEnabled": true,
    "tags": ["巡检"]
  }
]
```

字段：

| 字段             | 类型       | 必填 | 说明                                                  |
| ---------------- | ---------- | ---- | ----------------------------------------------------- |
| `deviceId`       | `string`   | 是   | 设备唯一 ID，必须和 MQTT topic 中的 `{deviceId}` 一致 |
| `deviceName`     | `string`   | 是   | 页面显示名称                                          |
| `defaultSceneId` | `string`   | 否   | 设备未上报场景时使用的场景                            |
| `gpsEnabled`     | `boolean`  | 否   | 是否在 GPS 地图中显示                                 |
| `rosMapEnabled`  | `boolean`  | 否   | 是否在场景地图中显示                                  |
| `tags`           | `string[]` | 否   | 页面展示标签                                          |

规则：

- `deviceId` 不能重复。
- `vehicles.json` 只提供配置覆盖，不会自动创建车辆。
- 车辆至少收到一次 MQTT 上报、调试注入或从 MongoDB 恢复后，才会出现在页面。
- 设备名称优先使用 `vehicles.json`，不会被 MQTT payload 中的名称覆盖。
- `vehicles.json` 与 `formations.json` 也可由管理员经**部署**分区（`/deploy` 车辆 / 编队标签；
  旧 `/admin/onboarding` 已重定向至此，`PUT /api/v1/vehicles` · `/api/v1/formation-config`，admin-only）写入：先校验后原子落盘、chokidar 热重载。
  仍可在宿主机手改文件——两条路径写的是同一份配置。写配置属运维域，不涉及向车辆下发指令。

## 5. `formations.json`

顶层必须是数组。

示例：

```json
[
  {
    "formationId": "inspection-alpha",
    "formationName": "巡检编队 Alpha",
    "deviceIds": ["agv-a01", "agv-b07", "agv-c12"],
    "sceneId": "kangcheng-airy",
    "description": "康城 Airy 巡检编队",
    "color": "#46d7c3"
  }
]
```

字段：

| 字段            | 类型       | 必填 | 说明             |
| --------------- | ---------- | ---- | ---------------- |
| `formationId`   | `string`   | 是   | 编队唯一 ID      |
| `formationName` | `string`   | 是   | 页面显示名称     |
| `deviceIds`     | `string[]` | 是   | 编队车辆 ID 列表 |
| `sceneId`       | `string`   | 否   | 编队默认场景     |
| `description`   | `string`   | 否   | 描述             |
| `color`         | `string`   | 否   | 页面展示颜色     |

规则：

- `formationId` 不能重复。
- `deviceIds` 必须引用 `vehicles.json` 中存在的车辆。
- 编队不会创建车辆，只影响页面聚合、筛选和地图展示。

## 6. `scenes.json`

顶层必须是数组。

### 6.1 通用示例

```json
[
  {
    "sceneId": "kangcheng-airy",
    "sceneName": "康城 Airy 路网",
    "osmUrl": "/scene-maps/kangcheng-airy/kangcheng_airy.osm",
    "mapFrame": "map",
    "resolution": 1,
    "origin": { "x": 0, "y": 0, "yaw": 0 },
    "width": 1000,
    "height": 620,
    "bounds": { "minX": 0, "maxX": 74.007, "minY": 0, "maxY": 88.082 },
    "defaultView": { "zoom": 1, "centerX": 37.0035, "centerY": 44.041 },
    "minZoom": 0.7,
    "maxZoom": 8
  }
]
```

### 6.2 通用字段

| 字段          | 类型     | 必填 | 说明                             |
| ------------- | -------- | ---- | -------------------------------- |
| `sceneId`     | `string` | 是   | 场景唯一 ID                      |
| `sceneName`   | `string` | 是   | 页面显示名称                     |
| `mapFrame`    | `string` | 是   | 坐标系名称，通常为 `map`         |
| `resolution`  | `number` | 是   | 地图分辨率                       |
| `origin`      | `object` | 是   | 世界坐标原点，含 `x`、`y`、`yaw` |
| `width`       | `number` | 是   | 地图画布宽度                     |
| `height`      | `number` | 是   | 地图画布高度                     |
| `bounds`      | `object` | 否   | 世界坐标边界                     |
| `defaultView` | `object` | 否   | 默认视角                         |
| `minZoom`     | `number` | 否   | 最小缩放                         |
| `maxZoom`     | `number` | 否   | 最大缩放                         |

`origin`：

```json
{ "x": 0, "y": 0, "yaw": 0 }
```

`bounds`：

```json
{ "minX": 0, "maxX": 120, "minY": 0, "maxY": 74.4 }
```

`defaultView`：

```json
{ "zoom": 1, "centerX": 60, "centerY": 37.2 }
```

### 6.3 普通图片场景

```json
{
  "sceneId": "warehouse-a",
  "sceneName": "一号仓储区",
  "imageUrl": "/scene-maps/warehouse-a.svg",
  "mapFrame": "map",
  "resolution": 0.12,
  "origin": { "x": 0, "y": 0, "yaw": 0 },
  "width": 1000,
  "height": 620
}
```

`imageUrl` 必须以 `/scene-maps/` 开头，对应文件放在：

```text
config-runtime/scene-maps/warehouse-a.svg
```

### 6.4 Lanelet2 OSM 场景

```json
{
  "sceneId": "kangcheng-airy",
  "sceneName": "康城 Airy 路网",
  "osmUrl": "/scene-maps/kangcheng-airy/kangcheng_airy.osm",
  "mapFrame": "map",
  "resolution": 1,
  "origin": { "x": 0, "y": 0, "yaw": 0 },
  "width": 1200,
  "height": 800
}
```

文件位置：

```text
config-runtime/scene-maps/kangcheng-airy/kangcheng_airy.osm
```

后端会自动：

1. 读取 `.osm`。
2. 解析 Lanelet2 relation。
3. 生成 `bounds` 和 `lanelets`。
4. 把 `overlayUrl` 设置为 `/api/scenes/{sceneId}/overlay`。

新项目推荐直接使用 `osmUrl`，不需要手工生成 `lanelet-overlay.json`。

### 6.5 点云场景

```json
{
  "sceneId": "cloudpoint-demo",
  "sceneName": "CloudPoint 点云地图示例",
  "pointCloudUrl": "/scene-maps/cloudpoint-demo/zhuangyi.pcd",
  "pointCloudMetaUrl": "/scene-maps/cloudpoint-demo/zhuangyi_indoor_map.json",
  "mapFrame": "map",
  "resolution": 0.2,
  "origin": { "x": -106.62, "y": -59.16, "yaw": 0 },
  "width": 602,
  "height": 654
}
```

字段：

- `pointCloudUrl`：PCD 文件路径。
- `pointCloudMetaUrl`：点云元数据路径。

### 6.6 从 CloudPoint 离线成果导入栅格场景

CloudPoint 产出的是一张占据栅格图 + 它自己格式的元数据。
`deploy/tools/import-cloudpoint-map.py` 负责把图拷进 `scene-maps/`，并按本章的
schema 生成 `scenes.json` 条目。条目**不写 `bounds`**：后端按 `origin`（含 `yaw`）与图幅尺寸
推导旋转后的外接框，手写的 `bounds` 会覆盖推导值，旋转过的地图因此被截掉一块，通常不必手填。
初始视图的中心取地图正中，经场景位姿换算到世界坐标。

```bash
# 先看一眼生成的条目
python3 deploy/tools/import-cloudpoint-map.py \
    --scene-id plant-b --scene-name "B 厂区" \
    --source-dir ~/cloudpoint/out/plant-b

# 确认无误后直接写入场景注册表（同 sceneId 会被替换）
python3 deploy/tools/import-cloudpoint-map.py \
    --scene-id plant-b --scene-name "B 厂区" \
    --source-dir ~/cloudpoint/out/plant-b \
    --write-scenes config-runtime/scenes.json
```

`--variant full` 取未裁剪的整幅地图；`--min-zoom` / `--max-zoom` / `--default-zoom`
覆盖缩放默认值。写入后无需重启：后端监听 `scenes.json` 并热加载。`--write-scenes` 只替换
同 sceneId 的条目或追加到末尾，其余条目保持原有顺序；`--scene-id` 只能用字母、数字与 `.`、`_`、`-`，
否则后端会拒绝整个 `scenes.json`，脚本会先报错退出。

Lanelet2 路网**不要**用这个脚本 —— 直接配 `osmUrl`（见 6.4）。早期的 `--overlay` 已移除：拷过去的
overlay JSON 从未被条目引用，`overlayUrl` 由后端生成。

## 7. `scene-maps/` 资源目录

支持文件：

- `.svg`
- `.png`
- `.jpg`
- `.json`
- `.pcd`
- `.osm`

推荐组织：

```text
scene-maps/
├─ warehouse-a.svg
├─ yard-north.svg
├─ kangcheng-airy/
│  └─ kangcheng_airy.osm
└─ cloudpoint-demo/
   ├─ zhuangyi.pcd
   └─ zhuangyi_indoor_map.json
```

浏览器访问路径统一是：

```text
/scene-maps/**
```

**这个前缀也在鉴权门之后**（`app.use(authenticate)` 之下的 `express.static`），所以它是给
已登录的控制台用的，不是一个公开的静态资源目录 —— 用 `curl` 直接取会拿到 401。

## 8. 环境变量

### 8.1 部署入口变量

| 变量                       | 默认值                        | 说明                                                               |
| -------------------------- | ----------------------------- | ------------------------------------------------------------------ |
| `HTTP_HOST_PORT`           | `8080`                        | Nginx 映射到宿主机的 HTTP 端口                                     |
| `HTTPS_HOST_PORT`          | `443`                         | TLS 叠加文件下的 HTTPS 宿主机端口                                  |
| `MQTT_HOST_PORT`           | `1883`                        | Mosquitto 映射到宿主机的 MQTT 端口                                 |
| `CONFIG_RUNTIME_HOST_PATH` | `../config-runtime`           | 宿主机运行期配置目录                                               |
| `NPM_CONFIG_REGISTRY`      | `https://registry.npmjs.org/` | Docker 构建阶段使用的 npm registry；网络受限时可改为可达的内部镜像 |

### 8.1.1 Broker 凭据（**留空则 compose 拒绝启动**）

broker 已关闭匿名访问，所以这一组是**唯一没有安全默认值可用**的变量：`docker compose up`
在缺少两个口令时直接报错退出，而不是起一个谁都能连的 broker。用法与轮换见
[deployment.md 4.2.1](./deployment.md#421-broker-凭据必填否则-compose-拒绝启动)。

| 变量                       | 默认值               | 说明                                                     |
| -------------------------- | -------------------- | -------------------------------------------------------- |
| `MQTT_SUBSCRIBER_USERNAME` | `navfleet-backend`   | 订阅方（后端）账号；compose 映射为后端的 `MQTT_USERNAME` |
| `MQTT_SUBSCRIBER_PASSWORD` | **无，必填**         | 订阅方口令；compose 映射为后端的 `MQTT_PASSWORD`         |
| `MQTT_PUBLISHER_USERNAME`  | `navfleet-publisher` | 发布方（车辆 / mock 脚本）账号                           |
| `MQTT_PUBLISHER_PASSWORD`  | **无，必填**         | 发布方口令                                               |
| `MQTT_ACL_TOPIC_PATTERN`   | `/fleet/#`           | ACL 覆盖的主题范围：订阅方对它只读，发布方只写           |

### 8.2 后端变量

| 变量                                 | 默认值                                                              | 说明                                                                                                                                                    |
| ------------------------------------ | ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PORT`                               | `3000`                                                              | 后端容器监听端口                                                                                                                                        |
| `NODE_ENV`                           | `production`（compose）                                             | 运行环境；`production` 下缺少 `JWT_SECRET` 会启动失败                                                                                                   |
| `FLEET_NAME`                         | `智能车队`                                                          | 内置兜底车队名，通常会被 `fleet.json` 覆盖                                                                                                              |
| `MQTT_URL`                           | `mqtt://mosquitto:1883`                                             | 后端连接的 MQTT Broker                                                                                                                                  |
| `MQTT_USERNAME`                      | 空（compose 下取 `MQTT_SUBSCRIBER_USERNAME`）                       | MQTT 用户名。后端读的是这个名字；compose 由 8.1.1 那组映射过来                                                                                          |
| `MQTT_PASSWORD`                      | 空（compose 下取 `MQTT_SUBSCRIBER_PASSWORD`）                       | MQTT 密码，同上                                                                                                                                         |
| `MQTT_CLIENT_ID`                     | 随机                                                                | 可选固定客户端 ID                                                                                                                                       |
| `MQTT_CA_FILE`                       | 空                                                                  | MQTT over TLS：`mqtts://` 时后端额外信任的 CA 证书路径（见 9.2.1）；明文 URL 下忽略                                                                     |
| `MQTT_TLS_REJECT_UNAUTHORIZED`       | `true`                                                              | TLS 证书校验开关，仅 `mqtts://` 时生效；正式环境保持 `true`，lab 用不可信证书才设 `false`                                                               |
| `MQTT_TOPIC_PATTERN`                 | `/fleet/{deviceId}/vehicle_info`                                    | 遥测主题模板，须恰有一个 `{deviceId}` 段且不在末段，否则启动失败；其他 `{…}` 段只占位、不取值。topic 里取不到车号、帧里也没有 `deviceId` 的遥测会被拒收 |
| `MONGO_URI`                          | `mongodb://root:example@mongo:27017/fleet_monitor?authSource=admin` | MongoDB 连接串                                                                                                                                          |
| `MONGO_DB_NAME`                      | `fleet_monitor`                                                     | MongoDB 数据库名                                                                                                                                        |
| `SEED_FILE`                          | 空                                                                  | 可选种子数据文件                                                                                                                                        |
| `OFFLINE_AFTER_SECONDS`              | `60`                                                                | 设备离线判定秒数                                                                                                                                        |
| `TELEMETRY_RETENTION_SECONDS`        | `2592000`                                                           | 遥测保留秒数，默认 30 天；须为 ≥1 的整数，否则启动失败                                                                                                  |
| `ALERTS_RETENTION_SECONDS`           | `15552000`                                                          | 消息保留秒数，默认 180 天；须为 ≥1 的整数，否则启动失败                                                                                                 |
| `TELEMETRY_ROLLUP_RETENTION_SECONDS` | `15552000`                                                          | 报表用的遥测小时汇总保留秒数，默认 180 天；须为 ≥1 的整数；改后重启即对已建库生效（TTL 对账）                                                           |
| `AUDIT_RETENTION_SECONDS`            | `31536000`                                                          | 审计日志保留秒数，默认 365 天；须为 ≥1 的整数；改后重启即对已建库生效（TTL 对账）                                                                       |
| `MAX_HISTORY_POINTS`                 | `500`                                                               | 单次历史查询最大返回点数；也是 `?limit=` 的**校验上界**，超过即 400                                                                                     |
| `REPORT_MAX_RANGE_DAYS`              | `366`                                                               | 报表单次查询的最大时间跨度（天），超过即 400                                                                                                            |
| `REPORT_QUERY_TIMEOUT_MS`            | `150000`                                                            | 报表聚合（含历史均匀抽样）在库里的最长执行时间（毫秒）                                                                                                  |
| `MONGO_BUFFER_LIMIT`                 | `2000`                                                              | Mongo 写失败时内存缓冲上限                                                                                                                              |
| `MONGO_WRITE_TIMEOUT_MS`             | `2000`                                                              | 实时链路单次 Mongo 写入超时（毫秒），超时转入缓冲重试                                                                                                   |
| `INGEST_QUEUE_LIMIT`                 | `1000`                                                              | 摄入串行队列长度上限，满时丢最旧的可丢遥测帧                                                                                                            |
| `MAX_DEVICES`                        | `1000`                                                              | 内存中设备数上限（vehicles.json 已声明的不受限）                                                                                                        |
| `DEVICE_RETENTION_SECONDS`           | `86400`                                                             | 未声明设备静默多久后淘汰出内存，`0` 表示不淘汰                                                                                                          |
| `DEVICE_CLOCK_TOLERANCE_SECONDS`     | `60`                                                                | 车端 `stamp` 与 MQTT 到达时间相差超过该秒数即改用到达时间；同车晚于更新帧到达的旧帧丢弃                                                                 |
| `CONFIG_ROOT_PATH`                   | `/runtime-config`                                                   | 容器内配置根目录                                                                                                                                        |
| `CONFIG_WATCH_USE_POLLING`           | `false`                                                             | 是否用轮询监听配置                                                                                                                                      |
| `CONFIG_WATCH_DEBOUNCE_MS`           | `1000`                                                              | 配置热加载防抖毫秒数                                                                                                                                    |

### 8.2.1 鉴权与安全变量

| 变量                          | 默认值                 | 说明                                                                                                                                       |
| ----------------------------- | ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `AUTH_ENABLED`                | `true`                 | 是否启用登录与 RBAC；仅本地实验可关闭                                                                                                      |
| `JWT_SECRET`                  | 空                     | **生产必填**：JWT 签名密钥。留空使用进程内临时密钥（重启失效所有会话）；`NODE_ENV=production` 下留空会启动失败                             |
| `JWT_ACCESS_TTL`              | `15m`                  | access token 有效期                                                                                                                        |
| `JWT_REFRESH_TTL`             | `7d`                   | refresh token 有效期                                                                                                                       |
| `BCRYPT_ROUNDS`               | `10`                   | 密码哈希强度                                                                                                                               |
| `ADMIN_USERNAME`              | `admin`                | 初始管理员用户名                                                                                                                           |
| `ADMIN_PASSWORD`              | 空                     | **生产必填**：留空时开发环境创建 `admin/admin123` 并告警，生产环境拒绝创建默认管理员                                                       |
| `COOKIE_SECURE`               | `false`                | HTTPS 部署时设为 `true`，使鉴权 Cookie 带 Secure 标记。用 `docker-compose.tls.yml` 叠加文件时该值被硬编码为 `true`                         |
| `CORS_ORIGINS`                | 空（同源部署无需设置） | 允许的跨域来源，逗号分隔                                                                                                                   |
| `DEBUG_INGEST_ENABLED`        | `false`                | 调试注入端点开关；开启后仍需 admin 角色。`NODE_ENV=production` 下开启会**拒绝启动**                                                        |
| `TRUST_PROXY`                 | `0`（compose 为 `1`）  | 允许设置 `X-Forwarded-For` 的反代跳数。0 = 忽略该头（直连暴露时的安全默认）；留 0 而实际有 nginx 时，限流会把全部请求算到 nginx 一个地址上 |
| `RATE_LIMIT_WINDOW_MS`        | `60000`                | `/api` 粗粒度限流窗口                                                                                                                      |
| `RATE_LIMIT_MAX`              | `600`                  | 窗口内每 IP 的 `/api` 请求上限；超限返回 `429 {"error":"too_many_requests"}`                                                               |
| `AUTH_RATE_LIMIT_WINDOW_MS`   | `900000`               | `/api/auth` 凭据接口的限流窗口（默认 15 分钟），与全局限流叠加                                                                             |
| `AUTH_RATE_LIMIT_MAX`         | `50`                   | 该窗口内每 IP 的凭据请求上限。共用出口 IP 的办公网、或每个用例都登录的测试套件可能需要放宽                                                 |
| `AUTH_REFRESH_RATE_LIMIT_MAX` | `300`                  | 同一窗口内每 IP 的刷新令牌（`/api/auth/refresh`）上限，单独计数、不占登录额度；每次整页刷新会调用一次                                      |
| `AUTH_LOCK_THRESHOLD`         | `5`                    | 账号级登录锁定阈值：单个账号连续失败这么多次即锁定。与每 IP 限流正交，防单账号被多来源轮换爆破                                             |
| `AUTH_LOCK_WINDOW_MS`         | `900000`               | 锁定持续时长（默认 15 分钟）。锁定期内即使口令正确也拒绝，且不向客户端透露账号是否被锁；过期后计数清零                                     |

### 8.2.2 可观测性变量

| 变量              | 默认值 | 说明                                                             |
| ----------------- | ------ | ---------------------------------------------------------------- |
| `LOG_LEVEL`       | `info` | pino 日志级别：trace/debug/info/warn/error/fatal                 |
| `METRICS_ENABLED` | `true` | 是否暴露 `GET /metrics`（Prometheus 文本，未鉴权，仅供内网抓取） |

### 8.2.3 外发与报表变量

| 变量                  | 默认值          | 说明                                                                |
| --------------------- | --------------- | ------------------------------------------------------------------- |
| `NOTIFY_TIMEOUT_MS`   | `5000`          | 单次外发尝试的超时时间；超时进入重试策略                            |
| `NOTIFY_MAX_ATTEMPTS` | `3`             | 外发最多尝试次数，包含第一次发送                                    |
| `REPORT_TIMEZONE`     | `Asia/Shanghai` | 报表切日、定时报表发送时刻和外发静默窗口使用的 IANA 时区            |
| `KIOSK_REFRESH_TTL`   | `180d`          | kiosk 账号 refresh 会话的最长有效期；普通账号使用 `JWT_REFRESH_TTL` |

外发渠道和定时报表不把 URL 或 SMTP 连接串写进运行期 JSON。配置文件只保存 `urlEnv` / `smtpEnv` 的环境变量名，实际值由部署环境提供；变量为空时该渠道不发送。

### 8.3 Mongo 变量

| 变量                         | 默认值    | 说明                   |
| ---------------------------- | --------- | ---------------------- |
| `MONGO_INITDB_ROOT_USERNAME` | `root`    | Mongo 初始化管理员用户 |
| `MONGO_INITDB_ROOT_PASSWORD` | `example` | Mongo 初始化管理员密码 |

### 8.4 前端构建变量

| 变量                         | 说明               |
| ---------------------------- | ------------------ |
| `VITE_AMAP_KEY`              | 高德地图浏览器 Key |
| `VITE_AMAP_SECURITY_JS_CODE` | 高德地图安全密钥   |

这两个变量是前端构建时变量，修改后必须重新构建前端镜像。

### 8.5 备份叠加文件变量

仅 `docker-compose.backup.yml` 读取。启用方式见
[deployment.md 9.4](./deployment.md#94-备份自动化与恢复演练)。

| 变量                      | 默认值      | 说明                                                                     |
| ------------------------- | ----------- | ------------------------------------------------------------------------ |
| `BACKUP_HOST_PATH`        | `./backups` | 归档落盘的宿主机目录，相对路径按 `deploy/` 解析                          |
| `BACKUP_INTERVAL_SECONDS` | `86400`     | `mongodump` 循环间隔，默认一天一次                                       |
| `BACKUP_RETENTION_DAYS`   | `14`        | 保留天数；只清理符合自身命名规则的文件（该目录是宿主机挂载，可能有别的） |

`BACKUP_HOST_PATH` 同时是 `deploy/tools/mongo-backup.sh` 的默认输出目录与
`deploy/tools/restore-drill.sh` 的默认查找目录 —— 三处同源，改一个地方即可。

### 8.6 监控叠加文件变量

仅 `docker-compose.monitoring.yml` 读取。启用方式见
[deployment.md 9.3](./deployment.md#93-监控栈prometheus--grafana)。

| 变量                     | 默认值       | 说明                                                        |
| ------------------------ | ------------ | ----------------------------------------------------------- |
| `PROMETHEUS_HOST_PORT`   | `9090`       | Prometheus 宿主机端口，**仅绑 127.0.0.1**（查询接口未鉴权） |
| `PROMETHEUS_RETENTION`   | `15d`        | TSDB 保留时长                                               |
| `ALERTMANAGER_HOST_PORT` | `9093`       | Alertmanager 宿主机端口，**仅绑 127.0.0.1**（API 未鉴权）   |
| `GRAFANA_HOST_PORT`      | `3001`       | Grafana 宿主机端口                                          |
| `GRAFANA_ADMIN_USER`     | `admin`      | Grafana 管理员用户名                                        |
| `GRAFANA_ADMIN_PASSWORD` | **无，必填** | 留空时监控叠加文件**拒绝启动**                              |

## 9. MQTT payload

### 9.1 主题

遥测：

```text
/fleet/{deviceId}/vehicle_info
```

在线状态：

```text
/fleet/{deviceId}/status
```

状态 payload 可以是 `{"online": true}`、`{"status": "offline"}`、裸布尔值或纯文本（`online`/`offline`/`1`/`0`/`true`/`false`）。`online` 字段也接受 `0`/`1` 和这些文本，常见的遗嘱消息 `{"online": 0}` 按离线处理；`online` 是其他值时整帧被拒收并计数。状态帧只改在线状态，不清除车辆自报的告警。

后端实际订阅：

```text
/fleet/+/vehicle_info
/fleet/+/status
```

### 9.2 遥测 payload

```json
{
  "stamp": 1712472000000,
  "scene_id": "kangcheng-airy",
  "fusion_loc": { "x": 18.6, "y": 63.1, "yaw": 0.42 },
  "lidar_loc": { "x": 18.2, "y": 62.8, "yaw": 0.39 },
  "vehicle_info": {
    "control_mode": 1,
    "gear": 1,
    "speed": 2.32,
    "omega": 0.11,
    "soc": 78.4
  },
  "task_status": 1,
  "platform_task_status": 2,
  "task": {
    "id": "agv-01-20261124-0003",
    "type": "搬运",
    "from": "取货位 P03",
    "to": "卸货位 D07",
    "step": 2,
    "steps": 4,
    "step_name": "装货",
    "started_at": 1712471400000
  },
  "info_code": { "code": 0, "info": "", "stamp": 1712472000000 },
  "warning_code": { "code": 0, "info": "", "stamp": 1712472000000 },
  "error_code": { "code": 0, "info": "", "stamp": 1712472000000 },
  "speed_limit": {
    "limit": 2.5,
    "slowdown_time": 0,
    "stamp": 1712472000000,
    "module_name": "planner"
  },
  "gps": {
    "lat": 31.2316,
    "lng": 121.4722,
    "heading": 72
  }
}
```

支持 camelCase 字段，例如 `fusionLoc`、`vehicleInfo`、`sceneId`。

`task` 是可选的当前任务内容，平台只读展示（设备页的「任务」分组），不调度、不下发：

| 字段             | 说明                                         |
| ---------------- | -------------------------------------------- |
| `id`             | 任务编号，必填；没有编号的 `task` 视为无任务 |
| `type`           | 任务类型文字，如 巡检、搬运、充电            |
| `from` / `to`    | 起点、终点站位名，可为 `null`                |
| `step` / `steps` | 当前第几步、共几步（从 1 起的正整数）        |
| `step_name`      | 当前步骤名                                   |
| `started_at`     | 任务开始时间，与 `stamp` 同格式              |

帧里 `"task": null` 表示当前没有任务；帧里不带 `task` 键表示这一帧没有说，沿用上一帧的任务。

### 9.3 状态 payload

```json
{ "online": true, "ts": 1712472000000 }
```

也支持：

- `online`
- `offline`
- `true`
- `false`
- `1`
- `0`

## 10. 配置修改示例

### 10.1 新增车辆

在 `vehicles.json` 中加入：

```json
{
  "deviceId": "agv-x01",
  "deviceName": "X01 巡检车",
  "defaultSceneId": "kangcheng-airy",
  "gpsEnabled": true,
  "rosMapEnabled": true,
  "tags": ["巡检"]
}
```

然后让设备向：

```text
/fleet/agv-x01/vehicle_info
```

发布数据。

### 10.2 新增编队

在 `formations.json` 中加入：

```json
{
  "formationId": "night-shift",
  "formationName": "夜班巡检编队",
  "deviceIds": ["agv-a01", "agv-x01"],
  "sceneId": "kangcheng-airy",
  "description": "夜班固定巡检路线",
  "color": "#7cc8ff"
}
```

### 10.3 新增 OSM 场景

放文件：

```text
config-runtime/scene-maps/kangcheng-airy/kangcheng_airy.osm
```

在 `scenes.json` 中加入：

```json
{
  "sceneId": "kangcheng-airy",
  "sceneName": "工厂 Lanelet 路网",
  "osmUrl": "/scene-maps/kangcheng-airy/kangcheng_airy.osm",
  "mapFrame": "map",
  "resolution": 1,
  "origin": { "x": 0, "y": 0, "yaw": 0 },
  "width": 1200,
  "height": 800,
  "defaultView": { "zoom": 1, "centerX": 60, "centerY": 40 },
  "minZoom": 0.6,
  "maxZoom": 10
}
```

### 10.4 禁用某车 GPS 展示

```json
{
  "deviceId": "agv-d03",
  "gpsEnabled": false
}
```

### 10.5 禁用某车场景地图展示

```json
{
  "deviceId": "agv-d03",
  "rosMapEnabled": false
}
```

## 11. 校验建议

修改配置后检查。`/api/*` 在鉴权门之后，所以先登录换一个会话 Cookie —— 直接 `curl` 只会
得到 `401 {"error":"unauthorized"}`（完整说明与为什么用 `read -rsp` 见
[deployment.md 5.1](./deployment.md#51-http-接口)）：

```bash
COOKIES="$(mktemp)"
read -rsp 'ADMIN_PASSWORD: ' NAVFLEET_PW; echo
curl -sS -c "$COOKIES" -X POST http://127.0.0.1:8080/api/auth/login \
  -H 'Content-Type: application/json' \
  --data-binary "$(printf '{"username":"%s","password":"%s"}' "${ADMIN_USERNAME:-admin}" "$NAVFLEET_PW")"

curl -sS -b "$COOKIES" http://127.0.0.1:8080/api/scenes
curl -sS -b "$COOKIES" http://127.0.0.1:8080/api/fleet/snapshot

unset NAVFLEET_PW; rm -f "$COOKIES"
```

查看后端日志：

```bash
docker compose --env-file deploy/.env -f deploy/docker-compose.yml logs -f backend
```

如果日志中出现 `Failed to reload backend config registry`，说明新配置没有通过校验，后端仍在使用上一份可用配置。
