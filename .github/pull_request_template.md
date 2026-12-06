<!-- PR 标题用 Conventional Commits，摘要写用户能感知的效果，例如：feat(alerts): 消息支持批量忽略。写法见 docs/development/conventions.md §10 -->

## 变更内容

<!-- 这个 PR 做了什么、为什么。关联 issue：Closes #123 -->

## 类型

- [ ] feat（新功能）
- [ ] fix（缺陷修复）
- [ ] perf（性能）
- [ ] refactor（重构，不改行为）
- [ ] build/ci/chore（工程、流水线、依赖）
- [ ] docs（文档）
- [ ] test（测试）

## 自检清单

- [ ] `npm run check` 通过（与 CI 同一组门禁）
- [ ] 涉及界面或接口的改动已跑 `npm run e2e`
- [ ] 涉及部署或运行时行为的改动已用 `scripts/verify-stack.sh` 验证
- [ ] 界面文案与注释符合 `docs/development/conventions.md`
- [ ] 已更新相关文档

## 影响面与风险

<!-- 兼容性、迁移、回滚方式、是否触及安全/部署面 -->

## 范围声明

- [ ] 未超出两条红线：只读监控（无控制下发）、单实例内网（无多租户、无水平扩展）
