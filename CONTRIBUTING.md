# 贡献指南

NavFleet 是一个只读的实时车队监控平台（MQTT → 归一化 → 内存快照 → MongoDB →
REST/WebSocket → Vue）。范围严格锁定**只读监控**：不做控制下发、不做多租户。

> **「只读」指的是不向车辆下发控制指令。** 运维域的配置落盘是另一回事：报码字典
> 与设备接入向导（车辆 / 编队配置）都经 admin API 校验后写 `config-runtime/*.json`
> 并热重载。写配置文件不等于给车发指令，红线未破。

> **房规**（注释、界面用词、文档写作、前后端写法、包边界、测试、提交）在 [docs/conventions.md](docs/conventions.md)，
> 领域名词在 [docs/glossary.md](docs/glossary.md)，全部文档的索引在 [docs/index.md](docs/index.md)。本文只讲流程。

## 仓库结构（npm workspaces monorepo）

```
navfleet/
├── package.json          # workspace 根：统一脚本 + 预提交钩子
├── packages/shared/      # @navfleet/shared —— 领域类型单一来源（前后端共用）
├── backend/              # navfleet-backend —— Node + TS，Express/ws/mqtt/mongodb
├── frontend/             # navfleet-frontend —— 控制台
├── e2e/                  # Playwright + axe-core（唯一不在 workspaces 里的源码树）
├── config-runtime/       # 运行时配置（车辆/编队/场景/地图资源）
└── deploy/               # Docker Compose + nginx + mosquitto + 运维文档
```

单一根 lockfile（`package-lock.json`）。**不要**在子目录单独 `npm install`；一律在仓库根安装。

**`"*"` 只用于「根 `package.json` 已经钉住版本」的依赖。** workspace 里写 `"*"` 的意思是
「跟着根走」，前提是根真的钉了它 —— 否则 `"*"` 就是字面意思：装最新的那个。
加依赖时按这条自查：
**根没钉的，就在用它的 workspace 里写真实范围。**

**提交 lockfile 前请在 Linux 容器里生成。** 在 macOS（或 Windows）上跑 `npm install` 会把
本机平台的可选依赖写进 lockfile、并漏掉 Linux 的那些（npm#4828），CI 随后在 `npm ci` 阶段就红，
错误信息还指不到原因。所以：

```bash
# 依赖有增删时，在容器里重算 lockfile
docker run --rm -v "$PWD":/w -w /w -u "$(id -u):$(id -g)" \
    -e HOME=/tmp -e npm_config_cache=/tmp/.npm node:22-alpine \
    npm install --package-lock-only --ignore-scripts

# 只改了 engines 之类的镜像字段时，直接手改 lockfile 里对应的 workspace 条目，
# 再用同一个容器验一次即可 —— 让 npm 重算会顺带挪动一批无关的 dev 标记
docker run --rm -v "$PWD":/w -w /w -u "$(id -u):$(id -g)" \
    -e HOME=/tmp -e npm_config_cache=/tmp/.npm node:22-alpine \
    npm ci --ignore-scripts --dry-run
```

dependabot 的 PR 天然满足这一条（它在 Linux 上生成），所以那些 lockfile 直接合入就好，
不要在本机重算。

## 环境要求

- Node.js ≥ 22，npm ≥ 10 —— **Node 20 于 2026-04-30 EOL**，矩阵与 `engines` 已在
  2026-09-08 上调到 22（CI 跑 22 与 24，后者是当前 active LTS）
- 本地全链路还需要一个 MQTT broker（`deploy/` 的 mosquitto 或本机 broker）

## 安装与常用命令（全部在仓库根执行）

```bash
npm install                     # 安装所有 workspace 依赖

npm run lint                    # 所有 workspace + e2e 的 ESLint
npm run format:check            # Prettier 校验
npm run typecheck               # 所有 workspace + e2e 类型检查
npm test                        # 所有 workspace 单测（不带覆盖率门槛）
npm run check                   # 和 CI 一致的全部门禁（见「提 PR 前自检」）
npm run format                  # 按 Prettier 改写（行宽 100，配置在根 .prettierrc.json）
npm run build                   # shared → backend → console
npm run check:map-contrast      # 地图栅格/比例尺的对比度门禁（画在 canvas 上，逃出无障碍审计）
npm run check:deploy            # 部署接线：nginx 上游 / 叠加文件 / 镜像钉版 / .env.example 齐全

npm run e2e                     # Playwright 端到端（自动拉起 backend + 控制台 vite，
                                # 无需 MongoDB / MQTT；首次先 npx playwright install chromium）

npm run dev:backend             # 后端 dev（tsx watch）
npm run dev:frontend            # 控制台 dev（vite，:7070）
npm run sim -- live             # 演示车队实时上报（需本机 broker；先 catchup 才有历史）
npm run screenshots             # 逐页截图到 docs/screenshots/（独立 Playwright 配置，不进 CI）
NAVFLEET_SCREENSHOT_DIR=/tmp/navfleet-shots npm run screenshots  # 输出到单独目录
```

一键起前后端用 `scripts/dev.sh`。Docker 整栈启动与验收用 `scripts/verify-stack.sh`，
中文用法可通过 `scripts/verify-stack.sh --help` 查看；启动模式和重复执行策略见
[部署指南](deploy/docs/deployment.md#启动模式与重复执行)。

**`npm test` 不等于 CI**：它不带覆盖率门槛，也不跑部署接线等检查。交 PR 前跑 `npm run check`。

`npm run e2e` 使用独立端口 3199（后端）与 5298（控制台 vite dev），并且**始终自己拉起服务**、
不复用已有进程——因为每次运行的登录口令是临时生成的，只有它自己启动的后端才认。所以可以和本地
开发服务（3000/7070）同时跑。端口被占时用 `E2E_BACKEND_PORT` / `E2E_FRONTEND_PORT` 覆盖。

针对单个 workspace：`npm run <script> -w <name>`，名字是 `navfleet-backend` /
`navfleet-frontend` / `@navfleet/shared`。

## 分支与提交

- 每个任务开独立分支：`<type>/<kebab-slug>`（如 `feat/notify-digest`、`fix/kiosk-session`）。
- 提交信息用 **Conventional Commits**，type、scope 与摘要写法见 [docs/conventions.md §10](docs/conventions.md#10-提交)。
  发布与 CHANGELOG 依赖这套前缀自动生成，摘要会原样进入 CHANGELOG。
- 直接推送 `main` 被禁止；通过 PR 合并，CI 全绿方可合入。

## 预提交钩子

`husky` + `lint-staged`：提交时对暂存文件跑 `prettier --write`。完整门禁（lint/typecheck/test/build）在 CI 上强制。

## 提 PR 前自检

```bash
npm run check        # 与 CI 同一组门禁：lint、format:check、typecheck、check:map-contrast、
                     # check:deploy、check:markers、各 workspace 的 test:coverage、build
npm run e2e          # 涉及界面或接口时再跑；也可以用 npm run check:all 一次跑完
```

`npm run check:static` 只跑不需要执行测试的那部分，适合改完先过一遍。

涉及运行时/部署行为的改动请本地或容器验证，并在必要时更新 `ROADMAP.md` 与相关文档。

## 共享类型

跨前后端的数据契约只在 `packages/shared/src/index.ts` 定义一次；前后端通过
`import type { … } from "@navfleet/shared"` 引用（纯类型导入，编译期擦除，不进运行时产物）。
改数据模型时改这里一处即可。

## 版本与发布

版本由 **release-please** 从约定式提交推导：合并到 `main` 后它会开一个 release PR，合并
该 PR 即打 tag、生成 `CHANGELOG.md` 条目、并触发 GHCR 镜像发布。

需要指定版本号时（例如从 0.x 进入 1.0.0），在任意一个进入本次发布范围的提交里加脚注：

```text
Release-As: 1.0.0
```

release-please 只管理**根** `package.json` 的版本。各 workspace 都是 `private: true`、从不发布到 npm，
也不写 `version` 字段（`backend/test/release-version.test.ts` 会拦），版本只有根这一个来源。

发布出去的镜像是 `navfleet-backend` 与 `navfleet-frontend` 两个，回滚到已发布版本见
[deploy/docs/deployment.md](deploy/docs/deployment.md#96-控制台回滚)。
