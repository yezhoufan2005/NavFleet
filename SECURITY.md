# 安全政策

NavFleet 面向单实例内网部署，只读监控，不向设备下发控制指令。MQTT 是设备输入通道；消息处置、账号与运行期配置写入属于平台管理域，不代表设备控制能力。

## 维护范围

安全问题请针对维护中的分支或最新发布版本报告，涉及范围包括：

- 后端、REST/WebSocket 鉴权与会话。
- 控制台及同源反向代理。
- Compose、nginx、Mosquitto、MongoDB 的部署接线。
- 配置写入、角色与用户组、审计、外发和定时报表。

历史发布记录见 [CHANGELOG.md](CHANGELOG.md)。这里不承诺所有旧版本都接受回移修复。

## 私密报告

**不要为未修复漏洞创建公开 issue，也不要在公开 PR 或路线图披露利用细节。**

若 GitHub 仓库的 Security 页面提供「Report a vulnerability」，使用该私密报告入口；这项能力取决于仓库设置，本文不表示已经启用。入口不可用时，通过项目团队已经约定的私密渠道联系维护者；不要把未确认的邮箱或公开讨论区当作私密渠道。

报告请包含受影响组件、版本或提交、最小复现、影响范围、所需权限与部署条件，以及脱敏后的日志或测试数据。不附口令、token、私钥、个人信息或生产地址。若凭据泄露，立即撤销或轮换，仅以环境变量键名或凭据类型说明。

维护者会在有能力响应时确认报告、核实影响并协调修复，在修复或缓解措施可用后发布必要说明；不承诺未经确认的响应时限。可能危及已部署车队的技术细节可继续保密。

## 鉴权边界

- REST 支持 HttpOnly Cookie 和 Bearer access token；浏览器会自动携带 Cookie，脚本则应显式持有凭据。`SameSite=Lax` 不是覆盖所有场景的 CSRF 保证，CORS 也不等于 CSRF 防护。接入区别见[认证参考](docs/reference/integration.md#认证与路径)。
- WebSocket 在启用认证时只接受握手 Cookie，不接受 URL token 或 Bearer 头；浏览器 Origin 另行校验。会话撤销与账号状态会重新检查。
- `AUTH_ENABLED=false` 是完全开放的本地开发模式，会附加合成管理员身份，并非只读匿名访问；不可用作生产降级手段。
- 能力门禁控制管理操作；消息处置另保护认领人与忽略人归属。不要把「界面不显示按钮」当作后端授权。

## 部署基线

安装、代理、网络分段和 TLS 见[部署指南](deploy/docs/deployment.md)，默认值与必填校验见[配置参考](deploy/docs/config-reference.md)。

- 生产配置强 `JWT_SECRET`、管理员口令与 MongoDB 凭据；不使用开发示例口令。
- HTTPS 部署保持 `COOKIE_SECURE=true`。HTTP TLS 与 MQTT TLS 是两套通道，开启网页 HTTPS 不会自动加密设备上报。
- 禁止 Mosquitto 匿名访问，发布与订阅使用分离账号和 ACL；不要将 MongoDB、broker 或管理/监控入口暴露给不可信网络。
- 生产保持 `DEBUG_INGEST_ENABLED=false`；调试注入不是正常设备接入途径。
- `config-runtime/` 及其中的外发配置按敏感运维数据处理，按[备份恢复指南](deploy/docs/backup-and-restore.md)备份，日志和工单不回显凭据。
