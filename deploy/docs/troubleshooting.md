# NavFleet 部署排障

本指南只维护故障定位步骤。安装/升级见 [部署说明](deployment.md)，配置含义见 [配置参考](config-reference.md)，数据恢复只能按 [备份与恢复](backup-and-restore.md) 执行。不要用清卷、关闭 TLS 校验或关闭认证作为普通排障手段。

## 先确定故障层

使用原有项目名与叠加文件组合查询状态；示例项目名 `navfleet`，实际以启动配置为准。

```bash
docker compose --env-file deploy/.env -p navfleet -f deploy/docker-compose.yml ps
docker compose --env-file deploy/.env -p navfleet -f deploy/docker-compose.yml logs -f backend nginx
curl -fsS http://127.0.0.1:8080/health
curl -fsS http://127.0.0.1:8080/health/ready
```

- 容器未启动：先查构建、端口、证书权限与启动依赖。
- `/health` 不通：区分边缘代理与 backend 未监听，不能先判设备故障。
- readiness HTTP 200 但 `degraded=true`：逐项看 `checks.mongo` / `mqtt` / `config`；store 已就绪不等于完整栈就绪。
- 首页不是 HTML 或只有 API 正常：重点查 frontend 和 nginx 上游，不把单一 API 存活当入口健康。
- 业务请求 401：确认会话、Cookie Secure/HTTPS 或 Bearer token；403 看能力及归属/层级，不反复重登绕过权限。

`verify-stack.sh` 的诊断日志保存在脚本打印的私有目录，阶段日志可区分镜像准备、历史回填、服务等待与 HTTP 验收。转交日志前再次确认没有环境值、凭据、完整响应或个人信息；只引用变量键名和 requestId。

## 镜像准备或构建失败

若停在 `node:24-alpine` 元数据获取，出现 Docker Hub EOF、连接重置或超时，还未执行 npm 安装。检查 Docker 引擎代理、DNS、组织镜像源与登录权限；终端能联网不证明 Docker 引擎联网。`NPM_CONFIG_REGISTRY` 只影响 npm 包下载，不影响基础镜像。

如果已经进入 npm/build 阶段，查完整 workspace 清单、根 lockfile、shared 来源与真正的编译输出。脚本只重试暂时网络错误，不重试源码错误或不存在的标签。镜像准备在停止现有服务前进行；准备失败保留原栈，不用 `--fresh` / `--purge` 重试。

## 入口 502、代理 unhealthy

动态 DNS 依据 [upstreams.conf](../nginx/upstreams.conf)，两上游独立解析，默认 DNS 有效期/超时均为 5 秒。容器换地址会有短暂切换，不必重建全栈。

启动脚本先等上游，再等入口：满足条件时校验 nginx 配置并至多优雅重载一次，用剩余就绪预算继续等待。它不会无限重载，也不会在配置错误、退出容器或依赖失败时假装恢复成功。`--check-only` 只检查，不进行这种修复。

按现有叠加组合核对 nginx 配置及挂载；TLS 入口是启动模板渲染，不能把 `tls.conf` 直接覆盖到 `default.conf`。证书私钥要能被容器 uid 101 读取，不能靠公开权限解决。

## 端口占用或 Broker 无法接入

检查宿主监听和容器端口映射，确认是否误起第二个 Compose 项目。改 `HTTP_HOST_PORT` 或 `MQTT_HOST_PORT` 后重新创建相关容器，不是单独 restart。

Broker 默认只绑定 127.0.0.1，改 1883 为其他端口仍只在宿主本机。远程设备接入需要明确受控端口/网络、发布凭据、ACL 与 TLS，见 [Broker 与网络](deployment.md#4-broker-与网络)。订阅方/发布方用户名有默认值，两个口令都必填；匿名连接失败是正常门禁。

后端接外部 Broker 时也要核对基础编排的内置 Broker 依赖；只改 URL 不会自动删除 Mosquitto。TLS 握手失败先核对 SAN、显式 CA bundle 及文件挂载；`MQTT_CA_FILE` 替代默认 CA 列表，不是额外追加信任，不要关闭证书校验掩盖问题。

## 页面没有设备或数据停止刷新

`vehicles.json` 是静态覆盖，不自动创建设备。确认已收到 MQTT/恢复数据，再查摄入拒绝原因、设备 ID 与主题模板、Broker ACL、队列削峰与数据库写失败指标。

Broker 断开会暂停基于静默的离线判断，平台失联不等于设备逐渐离线；恢复后按真实链路状态观察。遥测是局部更新，队列/写缓冲丢最旧项会损失历史或字段更新，不能以「下一帧必定完整」解释缺数据。

WebSocket 断开与慢消费者需单独检查，REST 可访问不代表实时广播可靠。显示旧快照时保留其不新鲜语义，不当作当前全部正常。

## 配置保存后没变或地图错位

查看已登录的 `/api/v1/config/status`、readiness 的 `checks.config` 和 backend 重载日志。检查 JSON、跨文件引用、实际宿主挂载及 uid 1000 写权限。配置退回上一份不是保存成功。

`409 config_conflict` 表示三方合并失败或基线丢失，不是任意并发都拒绝：不同单元与相同修改可合并。重新读取最新配置再编辑，不移除 `If-Match` 强行覆盖他人内容。上传无法一起生效会回滚文件并返回 409。

OSM 后端重解析后仍需浏览器重新拉 overlay；图片/点云也要刷新。核对资源需要认证、URL 位于 `/scene-maps/`、笛卡尔原点在左下角、yaw 为弧度逆时针、分辨率/像素尺寸对应。点云元数据几何优先于场景，手写 bounds 覆盖派生外接框，两者可能造成看似地图加载正常却定位错位。

## 数据库认证或报表问题

`MONGO_INITDB_ROOT_PASSWORD` 只在新卷初始化生效。已有库改环境值不会改数据库账号，应按 Mongo 用户流程轮换并同步 URI，不删卷处理认证失败。

报表 `available=false` 表示没有可聚合历史，不是零消息/全部离线。历史轨迹保留期与小时汇总保留期不同；报表读取可信小时汇总和必要原始切片，旧时段缺原始帧不能承诺仍能回放。消息列表默认 500、硬上限 10000，返回 `truncated` 只提示可能更多，应收窄时间窗口；报表统计不由列表页计数替代。

## 通知、监控与无人值守

平台外发先核对渠道启用、作用范围、端点变量是否传进 backend、静默时段、收件人邮箱与升级条件。JSON 只存键名；仅写宿主环境但未透传给容器不会生效。历史模拟发送记录不是网络投递凭据。

Prometheus 从容器内抓 `backend:3000/metrics`；边缘 `/metrics` 可能返回 200 的 SPA HTML，查 Content-Type 与正文。监控 exporter 有独立网段成员，按 [监控组件](deployment.md#61-监控) 核对连接。

Alertmanager 默认无通知渠道，只可查看、分组与静默；监控规则触发不等于收到通知。按 alertname/severity 的等待不合并不同规则。

大屏提示音受浏览器自动播放策略限制。没有交互的无人值守页面需按现场策略授予自动播放许可；「告警待就绪」不能认为声音工作可靠。大屏使用真正只读 kiosk，不关闭平台认证。

## 恢复材料不完整

数据库与配置包须配对。演练空集合不算失败，live/restored 数量只用于人工核对、不要求相等；缺配置包仍可能数据库演练成功，但不能据此宣称整项目可恢复。所有真实恢复与进一步验收只按 [备份与恢复](backup-and-restore.md#恢复演练) 操作，不在排障中复制恢复命令。
