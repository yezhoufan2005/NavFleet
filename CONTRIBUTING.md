# 贡献指南

NavFleet 的范围是**只读监控、单实例内网**。消息处置和运维配置写盘不等于向设备下发控制指令。

开始前阅读[开发规范](docs/development/conventions.md)、[术语表](docs/reference/glossary.md)与[系统架构](ARCHITECTURE.md)。按任务找文档见[索引](docs/index.md)，测试分层与隔离规则见[测试指南](docs/development/testing.md)。

## 环境与安装

Node 版本以根 [package.json](package.json) 的 `engines` 为准，最低允许版本为 22.13.0；CI 矩阵以 [.github/workflows/ci.yml](.github/workflows/ci.yml) 为准，不把「当前 LTS」写成永久约束。

仓库使用 npm workspaces 与唯一根 `package-lock.json`。所有命令在仓库根执行，不在子目录另行安装。

```bash
npm ci
npm run dev:backend
npm run dev:frontend
```

后两条分别在终端启动后端和控制台；一键开发流程见 `scripts/dev.sh --help`。需要历史和实时演示时读[模拟器指南](docs/guides/simulator.md)。开发版可以不连接 MongoDB，但只有有限内存历史，不能用来验收持久化报表。完整部署读[部署指南](deploy/docs/deployment.md)，不另维护一套 Compose 命令。

## 常用验证

```bash
npm run lint
npm run format:check
npm run typecheck
npm test
npm run test:coverage
npm run build
npm run check
npm run e2e
```

- **交 PR 前运行 `npm run check`**：静态检查、覆盖率门禁和构建，与 CI 同组要求。`npm test` 不带覆盖率门槛，也不等于 CI。
- 涉及界面或接口再运行 `npm run e2e`；`npm run check:all` 串行执行两者。
- E2E 自起隔离服务、不复用开发进程，覆盖普通只读账号、按能力授权的账号和 kiosk。详细端口、种子与故障定位见[测试指南](docs/development/testing.md)。
- 只格式化改动文件，避免 `npm run format` 顺带改写无关文档和快照。定向命令示例：`npx prettier --write docs/guides/operator-guide.md`。
- 针对 workspace：`npm run <script> -w @navfleet/shared`、`-w navfleet-backend` 或 `-w navfleet-frontend`。
- 整栈验收与数据卷边界见[测试指南](docs/development/testing.md#整栈与人工走查)。界面人工走查仅在负责人要求时进行，视觉与版式改动先确认方案。

## 包边界与契约

- `packages/shared/src/` 是跨端领域类型与纯逻辑的单一来源，不是只有 `index.ts`：配置 schema 在 `fleetConfig.ts`、`sceneConfig.ts`、`alertRules.ts`、`notify.ts`、`reports.ts`，报码字典和权限分别在 `reportCodes.ts`、`rbac.ts`。
- 类型通过 `import type { … } from "@navfleet/shared"` 引入，编译期擦除；解析器、枚举、规则和 helper 用普通 import，它们是运行时逻辑，不能误写成纯类型导入。
- shared 无运行时依赖，直接导出 TypeScript 源码；后端构建与前端打包处理实际使用的 shared 函数。根构建脚本按 shared（若有 build）→ 后端 → 前端执行，不假设 shared 有独立构建产物。
- 修改 REST 路由或字段时同步 `backend/src/validation.ts` 和 `backend/src/openapi.ts`；修改 WS 契约同步 shared 与消费者。并发与缺省语义见[接入参考](docs/reference/integration.md)。
- 环境变量及运行期配置只在[配置参考](deploy/docs/config-reference.md)讲全集；新变量同步 schema、示例和参考，不在贡献指南复制默认值表。

## 依赖变更

workspace 中的 `"*"` 仅用于根 manifest 已固定版本的依赖；根未固定的依赖，在使用它的 workspace 写真实版本范围。

有依赖增删时，**在 Linux 容器生成 lockfile**，不在 macOS 上执行 `npm install`。以下命令从仓库根运行，镜像版本与项目允许的 Node 范围保持一致。

```bash
docker run --rm -v "$PWD":/w -w /w -u "$(id -u):$(id -g)" \
  -e HOME=/tmp -e npm_config_cache=/tmp/.npm node:22-alpine \
  npm install --package-lock-only --ignore-scripts
```

只调整 `engines` 等镜像字段时，更新 lockfile 的对应 workspace 条目后可在同一容器执行 `npm ci --ignore-scripts --dry-run` 验证，避免无关重算。Dependabot 的 lockfile 在 Linux 生成，不要在本机再生成一遍。

## 分支、PR 与发版

1. 每个任务一个分支，如 `feat/notify-digest`、`fix/kiosk-session`；不要直接向 `main` 推送。
2. 提交遵循[规范 §10](docs/development/conventions.md#10-提交)，摘要写用户能感知的效果。安全缺陷未修复前不在公开 PR、issue 或路线图写利用细节，见[安全政策](SECURITY.md)。
3. 本地自检与 CI 全绿后按项目流程以 `--no-ff` 合入 `main`，合并后删除任务分支。提交时 `husky` + `lint-staged` 仅对暂存文件跑 Prettier，不能替代完整自检。
4. release-please 管理根版本与 `CHANGELOG.md`，workspace 私有且不单独发 npm 版本。release PR 与发版由负责人操作，不手工重写自动历史。

发布构建的是 `navfleet-backend` 与 `navfleet-frontend` 两个镜像；需要指定版本时在发布范围的提交脚注写 `Release-As: <版本>`。签名镜像与回滚流程见[部署指南](deploy/docs/deployment.md)。
