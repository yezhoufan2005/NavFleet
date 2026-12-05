# 文档索引

按读者要完成的任务进入，不必从架构长文开始。第一次了解项目读 [README](../README.md)，理解名词查[术语表](reference/glossary.md)。文档组织参考 [Diátaxis](https://diataxis.fr/) 的学习、操作、参考与解释分工，以及 [Grafana 文档](https://grafana.com/docs/grafana/latest/)按使用、管理与接入导航的方式；只采用适合单实例内网监控的主题。

## 使用与演示

| 要做什么                                       | 文档                                 |
| ---------------------------------------------- | ------------------------------------ |
| 值班观察、设备定位、消息处置、历史查询与导出   | [操作指南](guides/operator-guide.md) |
| 理解示范数据、回填、实时发布、账号、覆盖与演练 | [模拟器指南](guides/simulator.md)    |
| 了解当前方向、搁置项与非目标                   | [路线图](../ROADMAP.md)              |
| 查某个版本的变化                               | [发布历史](../CHANGELOG.md)          |

## 接入与参考

| 要做什么                                          | 文档                                           |
| ------------------------------------------------- | ---------------------------------------------- |
| 接入 MQTT、REST 或 WS，处理时间、增量、并发与错误 | [接入参考](reference/integration.md)           |
| 查领域词与代码对应                                | [术语表](reference/glossary.md)                |
| 查环境变量、运行期 JSON、缺省与校验               | [配置参考](../deploy/docs/config-reference.md) |
| 报告漏洞或理解安全边界                            | [安全政策](../SECURITY.md)                     |
| 了解无障碍目标及检查边界                          | [无障碍入口](../ACCESSIBILITY.md)              |

运行中的逐字段 API 契约在登录后的 `/openapi.json` 与 `/docs`；源码为 `backend/src/openapi.ts`，这里不另维护字段全集。

## 运维操作

| 要做什么                              | 文档                                             |
| ------------------------------------- | ------------------------------------------------ |
| 安装、升级、代理、TLS、监控与启动模式 | [部署指南](../deploy/docs/deployment.md)         |
| 配置进程、车队和外发渠道              | [配置参考](../deploy/docs/config-reference.md)   |
| 备份、恢复及恢复演练                  | [备份恢复](../deploy/docs/backup-and-restore.md) |
| 连接、代理、启动与数据异常排查        | [排障指南](../deploy/docs/troubleshooting.md)    |

`deploy/docs/` 随部署目录交付，所以运维主题的主文放在那里；操作指南只讲控制台任务，不重复环境变量表和安装命令。

## 理解系统

| 要理解什么                                | 文档                                      |
| ----------------------------------------- | ----------------------------------------- |
| 系统拓扑、模块与产品边界                  | [架构总览](../ARCHITECTURE.md)            |
| 启动、摄入、消息生命周期、故障与配置合并  | [数据链路](architecture/data-flow.md)     |
| 集合、TTL、报表可信范围、在线率与历史采样 | [存储与查询口径](architecture/storage.md) |

## 开发与设计

| 要做什么                                | 文档                                                         |
| --------------------------------------- | ------------------------------------------------------------ |
| 安装依赖、提交 PR、改契约与发版         | [贡献指南](../CONTRIBUTING.md)                               |
| 查代码、注释、文案、包边界与提交房规    | [开发规范](development/conventions.md)                       |
| 选择测试层、隔离 fixtures、定位门禁失败 | [测试指南](development/testing.md)                           |
| 修改令牌、组件组合或检查对比度          | [设计系统](design/design-system.md)                          |
| 理解导航、布局和已确认的界面例外        | [界面决定](design/ux-decisions.md)                           |
| 人工判定 axe 未能自动决定的项           | [incomplete 复核](design/accessibility-incomplete-review.md) |

只有此处承担全库导航，不添加嵌套 README 或失效路径兼容空壳。文档工具保留在 `docs/tools/`；生成页是工具产物，不是另一份手工维护的规范。
