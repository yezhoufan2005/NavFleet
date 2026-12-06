# 接入参考

面向设备网关和客户端开发者，解释线上契约的语义与边界，不另复制 OpenAPI 全部字段。启用认证的部署在登录后提供 `/openapi.json` 与 `/docs`（Swagger UI 静态资源同源提供），权威源码为 [openapi.ts](../../backend/src/openapi.ts)；入参校验在 [validation.ts](../../backend/src/validation.ts)，跨端类型与纯解析器在 `packages/shared/src/`。

## MQTT 输入

代码默认遥测主题为 `/fleet/{deviceId}/vehicle_info`，状态主题为 `/fleet/{deviceId}/status`。实际订阅由 **`MQTT_TOPIC_PATTERN`** 推导：恰好一个独立 `{deviceId}` 段且不是最后一段，其他占位段匹配单层；末段替换成 `status`。`fleet.json` 的 `topicPattern` 用于展示，不会热改 MQTT 订阅。主题推导见 [topics.ts](../../backend/src/topics.ts)。

遥测必须是非 null JSON 对象；数组、标量、不可解析文本被拒绝。设备 ID 可由 `deviceId` / `id` / `device_id` 或匹配主题取得，须满足摄入 ID 约束，不能凭空生成匿名设备。未登记设备可在准入上限内加入；名册本身不会创建没有上报的快照。发布者应保持消息体 ID 与主题一致。

最小形状示例（`stamp` 为实际采样时刻，不要固定重放示例时间）：

```json
{
  "stamp": "2026-12-06T00:00:00.000Z",
  "vehicle_info": { "speed": 1.2, "soc": 78 },
  "fusion_loc": { "x": 12.5, "y": 6.0, "yaw": 0.2 },
  "warning_code": { "code": 0, "info": "" }
}
```

broker 账号、ACL、CA 与 TLS 见[配置参考](../../deploy/docs/config-reference.md)。网页 HTTPS 不会使 MQTT 自动使用 TLS；后端仅在 TLS URL 协议下应用 CA 与证书校验选项。

### 局部更新与缺省

[normalize.ts](../../backend/src/normalize.ts)兼容 snake_case/camelCase 的实际支持字段，如 `vehicle_info` / `vehicleInfo`、`fusion_loc` / `fusionLoc`、`scene_id` / `sceneId`。不要推断任意字段名都会自动转换。

- 数值、定位、任务等未提供字段通常继承快照旧值；null 或不可用数值不等于把所有旧字段删除。明确复位应按相应字段的支持形式发送。
- 新遥测到达是存活信号，未明确 `online` 时恢复在线，不继承旧离线判断。
- 报码渠道未更新时保留当前报码。code 为 0 表示清除该渠道，清掉文字；同码省略 `info` 可继承，显式空字符串会清文字；换码不借用前一码的文字或起始时间。
- 设备自行上报的消息列表在遥测中的缺省与状态帧不同：遥测没有列表可结束先前设备列表消息；状态帧只更新在线状态，保留先前设备上报的消息。不要用「所有数组都增量合并」概括协议。
- `fleet.delta.metricTelemetry` 是**本次遥测**的速度/电量，数值 `null` 表示本帧缺指标，即使 `device.vehicleInfo` 中仍有快照旧值。状态、离线扫描与配置重载的增量不带 `metricTelemetry`，不能拿它们生成新曲线样本。

状态输入接受对象（如 `{"online":false}`）、布尔值或支持的普通文本 `online/offline/1/0/true/false`；文本忽略前后空格和大小写。对象的 `online` 若出现须是受支持值。状态帧沿在线状态处理，不按遥测时间校验来回放任意旧状态。

### 时间

设备时间解析由 [normalizeHelpers.ts](../../packages/shared/src/normalizeHelpers.ts)负责，支持 ISO 字符串以及按量级识别的 epoch 秒、毫秒、微秒和纳秒；不支持把 ROS `{sec, nanosec}` 对象直接作为时间。REST 日期参数仅接受可解析时间字符串或受支持的整型 epoch 秒/毫秒，小于 `1e9` 的裸数字与科学计数法等形式拒绝，不混用遥测时间解析。

实时 MQTT 以到达时间核对设备 `stamp`。偏差超过 `DEVICE_CLOCK_TOLERANCE_SECONDS`（代码默认 60 秒）时使用到达时间，并将相关报码/事件时间按偏差校正，不留下一条远古或未来消息。晚到的**严格更旧**遥测帧拒绝，不写库、不广播；状态帧与配置更新不冒充设备采样时间。

离线判断按平台最后收到帧的时间，不按设备时钟。broker 断开、进程挂起或刚恢复时会给设备重新上报的窗口，不把全体静默马上归因于设备故障。

## 认证与路径

| 表面           | 路径/认证                                                                               |
| -------------- | --------------------------------------------------------------------------------------- |
| 业务 REST      | `/api/v1` 与 `/api` 挂载同一组路由，不重定向；新客户端优先 `/api/v1`                    |
| 认证           | 固定 `/api/auth/login`、`/refresh`、`/logout`、`/me` 等，不存在 `/api/v1/auth` 孪生路径 |
| WebSocket      | 固定 `/ws`，认证启用时只读握手 Cookie                                                   |
| 契约与场景资源 | `/openapi.json`、`/docs`、`/scene-maps/**` 位于认证门后                                 |
| 运维探针       | `/health`、`/health/ready`、开启时的 `/metrics` 位于认证门前；边缘暴露策略见部署文档    |

登录体使用 `username` 与 `password`，响应设置 HttpOnly `access_token`（Path `/`）和 `refresh_token`（Path `/api/auth`），两者为 `SameSite=Lax`，Secure 由部署配置控制。浏览器无需也不应把 token 放进 localStorage 或 URL。

REST 先取 access Cookie，再取 `Authorization: Bearer <access token>`；两者同时存在时 Cookie 优先。Bearer 是当前 access token 的另一种携带方式，不是独立 API key、OAuth client-credentials 或无会话服务账号。登录/刷新主要通过 Cookie 交付 token；脚本须管理自己取得的 Cookie 或 token，不假设 JSON 响应含可复制 token。

**CSRF 区别**：浏览器自动带 Cookie，REST 写操作仍有 CSRF 风险边界；当前使用 SameSite Cookie 与受控同源部署，没有独立 CSRF-token 交换接口，CORS 不是通用 CSRF 校验。显式 Bearer 头不会由跨站页面自动附带，但也不能把暴露在浏览器脚本中的凭据当作更安全的默认。管理界面保持受信同源入口，安全部署见[安全政策](../../SECURITY.md)。

access token 代码默认有效 15 分钟，普通 refresh 为 7 天，kiosk refresh 为 180 天；以部署配置为准。刷新沿用会话 ID 并轮换 Cookie，普通登出撤销本次会话。REST 每次核对账号启用、`tokenVersion` 与会话；全设备撤销/改密等失效不必等 JWT 自然到期。WS 重新校验账号和会话，失效以 4401 关闭；数据库查询暂时失败不被当作账号已撤销。

有效能力由基础角色与用户组角色并集决定，kiosk 不经组提权。`AUTH_ENABLED=false` 附加合成 admin，是完全开放的本地开发模式，不是匿名只读模式。具体权限与归属规则见[操作指南](../guides/operator-guide.md)。

## WS 帧与恢复

服务端 JSON 文本帧为 `{"type":"…","payload":…}`。客户端发 `{"type":"ping"}` 得到 `{"type":"pong","payload":null}`；服务端另有协议级 ping/pong 清理半开连接，不能宣称服务端会发送应用层 ping。

| type                               | payload 的用途                                                                       |
| ---------------------------------- | ------------------------------------------------------------------------------------ |
| `fleet.snapshot`                   | 连接建立时的完整车队快照；需要全量同步（如设备淘汰）时再次发送                       |
| `fleet.delta`                      | 一台设备的完整更新快照，加 `source`、服务端 `updatedAt` 和可选本次 `metricTelemetry` |
| `device.online` / `device.offline` | 在线布尔真正翻转的过渡事件，不替代 delta 状态                                        |
| `alert.created`                    | 新消息及设备 ID、来源                                                                |
| `alert.cleared`                    | 设备 ID、消息 ID、来源；不是完整历史记录                                             |
| `alert.disposition`                | 某次发生的完整处置投影与新 `version`                                                 |
| `pong`                             | 应用层心跳响应                                                                       |

客户端先取场景与车队快照完成 bootstrap，再保持 WS。`fleet.snapshot` 应替换全量设备状态，delta 按设备更新；不要把 HTTP bootstrap 失败显示成空车队。连接恢复没有可重放的事件游标或补发日志，必须重新同步快照和活跃处置，而不是假定断流期间没有变化。

启用认证时 WS 仅接受 Cookie，不支持 Bearer 握手或 query token；浏览器 Origin 检查同源/允许列表，开发 loopback 有例外。握手拒绝与 session 4401 需要认证处理，网络断开则退避重连。

`device.stamp` 是设备帧时间，delta 的 `updatedAt` 是服务端更新时间，浏览器可另记收到时间显示数据年龄；不能把三者当作同一个性能测量。完整快照不提供未见历史事件的交付保证。

## 消息处置与完整投影

`POST /alerts/claim`、`/release`、`/ignore`、`/unignore`（业务前缀略）只作用于活跃消息，须 `alerts:ack`。请求携带 `deviceId`、`alertId` 和已读取的 `version`；当前客户端还发送可选 `firstSeenAt`，避免同码消除后重发的另一条发生被误处置。

`firstSeenAt` 在处置请求和 WS 处置类型中是可选契约，不要将它改写为所有旧客户端必须发送；当前服务器返回该字段。`version` 不是固定为 0，也不能在冲突后不读新状态就自增重试。认领/释放/忽略/取消忽略都会更新版本，成功响应与 WS 事件携带完整处置字段；409 可带当前投影。

bootstrap 和重连用 `GET /alerts/dispositions` 获取**所有活跃发生的处置投影，没有普通消息列表的条数上限**。它返回认领人/时间、忽略人/时间/理由、处置状态、`version` 与必有的 `firstSeenAt`，含未处理项，不是只查已认领/忽略项。不能从有上限的 `/alerts?status=active` 推断整个车队处置状态。

处置与消息信号生命周期正交：忽略不清除消息、不清原认领；取消忽略恢复保留的认领。释放/忽略已认领项由认领人或 admin 操作，取消忽略由忽略人或 admin 操作，均需处理能力。同码重发从新发生的版本与待处理状态开始。

## 查询上限与采样

| 查询                    | 代码默认与硬边界                                                                                           |
| ----------------------- | ---------------------------------------------------------------------------------------------------------- |
| 单设备 history `latest` | `MAX_HISTORY_POINTS` 默认 500，显式 limit 不得超过部署值；不是 10,000                                      |
| 单设备 history `even`   | 需同时 from/to；使用部署 `MAX_HISTORY_POINTS` 控制采样，返回 `total`、`sampled`，不把 limit 当独立采样预算 |
| alerts                  | 未给 limit 默认 500；显式 limit 允许到固定硬上限 10,000，二者不是同一个值                                  |
| 活跃 dispositions       | 完整投影，无 alerts 查询的条数截断                                                                         |
| audit、notify log       | 单次最多 500，按接口提供截断提示                                                                           |
| 聚合 reports            | 不由普通消息列表上限限制，但有时间跨度、查询超时与保留期限制                                               |

`latest` 返回最新在前的真实帧。`even` 对超预算窗口划时间桶，保留每桶首末帧，只有一帧的桶不重复，保持真实采样点而不平均位置；空时段不会补出数据。无 MongoDB 时仅能读有限内存环，`total` 是环内数量，不是完整保留窗口总量。

消息按本次 `firstSeenAt` 筛发生时间。截断列表返回 `truncated`、`limit` 和 `X-Result-Truncated`，应提示缩小窗口，不把截断结果当全库统计。报表的时区、时长在线率和小时汇总边界见[存储与查询口径](../architecture/storage.md)。

## 配置并发与错误

可编辑配置读响应带 `ETag`，保存用 `If-Match`。版本按文件文本计算；序列化写入内核对最新磁盘内容，三方合并不同条目或相同修改，结果仍须校验和整体重载。没有 `If-Match` 的写入仍接受，但没有该编辑基线保护。详细机制见[数据链路](../architecture/data-flow.md#配置的生命周期)，字段与默认值见[配置参考](../../deploy/docs/config-reference.md)。

- 400：校验失败，按 `issues` 定位字段，不把非法窗口当空结果。
- 401：凭据/账号/会话无效；浏览器可按刷新流程恢复，凭据真的失效则重新登录。
- 403：能力或处置归属不足，`requiredCapability` 可说明缺哪项；不是网络故障。
- 404：对象或活跃发生不存在；已消除消息不可写。
- 409：处置版本/状态冲突，或 `config_conflict` / `config_not_applied`；读最新状态再决定，不覆盖他人。
- 429：速率限制，停止密集重试。
- 5xx：保留 `requestId` 供脱敏诊断，服务器不回显内部错误细节。

通用错误形状为 `{error, detail?, issues?, requiredCapability?, requestId?}`，特定接口的 `current` 等扩展以 OpenAPI 为准。数据库尚不可用于聚合时返回 `available:false`；数据库查询故障也可能抛错，不能把所有失败都包装成「没有历史」。
