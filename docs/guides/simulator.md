# 模拟器指南

`backend/sim/` 为示范车队产生连续时间线，用于演示、报表数据与验收演练；不是生产设备适配器。只在明确的演示环境运行。`catchup`、`seed:demo`、`accounts` 会写数据库或账号；`inject`、`scenario` 会改变模拟器状态，不要把目标指向真实车队。

安装与起栈由[部署指南](../../deploy/docs/deployment.md)和 `scripts/dev.sh --help` 负责，本指南解释数据如何产生、延续以及检查。

## 三层数据

| 层             | 来源                                                                         | 用途                                           |
| -------------- | ---------------------------------------------------------------------------- | ---------------------------------------------- |
| 静态配置       | `config-runtime/` 的车队、设备、编队、场景与资源、规则、字典、外发、报表计划 | 定义示范部署，数量以文件为准，不是在线设备数   |
| 日常动态时间线 | `backend/sim/` 的车型画像、路线、设备状态机与人员活动                        | 按运营因果产生遥测、消息、处置和历史记录       |
| 固定演练       | `scenario` / `inject`                                                        | 在已知时刻注入日常时间线不应频繁出现的极端状态 |

模拟器按设备的车型、厂商、个体差异与投运时间形成行为，电量、任务、充电、速度与消息有因果关系。场景路线结合实际地图资源生成，路线与显示坐标不是在控制台临时拼出的随机点。名册中的停用备机可以从不产生上报，访客设备可以未登记却上报；因此不能用配置条目数推断快照设备数。

## 推荐生命周期

所有 npm 命令在仓库根执行，依赖通过 `npm ci` 安装。为各进程配置同一 `CONFIG_ROOT_PATH` 与 `SIM_STATE_DIR`，并按实际目标设置 MongoDB、broker 和管理员凭据，只从环境读取，不在命令历史或文档填口令。

1. 在专用演示数据库运行 `npm run sim -- catchup`，等待回填和小时汇总完成。
2. 启动后端，使其恢复刚写入的最新设备状态。
3. 对运行中的后端执行 `npm run seed:demo`，创建示范账号、自定义角色和用户组。
4. 执行 `npm run sim -- accounts`，把示范账号日期和会话与模拟历史对齐。
5. 单独终端执行 `npm run sim -- live`，经 MQTT 实时发布；保持演示数据库、checkpoint 与配置一起保留。

一键脚本已编排对应流程，正常使用优先走它，不同时启动第二套 publisher/catchup。宿主 `SIM_STATE_DIR` 必须指向实际的模拟状态目录；在 Compose 使用容器状态卷时，不能把另一份宿主 checkpoint 当成同一时间线。

## 回填与 checkpoint

```bash
npm run sim -- catchup
```

- 首次没有 checkpoint：从遥测保留窗口生成历史，`SIM_HISTORY_DAYS` 可以缩短首次窗口，但不能越过 `TELEMETRY_RETENTION_SECONDS`；设备从自己的 `commissionedAt` 或窗口起点开始。
- 有 checkpoint：从其中的秒级状态继续，仅补停栈空档。空档超过保留期时，过期部分只推进状态、不写帧，然后生成保留窗口内的数据。
- 回填逐帧经过真实 `DashboardStore` 的归一化、设备时钟校验、消息派生与离线扫描，使用模拟时钟；不是绕过规则的随机数据库导入。
- `SIM_SHARDS` 控制按设备分片的子进程并行度。父进程写 checkpoint、人员活动和汇总，使后端随后能恢复一致状态。
- `checkpoint.json` 保存各设备下一秒的状态，采用 tmp、fsync、rename 保存；新增设备从当前时间加入，移除设备退出。历史并不随名册修改自动补出该设备过去的数据。

**数据库和 checkpoint 必须成对保留或恢复。** 没有 checkpoint 但数据库已有遥测时，回填拒绝生成第二条历史；checkpoint 存在但为空、损坏或格式不支持也拒绝。此类拒绝退出码为 3，反复重启不会修复原因。恢复正确 checkpoint，或先经负责人同意将专用演示数据库与状态同时重建；不要单删 checkpoint 强迫再回填。数据保护和恢复操作见[备份恢复](../../deploy/docs/backup-and-restore.md)。

TTL 由后端持久化配置控制：原始遥测、小时汇总、消息和审计的保留期不同。延续时间线不等于全历史永久留存；缩短保留期也不是模拟器本身删除 checkpoint。

## 实时发布

```bash
npm run sim -- live
```

实时发布延续 checkpoint；没有 checkpoint 就从现在开始，不补历史。每秒推进状态，正常上报经 `/fleet/{deviceId}/vehicle_info` 和对应 `status` 主题交给真实后端。它使用示范协议固定主题，若后端改了 `MQTT_TOPIC_PATTERN`，需要确认双方主题一致。

- `MQTT_URL` 指定 broker；优先使用 `MQTT_PUBLISHER_USERNAME` / `MQTT_PUBLISHER_PASSWORD`，也接受开发环境的 `MQTT_USERNAME` / `MQTT_PASSWORD` 回退。
- broker 断开时暂停发布。恢复后推进积压时间，但只发布最近约 50 秒的帧，更早部分仅推进状态；这不替代 `catchup` 的持久历史补空档。
- 固定 MQTT 5 client id 防止两个 publisher 混入同一车队。被接管的旧进程停发并保持停止，heartbeat 消失；不要靠自动重启让两进程反复互踢。
- 每轮发布写 checkpoint 与 `live.heartbeat`。设置 `SIM_HOOK_PORT` 可启用演示 Webhook 收件端，默认 host 是 loopback，Compose 中可按内网接线监听。

`live` 只产生遥测/状态并提供演示接收端，实际实时外发由后端 `NotifyService` 执行。历史回填则复用外发策略生成模拟发送记录，包含失败、重试、汇总和升级，不代表历史上真的向企业渠道投递。邮件和 HTTP 演示收件的接线见[部署指南](../../deploy/docs/deployment.md)；生产外发配置不要复用于演练。

## 覆盖检查

```bash
npm run sim -- coverage
npm run sim -- coverage 7
```

默认检查最近 30 天的离线时间线，不要求运行后端、MongoDB 或 MQTT。状态机按秒推进，普通帧按分钟构造，必要的迟到帧场景按秒检查；它统计码表、设备枚举、缺省字段、规则与个体行为是否出现。

退出码 0 表示**该次检查定义的日常能力**均出现，1 表示有缺项。报告另指出需演练的极端状态，不把它们算作日常缺项。覆盖检查不是对现存数据库扫描，不代表 UI、权限、所有地图资源或真实外发已验收；窗口和配置变化会改变结果，记录实际命令、环境与报告，不在文档硬写永久覆盖率。

## 事件与演练

```bash
# 无名称：只列出剧本、说明与默认目标
npm run sim -- scenario

# live 正在同一状态目录运行时，执行已选剧本
npm run sim -- scenario fire-drill
npm run sim -- scenario cascade
npm run sim -- scenario ap-restart
npm run sim -- scenario estop
```

- `fire-drill`：全车队安全事件，用于大量活跃消息与导航 `99+` 等极端观察。
- `cascade [deviceId]`：同车多种相关异常，检查单车消息数量及处置。
- `ap-restart [sceneId]`：某场景通信中断，检查成批状态变化。
- `estop [deviceId]`：单车急停演练。

目标与默认时长以 CLI 输出及 [scenarios.ts](../../backend/sim/scenarios.ts) 为准。单事件语法是 `npm run sim -- inject <deviceId> <kind> [minutes]`，合法 kind 见 [vehicle.ts](../../backend/sim/vehicle.ts) 的 `INJECTION_KINDS`。未知设备或非法事件拒绝，不向真实设备下发任何操作；队列由同一 `SIM_STATE_DIR` 的 live 下一轮应用。

## 示范账号

`seed:demo` 经运行中的后端管理 API 创建账号/角色/组，已存在项不重复创建；包含管理员、普通操作员、组授权的 viewer、外发只读、kiosk、未登录/停用/锁定等情况。具体名单与组能力见 [seed-demo.ts](../../backend/scripts/seed-demo.ts)，不要复制固定人数。

`SEED_BASE_URL` 指定目标后端/边缘地址，`ADMIN_USERNAME` / `ADMIN_PASSWORD` 用于管理登录，`SEED_DEMO_PASSWORD` 可覆盖演示密码后缀。示例口令由脚本派生，不在文档写完整值，也不是生产凭据。

`accounts` 只调整脚本认识的示范账号日期、会话和演示登录地址，与人员历史对齐；不改凭据、不改其他账号或初始管理员的个人登录记录。它不是创建账号的替代，也不是生产审计修复工具。

## 常见问题

| 现象                       | 先检查                                                                       |
| -------------------------- | ---------------------------------------------------------------------------- |
| 回填拒绝或退出 3           | checkpoint 与目标库是否匹配；损坏时恢复，不盲目重跑                          |
| 页面有实时设备但无长期历史 | 是否只运行 live、首次窗口是否缩短、MongoDB 是否可用                          |
| broker 连上却无更新        | 后端订阅主题与示范固定主题、发布账号 ACL、是否有另一 publisher 接管          |
| 图表缺一段数据             | live 积压发布边界、保留期、历史采样与设备有意静默，不能先假定随机缺陷        |
| 账号日期全是现在           | seed 后是否对同一库与状态目录执行 accounts                                   |
| coverage 有缺项            | 核对窗口、投运时间、配置与实际缺项；需要极端状态时用剧本，不改成日常高频异常 |
