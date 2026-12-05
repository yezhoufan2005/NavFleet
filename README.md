<div align="center">

# NavFleet

**智能车队监控平台**

只读实时监控 · MQTT 接入 · MongoDB 历史 · Vue 控制台

[![CI](https://github.com/yezhoufan2005/NavFleet/actions/workflows/ci.yml/badge.svg)](https://github.com/yezhoufan2005/NavFleet/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/yezhoufan2005/NavFleet?sort=semver)](https://github.com/yezhoufan2005/NavFleet/releases)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

</div>

NavFleet 面向 AGV、巡检车和无人搬运车等设备，把 MQTT 遥测转换为统一快照，保存历史数据，并通过 REST API、WebSocket 和 Vue 控制台提供实时监控、消息处置、地图、回放、报表和运维配置。

项目有两条范围红线：

- **只读监控**：平台不向设备下发控制指令。管理员写入 `config-runtime/*.json` 属于运维配置。
- **单实例内网**：面向一台主机的 Docker Compose 部署，不做多租户、水平扩展或 Redis pub-sub。

## 能力概览

- MQTT 遥测和在线状态接入，支持可选 TLS、主题模板、snake_case / camelCase 兼容和输入校验。
- 设备状态、报码和消息规则归一化，维护实时车队快照。
- 消息分为告警、预警、提示三个级别；人员处置分为待处理、处理中、已忽略，并使用乐观锁避免并发覆盖。
- GPS、栅格底图、点云和 Lanelet2 路网展示。
- 历史遥测、曲线、设备回放、可用率、电量和消息统计报表，支持 CSV 导出。
- kiosk 大屏值班模式 `/wall`。
- 用户、角色、用户组、能力门禁、会话管理和审计日志。
- 设备/编队、场景、报码字典、消息规则、外发和定时报表运行期配置。
- Prometheus 指标、Alertmanager 规则、Docker Compose、备份恢复和签名镜像发布。

## 界面预览

截图位于 [`docs/screenshots/`](docs/screenshots/)，由独立 Playwright 截图配置生成。截图用于展示页面结构，实际设备数量和消息内容以 `config-runtime/` 与模拟器为准。

<table>
  <tr>
    <td width="50%"><img src="docs/screenshots/overview-light.png" alt="总览浅色主题" width="100%"></td>
    <td width="50%"><img src="docs/screenshots/overview-dark.png" alt="总览深色主题" width="100%"></td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/screenshots/devices-list.png" alt="设备列表" width="100%"></td>
    <td width="50%"><img src="docs/screenshots/devices-map.png" alt="设备地图" width="100%"></td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/screenshots/reports.png" alt="报表" width="100%"></td>
    <td width="50%"><img src="docs/screenshots/system-notify.png" alt="系统外发" width="100%"></td>
  </tr>
</table>

## 快速开始

### 环境要求

- Node.js 满足根 `package.json` 的 `engines`，CI 验证 Node 22 与 24。
- npm 10 或更高版本。
- Docker Engine 与 Docker Compose v2（使用容器部署时）。
- 本地开发实时模拟需要 MQTT Broker；报表、审计和会话功能需要 MongoDB。

仓库使用 npm workspaces，只有根目录一个 lockfile。所有 npm 命令都从仓库根目录执行。

### Docker 部署

```bash
cp deploy/.env.example deploy/.env
```

编辑 `deploy/.env`，至少设置以下凭据。不要沿用示例值，也不要把真实值提交到仓库：

```dotenv
MQTT_SUBSCRIBER_PASSWORD=<backend subscriber password>
MQTT_PUBLISHER_PASSWORD=<device publisher password>
JWT_SECRET=<random secret>
ADMIN_PASSWORD=<initial administrator password>
```

启动基础栈：

```bash
docker compose --env-file deploy/.env \
  -f deploy/docker-compose.yml \
  up -d --build
```

打开 <http://127.0.0.1:8080>，使用 `ADMIN_USERNAME` 和 `ADMIN_PASSWORD` 登录。TLS、监控、备份和演示数据通过 compose overlay 启用，详见 [部署说明](deploy/docs/deployment.md)。

停止服务但保留数据卷：

```bash
docker compose --env-file deploy/.env \
  -f deploy/docker-compose.yml \
  down --remove-orphans
```

删除数据卷的操作不可逆，执行前必须确认目标和数据备份。

### 本地开发

```bash
npm ci
scripts/dev.sh
```

常用命令：

```bash
npm run dev:backend
npm run dev:frontend
npm run sim -- live
npm run seed:demo
```

高德地图变量属于前端构建期变量，放在 `frontend/.env`：

```dotenv
VITE_AMAP_KEY=<browser key>
VITE_AMAP_SECURITY_JS_CODE=<security code>
```

缺少变量时 GPS 地图显示未配置提示，其余控制台功能仍可使用。

## 路由与接口

控制台使用 web history 路由，页面按“此刻、最近、某段时间”的操作任务组织：

- 总览：`/`
- 设备与详情：`/devices`、`/devices/:deviceId`
- 消息与历史：`/alerts`、`/alerts/history`、`/alerts/rules`
- 报表：`/reports`、`/reports/schedules`
- 用户：`/access`、`/access/roles`、`/access/groups`
- 部署：`/deploy`、`/deploy/formations`、`/deploy/scenes`、`/deploy/codebook`
- 系统：`/system`、`/system/audit`、`/system/notify`
- 个人中心：`/profile`
- 大屏：`/wall`

业务 API 同时提供 `/api/v1` 和兼容前缀 `/api`。认证路径固定为 `/api/auth`，浏览器使用 HttpOnly Cookie 会话，REST 也接受 access token 的 Bearer 头。机器可读接口契约见登录后的 `/openapi.json`，浏览器文档见 `/docs`。

主要实时接口：

- `GET /api/v1/fleet/snapshot`
- `GET /api/v1/devices/:deviceId/history`
- `GET /api/v1/alerts`
- `GET /api/v1/alerts/dispositions`
- `POST /api/v1/alerts/claim`
- `POST /api/v1/alerts/release`
- `POST /api/v1/alerts/ignore`
- `POST /api/v1/alerts/unignore`
- `GET /api/v1/reports/availability`
- `GET /api/v1/reports/alerts`

WebSocket 路径是 `/ws`，服务端推送 `fleet.snapshot`、`fleet.delta`、`alert.created`、`alert.cleared`、`alert.disposition`、`device.online` 和 `device.offline`。

## 演示数据

运行期配置和地图资源在 [`config-runtime/`](config-runtime/)。模拟器在 `backend/sim/`，支持：

```bash
npm run sim -- catchup
npm run sim -- live
npm run sim -- scenario
npm run sim -- coverage
```

模拟数据按设备、场景和任务循环生成，消息和遥测保持因果关系。日常模拟覆盖率低是正常运营形态；验收需要的固定全覆盖数据使用独立演练流程。

## 项目结构

```text
NavFleet/
├── backend/          # Express、MQTT、WebSocket、MongoDB、配置热加载和模拟器
├── frontend/         # Vue 控制台与 /wall 大屏
├── packages/shared/  # 前后端共享类型、契约和纯逻辑
├── e2e/              # Playwright + axe-core
├── config-runtime/   # 运行期 JSON 配置和地图资源
├── deploy/           # Compose、Nginx、Mosquitto、监控和运维文档
├── docs/             # 使用指南、接入参考、架构、开发与设计文档
└── scripts/          # 开发、smoke、整栈验收和检查脚本
```

系统架构、数据链路、MongoDB 集合和模块职责见 [ARCHITECTURE.md](ARCHITECTURE.md)。

## 开发与验证

提交前至少运行：

```bash
npm run check
```

`npm run check` 包含 lint、格式、类型检查、地图对比度、部署接线、文档链接、生成标记、各 workspace coverage 和构建。涉及接口、实时链路或界面时再运行：

```bash
npm run e2e
```

本地 E2E 会自动复用已安装 Chrome；CI 使用固定的 Playwright Chromium。完整整栈验收使用：

```bash
scripts/verify-stack.sh
```

界面走查、`verify-stack.sh --purge`、数据卷清理和视觉方案按 [CONTRIBUTING.md](CONTRIBUTING.md) 与项目规范执行。

## 文档

| 文档                                                                   | 用途                               |
| ---------------------------------------------------------------------- | ---------------------------------- |
| [文档索引](docs/index.md)                                              | 全部主题文档入口                   |
| [ARCHITECTURE.md](ARCHITECTURE.md)                                     | 架构、数据流、存储、API 和实时事件 |
| [CONTRIBUTING.md](CONTRIBUTING.md)                                     | 环境、命令、分支、提交和发布流程   |
| [docs/development/conventions.md](docs/development/conventions.md)     | 代码、注释、文案、测试和包边界规范 |
| [docs/reference/glossary.md](docs/reference/glossary.md)               | 领域术语和代码对应                 |
| [docs/design/design-system.md](docs/design/design-system.md)           | 设计 token、主题和对比度约束       |
| [docs/design/ux-decisions.md](docs/design/ux-decisions.md)             | 导航、页面组织和交互设计理由       |
| [ACCESSIBILITY.md](ACCESSIBILITY.md)                                   | 无障碍目标和自动检查入口           |
| [SECURITY.md](SECURITY.md)                                             | 安全报告方式和部署基线             |
| [deploy/docs/deployment.md](deploy/docs/deployment.md)                 | 部署、升级、TLS、监控和回滚        |
| [deploy/docs/config-reference.md](deploy/docs/config-reference.md)     | 环境变量和运行期配置字段           |
| [deploy/docs/backup-and-restore.md](deploy/docs/backup-and-restore.md) | 备份、恢复和恢复演练               |
| [CHANGELOG.md](CHANGELOG.md)                                           | 已发布版本变更                     |
| [ROADMAP.md](ROADMAP.md)                                               | 当前方向、计划和明确不做的范围     |

## 发布

版本号来自根 `package.json`。release-please 根据 Conventional Commits 生成 release PR、CHANGELOG 和 GHCR 镜像。正式 release PR 和发布由维护者手动批准。

## 许可

[MIT](LICENSE)
