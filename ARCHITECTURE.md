# 系统架构

NavFleet 是单实例内网的只读车队监控平台。设备上报经过归一化、消息派生和持久化，由 REST 与 WebSocket 提供给 Vue 控制台。**只读指不向设备下发控制指令**；消息处置、账号管理和运行期配置保存是平台侧操作。

## 系统拓扑

```text
设备 / 演示模拟器
  └─ MQTT broker ─ 后端摄入与归一化 ─ 内存设备快照 ─ REST / WebSocket
                       │                  │                    │
                       │                  └─ 消息派生与处置     └─ nginx ─ Vue 控制台
                       └─ MongoDB
                            ├─ device_latest：重启恢复
                            ├─ telemetry_ts：遥测、曲线与回放
                            ├─ telemetry_hourly + telemetry_hourly_runs
                            │    └─ 可信整小时 + 原始边界切片 ─ 可用率 / 电量报表
                            └─ alerts / users / sessions / rbac / audit_log / notify_log

config-runtime/*.json + scene-maps/ ─ 配置注册表 ─ 后端、场景资源与实时快照
消息事件 ─ 外发策略 ─ 配置的外部渠道
定时报表计划 ─ 报表聚合 ─ 邮件
```

实时页面读内存状态，不以数据库查询替代实时推送。MongoDB 存储历史和可恢复状态；数据库中断时实时摄入继续，有界缓冲并不保证无限期无损。无 MongoDB 的开发运行仍有有限的内存遥测和活跃消息，但没有完整持久历史，聚合报表明确返回不可用。

## 模块与边界

| 位置               | 职责                                                                             |
| ------------------ | -------------------------------------------------------------------------------- |
| `packages/shared/` | 领域类型、配置解析器、报码字典、权限与报表等前后端共用纯逻辑                     |
| `backend/src/`     | Express 5、MQTT 摄入、内存状态机、MongoDB、鉴权、外发与定时报表                  |
| `backend/sim/`     | 演示时间线、历史回填、实时发布、覆盖检查与演练                                   |
| `frontend/`        | Vue 3、Pinia、REST/WS 客户端、地图与按需加载的 ECharts；`/wall` 是只读值班入口   |
| `config-runtime/`  | 车队、设备、编队、场景、规则、报码字典、外发与报表计划；地图资源在 `scene-maps/` |
| `deploy/`          | Compose、nginx、Mosquitto、MongoDB 与可选监控/备份；仅后端和前端镜像由项目构建   |
| `e2e/`、`scripts/` | 隔离的端到端测试、开发与部署验证工具                                             |

前端不直连 broker 或 MongoDB。后端与前端只依赖 shared，不互相依赖。Node 版本以根 [package.json](package.json) 的 `engines` 为准。部署是单实例，不引入多租户、水平扩展或 Redis pub-sub。

## 继续阅读

- [数据链路与故障模型](docs/architecture/data-flow.md)：启动、时间与增量、消息生命周期、配置三方合并、断流恢复。
- [存储与查询口径](docs/architecture/storage.md)：集合、TTL、可信小时汇总、原始切片、在线率与采样。
- [设备与客户端接入](docs/reference/integration.md)：MQTT、Cookie/Bearer、业务前缀、WS 与并发契约；字段全集以 OpenAPI 为准。
- [部署指南](deploy/docs/deployment.md)：安装、升级、代理与网络；[配置参考](deploy/docs/config-reference.md)和[备份恢复](deploy/docs/backup-and-restore.md)是运维主题的唯一主文。
- [操作指南](docs/guides/operator-guide.md)、[贡献指南](CONTRIBUTING.md)与[文档索引](docs/index.md)。
