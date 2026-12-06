# MongoDB 备份与恢复

这是数据库与运行配置备份、真实恢复、隔离演练的唯一操作指南。部署入口见 [部署说明](deployment.md)，变量来源见 [配置参考](config-reference.md#104-可选叠加文件)。下述命令是操作说明，不代表已经执行演练。

## 备份范围与前提

数据库名由 `MONGO_DB_NAME` 决定（默认 `fleet_monitor`）。遥测、汇总、最新设备、消息、外发记录、用户/会话、RBAC、审计及迁移版本在 MongoDB；八份 JSON 与 `scene-maps/` 在 `CONFIG_RUNTIME_HOST_PATH`。**数据库归档与配置包必须成对保存**。配置包排除 `.last-good/`；部署私有环境、TLS 私钥、镜像版本/摘要与模拟器 checkpoint 不在这对归档中，按独立私有资产策略保存。恢复演示连续时间线还须保留配套 `sim-state`，不能用数据库备份冒充模拟器状态备份。

使用 [docker-compose.yml](../docker-compose.yml) 部署且 mongo 服务运行，脚本通过容器内 `mongodump` / `mongorestore`，宿主无需安装 Mongo 工具。脚本读取私有 `deploy/.env`，只应在可信运维环境使用，不回显实际凭据。凭据以环境传入容器不等于对 Docker 管理员不可见，也不承诺容器内进程参数完全没有凭据。

备份/恢复/演练脚本自动查找运行的 Compose 项目；直接 Compose 默认可能是 `deploy`，`verify-stack.sh` 默认是 `navfleet`。多个项目同时运行时必须明确 `NAVFLEET_PROJECT`，拒绝猜目标。所有手动 Compose 命令同样带 `-p <实际项目名>` 和实际叠加组合。

在线 `mongodump` 与配置打包并非跨存储事务，也不是 replica-set oplog 一致性备份；时间戳配对只表达一次操作，不证明瞬时一致。需要严格切点时，安排维护窗口，停止模拟器和其他数据库/配置写入方、停止 backend，再备份。保持 mongo 运行，不用清卷取得「一致性」。

## 备份

### 自动备份

```bash
docker compose --env-file deploy/.env -p navfleet \
  -f deploy/docker-compose.yml -f deploy/docker-compose.backup.yml up -d
```

`mongo-backup` 只加入 data 网段，读取运行配置只读挂载，启动立即备份，然后按 `BACKUP_INTERVAL_SECONDS`（默认 86400）间隔重复。归档目录取 `BACKUP_HOST_PATH`（默认 `./backups`，相对 deploy），保留默认 14 天，只按自身数据库名前缀清理 `.gz` 与 `.config.tgz` 文件。不要在此目录放同命名模式的非备份文件。

自动循环直接写正式文件，失败删除该次文件并记日志；**它不像手动脚本先写 `.partial` 再 rename**，不要在进行中的备份上做演练/外传。数据库备份与配置打包分别执行，某一半失败时另一半可能存在，监控须检查完整配对和错误日志。

### 手动归档

```bash
NAVFLEET_PROJECT=navfleet deploy/tools/mongo-backup.sh
NAVFLEET_PROJECT=navfleet deploy/tools/mongo-backup.sh /data/navfleet-backups
```

输出 `${MONGO_DB_NAME}-YYYYMMDD-HHMMSS.gz` 与相同时间戳的 `.config.tgz`，时间戳为 UTC。手动脚本先写 `.partial`，成功后改名；配置目录不存在时只警告，数据库备份可成功但不是完整恢复材料。默认目录与自动备份/演练同源，显式输出目录会覆盖默认。

未使用备份容器时可把手动脚本接宿主定时任务；同一环境不要重复启用两套定时器。归档完成并确认配对后再复制到异机/受控对象存储，限制访问，记录校验和、版本及备份时间。保留期按容量与恢复目标制定，不把「最近 14 份」与自动循环的「14 天」混为一谈。

## 恢复

**破坏性操作：`mongo-restore.sh` 使用 `--drop`，删除归档涉及的同名集合后导入，不会自动删除归档没有的其他集合。必须先确认项目、数据库、归档版本和维护窗口；真实恢复不得当作演练。**

推荐顺序如下。

1. 保存当前环境的回退备份，验证待恢复归档及同时间戳配置包，确认后端与数据库版本兼容。
2. 停止 backend、sim（若启用）、备份循环及其他写入者。MongoDB 保持运行；停止 MQTT 接入不会清除已在库中的数据。
3. 将配置包解压到一个**新的空目录**，核对八份 JSON/地图文件及权限。不要直接覆盖原目录留下新配置、旧地图或 `.last-good/` 混用；保留原目录供回退。
4. 明确目标后运行真实恢复脚本；检查退出码和日志，不能只看结束提示。
5. 把私有 `CONFIG_RUNTIME_HOST_PATH` 指向恢复目录，重新创建 backend（以及使用配置的其他服务），加载匹配版本，核对 readiness 和业务数据；确认后再恢复写入者。

以下以 `navfleet` 项目及 `/srv/navfleet/config-restored` 为示例；替换为现场真实值。新配置目标须预先确认是空目录，命令不会帮你判断业务目标。

```bash
# 按实际叠加组合停止写入方，基础栈至少停止 backend
docker compose --env-file deploy/.env -p navfleet -f deploy/docker-compose.yml stop backend

# 已确认的空目标目录；归档应来自可信备份源
mkdir -p /srv/navfleet/config-restored
tar -xzf /data/navfleet-backups/fleet_monitor-YYYYMMDD-HHMMSS.config.tgz \
  -C /srv/navfleet/config-restored

NAVFLEET_PROJECT=navfleet deploy/tools/mongo-restore.sh \
  /data/navfleet-backups/fleet_monitor-YYYYMMDD-HHMMSS.gz
```

脚本交互要求输入 yes；`--yes` 只供已经完成目标确认的自动化，不跳过维护窗口。设置新挂载目录并按现场 uid 1000 权限策略处理后启动，容器内目录仍保持 `/runtime-config`。恢复不是给现有运行进程做热补数据，须重建内存快照。

### 版本对应

`schema_migrations` 记录库结构版本。新备份恢复到旧后端可能被拒绝启动；换用能识别该版本的镜像，或使用升级前备份，不强改迁移标记。旧备份交给新后端会按需迁移，但仍须在隔离环境验证；不能把「自动迁移」写成任意旧备份无条件兼容。MongoDB 自身跨大版本兼容性另按官方升级/恢复流程确认，不能直接降级原卷。

## 恢复演练

```bash
NAVFLEET_PROJECT=navfleet deploy/tools/restore-drill.sh
NAVFLEET_PROJECT=navfleet deploy/tools/restore-drill.sh /data/navfleet-backups/archive.gz
```

演练用 `--nsFrom/--nsTo` 把归档恢复到 `${MONGO_DB_NAME}_restore_drill` 临时库，先清理该临时库，退出再删除；**不写生产库，但会删除同名演练库**，确认它没有其他用途。自动选择默认目录最新 `.gz`，不保证最新文件已经完成，勿与自动备份并发选取。

返回 0 的条件是：

- `mongorestore` 成功；解析到的失败文档数不为正。
- 至少恢复一个非系统集合，所有集合合计至少一条文档。
- 同时间戳配置包若存在，可被 `tar` 读取；不存在只警告。

空集合正常，例如从未使用外发的 `notify_log`，或当前没有会话。输出的 `restored` / `live` 数量仅供人核对，**既不要求相等，也不证明数据内容一致**；在线库会继续增长、TTL 会删除数据，不能以数量相等作为演练通过标准。缺配置包仍返回成功时，只能证明数据库归档可恢复，不是整项目可恢复。

演练只覆盖归档读取和数据库导入，不启动恢复后的 backend、不验证 JSON schema/地图配准/登录会话，也不验证外部通知投递。完整恢复验收应在独立部署中额外检查：匹配版本可启动、readiness 未 degraded、配置无回退、设备与场景关联正常、历史/消息/报表窗口符合备份切点、账号/RBAC 与预期一致。不要要求所有集合非空、不要与继续运行的生产库做实时全量相等断言。

## 集合与 TTL

索引和集合由 [persistence.ts](../../backend/src/persistence.ts) 创建，TTL 由 [migrations/ttl.ts](../../backend/src/migrations/ttl.ts) 对账。详情与报表数据口径见 [存储说明](../../docs/architecture/storage.md)。

| 集合                    | 关键策略                                                                              | 用途/空集合说明                             |
| ----------------------- | ------------------------------------------------------------------------------------- | ------------------------------------------- |
| `telemetry_ts`          | 时序 `ts` / `meta`，设备+时间索引；`TELEMETRY_RETENTION_SECONDS`，默认 30 天          | 原始历史，可能无接入数据                    |
| `telemetry_hourly`      | 设备+小时索引、小时 TTL；`TELEMETRY_ROLLUP_RETENTION_SECONDS`，默认 180 天            | 可信小时汇总                                |
| `telemetry_hourly_runs` | 与小时汇总同保留期                                                                    | 完整性/运行标记，不能单凭汇总行存在就称可信 |
| `device_latest`         | `deviceId` 唯一、stamp 索引                                                           | 最新快照，无上报可为空                      |
| `alerts`                | 设备/级别/活跃/首次出现索引；`lastSeenAt` TTL，`ALERTS_RETENTION_SECONDS` 默认 180 天 | 三档业务消息                                |
| `notify_log`            | 设备/渠道/状态/时间索引；expireAt TTL，消息同保留期                                   | 未发送可为空，历史模拟记录非真实网络证明    |
| `users`                 | username 唯一                                                                         | 账号，恢复后须核对可登录管理员              |
| `sessions`              | sessionId 唯一；expiresAt TTL=0                                                       | 自身会话到期，无活跃会话可为空              |
| `rbac`                  | `_id: state` 文档                                                                     | 自定义角色与用户组                          |
| `audit_log`             | actor/action/ts 索引；`AUDIT_RETENTION_SECONDS` 默认 365 天                           | 审计                                        |
| `schema_migrations`     | 迁移版本记录                                                                          | 应用结构版本，不手改绕过兼容检查            |

保留期调整后连接时执行 TTL 对账，已建库也生效。调大不恢复已过期数据，调小会使更多数据被异步清理；先评估容量与恢复目标。小时汇总保留更久不等于原始轨迹更久，报表可信范围与原始边界切片须按存储口径判断。
