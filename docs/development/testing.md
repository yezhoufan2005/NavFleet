# 测试指南

本文回答选哪一层验证、如何隔离数据和如何定位失败。贡献与安装见[贡献指南](../../CONTRIBUTING.md)，行为断言要求见[开发规范](conventions.md#8-测试)。命令全部在仓库根执行，先 `npm ci`。

## 分层选择

| 层                       | 覆盖什么                                                              | 不覆盖什么                                          |
| ------------------------ | --------------------------------------------------------------------- | --------------------------------------------------- |
| shared 单测              | 配置解析器、规则、报码、权限、CSV、报表纯逻辑与几何                   | DOM、网络、数据库运行状态                           |
| backend 单测与 HTTP 集成 | 摄入、状态机、写路由能力/归属、乐观锁、持久层分支、聚合管道、外发重试 | 真实 Compose、数据库镜像与 broker 接线              |
| frontend 单测            | 纯 builder、视图/组合式、慢响应竞态、表单、地图数学、令牌与布局契约   | 实际字体、真实画布和浏览器交互                      |
| E2E                      | 真实后端与 Vite、登录/角色工作路径、WS、表格、曲线、回放、axe         | 真实 MongoDB/MQTT、高德 SDK、生产 TLS、完整历史报表 |
| 整栈验收                 | 构建镜像、代理、数据库/broker、回填、恢复与运维接线                   | 自动证明所有真实用户需求或辅助技术可用              |

改数据口径首先补纯逻辑与持久层分支测试；改交互补前端与 E2E；改部署行为再做整栈验收。不要用 E2E 的内存种子证明 MongoDB 报表或 MQTT TLS 正确。

## 根门禁

```bash
npm run check:static
npm run test:coverage
npm run build
npm run check
npm run e2e
# 需要一次串行执行全部时
npm run check:all
```

`npm run check` 包含静态检查、workspace 覆盖率与构建；`npm test` 只跑普通 workspace 单测，不带覆盖率门槛。静态部分包括 ESLint、Prettier、类型、地图对比度、部署接线、生成标记与文档链接检查，脚本组成以根 [package.json](../../package.json) 为准。

CI 将静态/部署、backend/shared、frontend 与 E2E 分配到对应 job，Node 矩阵与 E2E 分片清单以 [.github/workflows/ci.yml](../../.github/workflows/ci.yml) 和 `e2e/shards/` 为准。根命令是本地统一入口，不用固定 job 数描述能力。

文档链接检查负责 repo 内目标与标题锚点，不能只验文件存在；外部链接不依赖实时联网验收。负责人管理的 screenshots/image 引用不属于该检查的本批完整性证明。

## 定向执行

```bash
npm run test -w @navfleet/shared -- test/alertDisposition.test.ts
npm run test -w navfleet-backend -- test/telemetry-rollup.test.ts
npm run test -w navfleet-frontend -- test/charts.test.ts
npx playwright test -c e2e --project=frontend role-workflows.spec.ts
```

定向测试便于定位，但不能代替交付前完整门禁。Prettier 只处理改动文件，示例：`npx prettier --check docs/architecture/storage.md`；不要为小改动整库格式化。

## 单测环境与 fixtures

- shared 为 Node 环境，配置在 `packages/shared/vitest.config.mts`；backend 为 Node，配置在 `backend/vitest.config.ts`；frontend 为 jsdom，配置在 `frontend/vitest.config.ts`。
- shared 常用数据在 `packages/shared/test/fixtures.ts`；backend 的 app/持久层测试入口在 `backend/test/helpers/testApp.ts`，领域 fixture 在 `fixtures.ts`；前端现有 helper 在 `frontend/test/helpers/`。优先复用已有构造器，不新造另一套对象形状。
- 摄入/离线/消除的时间用注入 clock 或假时钟，防抖、退避用 fake timer，不靠真实 sleep 等阈值。全局 stub、timer、监听器与组件卸载在每个用例后恢复。
- 持久层必须覆盖 Mongo 路径和无库 fallback，不能因为内存分支容易跑就完全 mock 掉数据库侧行为；聚合 builder 断言时区、首尾、迟到失效、真实采样和 sum/count 合并。
- 请求/筛选竞态通过可控制的慢响应验证：新查询必须拥有自己的结果，卸载后的回调不能更新状态。不能用存在性断言或纯快照代替行为。

各 workspace 覆盖率门槛以对应 Vitest 配置为准，不在文档复制一次测量当作当前覆盖率。门槛只升不降；换度量工具时说明可比性与重新标定，不能因失败降低要求或增加重试。

## E2E 隔离

[playwright.config.ts](../../e2e/playwright.config.ts)自起后端与控制台 Vite，**不复用已有进程**。后端默认端口 3199，前端 5298，可由 `E2E_BACKEND_PORT` / `E2E_FRONTEND_PORT` 覆盖；每次运行生成临时管理员口令与 JWT secret，因此现有开发服务不能冒充该次服务。

[harness.ts](../../e2e/support/harness.ts)将 MongoDB/MQTT 指向不可用的本地测试地址、清空 `SEED_FILE` 和地图 Key，避免读取真实车队或拉取外部 SDK。`fleet.setup.ts` 经仅测试环境开启的 debug ingest 同步写种子；测试保持串行单 worker，`retries:0`。

- 账号、角色、组用测试 API 创建；用例修改配置或状态后经 API 恢复，不让副作用漏到下一个用例。
- kiosk、viewer/operator、自定义单能力与管理能力路径用独立账号验证，不能全部借管理员登录绕过权限。
- Playwright 版本固定，`npm run e2e` 先运行浏览器安装 helper。CI 使用匹配的 Chromium，本机可按现有策略选择 Chrome；浏览器安装不代表启动真实业务栈。
- 失败查看输出与 `test-results/` trace、`playwright-report/`；不把口令、Cookie 或生产地址贴进公开 issue。

这些临时开关只用于隔离测试，不复制到生产配置。E2E seed 的场景有限，不等于[模拟器](../guides/simulator.md)的历史时间线或极端覆盖。

## 界面与无障碍

`npm run check:map-contrast` 检查画布实际 alpha 合成。`tokens.test.ts`、`charts.test.ts` 检查令牌与纯 builder，真实字体/滚动/轴标签边界仍须有浏览器几何或交互回归。

axe 门禁只断言 serious/critical violations，不能宣称全部 WCAG 或所有视口已认证。`npm run axe:incomplete` 是按需人工复核队列，不在 CI 自动判定通过；流程见[incomplete 复核](../design/accessibility-incomplete-review.md)。饼图无数据表、表头/正文分离与 ROS 画布焦点等已确认例外见[设计系统](../design/design-system.md)，不要用泛化模板把例外改回去。

## 整栈与人工走查

`scripts/verify-stack.sh` 用于受控演示环境的整栈验收，模式、重复运行和参数以 `--help` 与[部署指南](../../deploy/docs/deployment.md)为准。`--down` 停栈保留卷；**`--purge` 删除数据卷，必须先得到负责人确认**。不要用真实车队验证演练，不把清空卷当作修 flaky 的常规手段。

恢复验收须核对库、运行期配置和模拟器 checkpoint，见[备份恢复](../../deploy/docs/backup-and-restore.md)。UI 人工走查只在负责人要求时用 Playwright；视觉与版式改动先给方案、确认后做。截图由负责人管理，不恢复或修改其已删除图像来通过链接检查。

## 失败处理

1. 保留最先失败的输出和命令；定向复现定位是哪一层，不并行启动多个整栈/浏览器套件竞争同一状态。
2. 区分代码缺陷、依赖/浏览器缺失、端口冲突与资源竞争，不提高重试或降低门槛掩盖问题。
3. 同一补丁思路失败两次后先找根因，改变方法，不继续叠防御代码。
4. 修复后重跑对应层和交付要求的完整门禁；无法运行就说明环境原因与未验证范围，不报告「全绿」。
