# NavFleet 部署说明

本指南面向单实例内网部署，说明安装、启动验收、升级、网络和可选组件。字段全集见 [配置参考](config-reference.md)，数据库及配置恢复只在 [备份与恢复](backup-and-restore.md) 维护。平台只读监控，不向设备下发控制指令；控制台写运行配置属于运维操作。

## 1. 准备部署

需要 Docker Engine、Docker Compose v2，以及能拉取基础镜像和 npm 包的构建网络。部署主机不需要安装 Node；本地开发 Node 范围以根与各 workspace 的 `package.json` 中 `engines` 为准，不是笼统的「Node ≥ 22」。Dockerfile 使用 Node 24 镜像，后端构建输出目标为 Node 22。

```bash
docker version
docker compose version
```

上传完整仓库，或在可信构建机产出镜像后随 `deploy/` 交付。源码构建以仓库根为上下文，需要根 `package.json` / `package-lock.json`、全部 workspace 清单、`packages/shared/`、`backend/`、`frontend/` 和 `config-runtime/`。基础 Compose 只有 **backend 和 frontend 两个应用构建镜像**；nginx、MongoDB、Mosquitto 使用上游镜像。演示叠加另构建 backend Dockerfile 的 `sim` target。

基础服务名为 `nginx`、`frontend`、`backend`、`mongo`、`mosquitto`，不要用 `web` 作为控制台服务名。应用和代理分别以 uid 1000、uid 101 运行。

Mongo 镜像版本以 [docker-compose.yml](../docker-compose.yml) 为准。升级数据库前核对 [MongoDB 支持策略](https://www.mongodb.com/legal/support-policy/lifecycles) 和宿主内核兼容性（相关上游问题 [SERVER-121912](https://jira.mongodb.org/browse/SERVER-121912)），先备份并在隔离环境演练；不要把数据库升级/降级当作简单换 `image`。较新 MongoDB 写过的卷不能直接交给较旧版本。

### 1.1 现场配置与代码分开

推荐把现场运行配置放在仓库外，避免升级代码覆盖配置。初始化工具只复制启动必需的四份 JSON 和缺失地图文件，**不覆盖已有文件**；它不会复制可选的规则/报码/外发/报表配置。

```bash
cd /opt/navfleet
sh deploy/tools/init-runtime-assets.sh /srv/navfleet/config-runtime
cp deploy/.env.example deploy/.env
```

私有部署环境设置 `CONFIG_RUNTIME_HOST_PATH=/srv/navfleet/config-runtime`，容器内保持 `CONFIG_ROOT_PATH=/runtime-config`。初始化内容是示范车队，应替换成现场设备/编队/场景，并按需迁入 `rules.json`、`codebook.json`、`notify.json`、`reports.json`。全部文件规则见 [配置根目录](config-reference.md#1-配置根目录与生效)。

Linux bind mount 保留宿主权限。后端须能写配置目录、地图目录和 `.last-good/`，否则 API 保存或回退副本会失败。按现场权限策略把运行目录交给 uid 1000；不要开放整个代码目录的写权限。

### 1.2 私有环境变量

编辑 `deploy/.env`，只在私有终端/凭据管理系统中生成和保存值。脚本会把该文件作为 shell 环境加载，**不要把 `$(openssl …)` 这样的命令替换文字当作 Compose 值**；先生成值，再写合法环境赋值。不要把实际值贴进命令示例、日志或仓库。

必须核对的键名如下。

| 键名                                                  | 要求                                                                             |
| ----------------------------------------------------- | -------------------------------------------------------------------------------- |
| `MQTT_SUBSCRIBER_PASSWORD`、`MQTT_PUBLISHER_PASSWORD` | 任一为空，基础 Compose 直接拒绝启动                                              |
| `MQTT_SUBSCRIBER_USERNAME`、`MQTT_PUBLISHER_USERNAME` | 有默认值，分别为 navfleet-backend / navfleet-publisher                           |
| `JWT_SECRET`                                          | `NODE_ENV=production` 且开启认证时必填，否则后端拒绝启动                         |
| `ADMIN_PASSWORD`                                      | 生产首次创建管理员必填；无用户且缺失时记录错误并跳过种子，不保证存在可登录管理员 |
| `MONGO_INITDB_ROOT_PASSWORD`、`MONGO_URI`             | 替换演示默认并保持一致；URI 中凭据须正确编码                                     |
| `COOKIE_SECURE`                                       | 经 HTTPS 提供服务时为 true；TLS 叠加固定 true                                    |
| `HTTP_HOST_PORT`、`CONFIG_RUNTIME_HOST_PATH`          | 按现场入口/目录设置                                                              |

`AUTH_ENABLED=false` 仅生产告警但会开放全部能力，不是无人值守只读模式。`DEBUG_INGEST_ENABLED=true` 或生产 CORS 包含 `*` 会拒绝启动。用正式 kiosk 账号提供只读大屏，不要关闭认证。

内置 Broker 关闭匿名访问，订阅方只读 `MQTT_ACL_TOPIC_PATTERN`（默认 `/fleet/#`），发布方只写；用户名和口令由 entrypoint 生成密码文件/ACL 到 `mosquitto-auth` 卷。后端读取 `MQTT_USERNAME` / `MQTT_PASSWORD`，Compose 从 `MQTT_SUBSCRIBER_*` 映射，无须重复设置。轮换时用同一私有环境重新创建 Broker 与后端容器，使新值进入容器；单独 `restart` 不会更新 Compose 环境变量。发布端也须更新凭据。

## 2. 启动与验收

以下命令均在仓库根执行。脚本 `NAVFLEET_PROJECT` 默认 `navfleet`，本文手动 Compose 命令也带 `-p navfleet`；现场另有项目名时一并替换。使用相同项目名和相同叠加文件组合管理同一栈，避免意外启动第二套服务。

### 2.1 现场部署

```bash
scripts/verify-stack.sh --no-mock --no-seed
```

脚本构建两个应用镜像、准备运行镜像、启动栈，等待依赖/服务/入口，再做业务验收。若需只启动而不执行业务验收：

```bash
scripts/verify-stack.sh --no-mock --no-seed --start-only
```

`--no-mock` 不叠加演示模拟器和收件服务；现场设备接入方式见第 4 节。没有上报/恢复数据的设备不会仅凭 `vehicles.json` 自动出现在实时列表。

### 2.2 演示部署

```bash
scripts/verify-stack.sh
```

默认叠加 `docker-compose.demo.yml`，首次生成遥测保留窗口内的历史、消息与小时汇总，再进入实时 MQTT 上报，并播种演示账号。后续启动只补停机空档，重复执行不会重启正在进行的回填。回填受 `SIM_SHARDS` 与 `SIM_CPUS` 控制，Compose 默认 4 / 4.00；不承诺固定车辆数、固定 30 天或固定耗时。历史范围由保留配置确定。

演示把外发与报表端点指向本机 `sim` / `mailpit`，只供演示，不能叠加到真实设备运行环境。实时演示发送由本机收件服务实际接收；**历史回填的外发记录是模拟策略输出，不证明发生过真实网络投递**。详细用法和账号边界见 [模拟器指南](../../docs/guides/simulator.md)。

### 2.3 重复执行与故障边界

```bash
scripts/verify-stack.sh --help
scripts/verify-stack.sh --no-build --start-only
scripts/verify-stack.sh --check-only
scripts/verify-stack.sh --recreate
scripts/verify-stack.sh --down
```

- 构建使用缓存，未变化服务复用；`--recreate` 明确重建容器但保留卷，也不能打断首次回填。
- `--check-only` 不构建、不重建、不重载 nginx、不播种或注入模拟事件；认证验收仍会产生会话与审计记录。
- `--start-only` 跳过业务验收，仍等待历史/服务/入口就绪。
- nginx 动态 DNS 跟踪 backend/frontend 地址。启动脚本先等上游，再检查入口；存活代理的上游容器更换，或代理失败但 nginx 内直连上游都健康时，先运行配置检查，成功后**至多优雅重载一次**。
- 重载切换及健康状态传播都使用剩余就绪预算；不是看到一次 502 就清卷或重启全栈。`--check-only` 不做这种恢复。
- 配置错误、容器退出、关键依赖失败、模拟器拒绝回填仍失败。失败/Ctrl-C 保留栈和历史，不自动执行 `--down`。
- `--fresh` 删除容器但保留卷；`--purge` 删除项目数据卷，只能在确认目标与数据损失后使用，不能作为普通重试，也不能打断回填。

| shell 环境变量                   | 默认秒数 | 用途                          |
| -------------------------------- | -------- | ----------------------------- |
| `NAVFLEET_STATE_TIMEOUT_SECONDS` | 30       | Docker 状态/配置/日志单次查询 |
| `NAVFLEET_HISTORY_WAIT_SECONDS`  | 7200     | 历史回填到实时上报            |
| `NAVFLEET_READY_WAIT_SECONDS`    | 180      | 服务及 API 就绪               |
| `NAVFLEET_POLL_SECONDS`          | 5        | 检查间隔                      |
| `NAVFLEET_HTTP_TIMEOUT_SECONDS`  | 20       | 普通 HTTP 请求总超时          |

这些变量须为正整数，只影响等待，不缩短历史、不改资源。HTTP 连接超时 5 秒；报表至少留 180 秒并按 `REPORT_QUERY_TIMEOUT_MS` 留返回余量。构建/拉取单次上限 1800 秒，仅暂时性网络错误最多尝试三次，源码错误不重试。

脚本显示私有 `navfleet-verify.*` 诊断目录。按实际阶段保留脱敏 `startup.log`、有界 `sim.log`、`seed.log`、`http.log`；退出清理 Cookie、原始配置与响应。相同项目已有锁时拒绝新运行，不抢占原进程。

### 2.4 健康探针与接口

默认入口是 `http://127.0.0.1:8080`。公开探针无需登录。

```bash
curl -fsS http://127.0.0.1:8080/health
curl -fsS http://127.0.0.1:8080/health/ready
```

`/health` 返回存活信息（`ok`、`service`、`now`）。`/health/ready` 返回 `ready`、`degraded` 与 `checks.store` / `mongo` / `mqtt` / `config`；只有 store 未初始化时是 503，依赖断开或配置回退仍可 200，但 `degraded=true`。**部署验收要求所有 checks 为 true、未 degraded、入口返回 HTML**；只看容器 healthy 或 HTTP 200 不够。

认证接口位于 `/api/auth`；业务以 `/api/v1` 为接入前缀，同时保留 `/api`。未登录业务、`/openapi.json`、`/docs`、`/scene-maps/` 返回 401 是正常门禁。浏览器先登录，再查看 `/docs` 或控制台「系统 / 状态」；非浏览器可使用 Cookie 或 `Authorization: Bearer …`，具体契约见 OpenAPI，不在手册内重复凭据命令。授权按能力而非角色名判断。

## 3. 升级、回滚与停止

### 3.1 配置更新

运行目录中的八份 JSON 与地图资源热加载，无须重建应用镜像。API 可编辑的文件及能力见 [配置参考](config-reference.md#1-配置根目录与生效)。保存后核对配置状态；地图刷新浏览器。改变后端环境变量须重新创建 backend 容器，不是编辑 JSON 或单独 restart。

### 3.2 代码升级

先依 [备份指南](backup-and-restore.md) 备份数据库与同时间戳配置，保留已知可用镜像/版本。后端启动会自动运行未应用的 schema 迁移，失败拒绝启动；迁移是单向的，较旧后端会拒绝比自己已知版本更新的数据库。

```bash
docker compose --env-file deploy/.env -p navfleet -f deploy/docker-compose.yml build backend frontend
docker compose --env-file deploy/.env -p navfleet -f deploy/docker-compose.yml up -d --remove-orphans
scripts/verify-stack.sh --no-mock --no-seed --check-only
```

启用叠加文件时，上述 Compose 命令须带回同一组合，并让验收脚本使用对应选项。前后端代码、shared、依赖或构建文件变化都应重建相应镜像；shared 变化通常同时影响两者。高德 `VITE_AMAP_KEY` / `VITE_AMAP_SECURITY_JS_CODE` 是前端构建变量，改后必须重建 frontend，不会因后端重启生效。

修改代理配置后校验并重载 nginx；TLS 配置来自启动模板，模板修改须重新创建容器进行渲染，不能只替换生成文件。构建失败先修构建，不停止现有服务或删除卷。

### 3.3 发布镜像与回滚

发布流程产出 `navfleet-backend` 和 `navfleet-frontend` 镜像，标签与签名策略以 [publish-images.yml](../../.github/workflows/publish-images.yml) 为准。使用固定版本/摘要，验证来源后部署，不把 `latest` 当回滚基线。

```bash
cosign verify \
  --certificate-identity-regexp '^https://github.com/<owner>/NavFleet/\.github/workflows/publish-images\.yml@.*' \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com \
  ghcr.io/<owner>/navfleet-frontend:<x.y.z>

ROLLBACK_FRONTEND_IMAGE=ghcr.io/<owner>/navfleet-frontend:<x.y.z> \
docker compose --env-file deploy/.env -p navfleet -f deploy/docker-compose.yml \
  -f deploy/docker-compose.rollback.yml up -d frontend
```

回滚叠加只替换 frontend 镜像，网络和服务名不变。去掉叠加并 `up -d --build frontend` 回到源码构建。仅前端回滚要求旧界面与现有后端契约兼容，不能默认跨版本一定兼容。数据库迁移后的整栈回滚须用升级前备份及匹配配置，具体恢复顺序见唯一 [恢复指南](backup-and-restore.md#恢复)。

### 3.4 停止

```bash
docker compose --env-file deploy/.env -p navfleet -f deploy/docker-compose.yml down
```

此命令保留卷。Compose 的 backend 停机宽限为 20 秒，但后端进程有 **5 秒强制退出定时器**；不能据 20 秒承诺缓冲一定刷完。备份前需一致性时应停止写入方并预留维护窗口，不把容器 grace 当无损保证。删除卷是不可逆数据操作，必须另行确认，不列作日常停止步骤。

## 4. Broker 与网络

### 4.1 基础网络成员

| 网络   | 基础成员                 | 宿主暴露                 |
| ------ | ------------------------ | ------------------------ |
| `edge` | nginx、frontend、backend | nginx Web 入口           |
| `data` | backend、mongo           | 无；`internal: true`     |
| `bus`  | backend、mosquitto       | Broker 仅 127.0.0.1:1883 |

backend 是基础栈唯一加入三段的服务；nginx/frontend 不直接访问 MongoDB 或 Broker。不能说 edge 是唯一有宿主端口的网段，bus 也有 loopback 映射；叠加文件还会增加成员，见第 6 节。

默认 Broker 仅宿主本机可达，远程设备不能直接连服务器 1883。现场需要远程接入时，由运维明确配置受控接口/端口、防火墙、TLS 和发布凭据；若设备可经私有容器网络或独立外部 Broker 接入，则不必发布宿主端口。不要把「远程设备」等同于「删除端口后必然可接入」。

使用外部 Broker 时设置 `MQTT_URL` 和订阅凭据；基础 Compose 仍会创建/校验内置 Mosquitto（包括发布方口令）且 backend 对其有启动依赖。彻底移除内置 Broker 须同步编排依赖，不只改 URL。主题模板和 ACL 范围要一致。

### 4.2 MQTT TLS

浏览器 HTTPS 与 MQTT TLS 是两条独立链路。MQTT 叠加只为 backend ↔ mosquitto 增加 8883 加密，保留本机演示的 1883，默认不发布宿主 8883。

```bash
sh deploy/tools/generate-mqtt-certs.sh
docker compose --env-file deploy/.env -p navfleet -f deploy/docker-compose.yml \
  -f deploy/docker-compose.mqtt-tls.yml up -d
```

生成器只供实验；生产安装组织 CA 签发、SAN 匹配实际地址的 Broker 证书。后端只挂 CA 证书，签发私钥不进容器、不进仓库。`MQTT_CA_FILE` 设置显式 CA bundle 时替代 Node 默认 CA 列表，不是追加；公共 CA Broker 可留空使用默认信任库。正式环境保持 `MQTT_TLS_REJECT_UNAUTHORIZED=true`。

让远程设备也走 TLS，须显式发布受控 8883、在服务端证书 SAN 中包含设备使用的地址，并使设备信任签发 CA。`scripts/verify-stack.sh --mqtt-tls` 检查对应链路；仅 `checks.mqtt=true` 不能证明所有远程设备已经使用 TLS。

## 5. Nginx 与 HTTPS

[upstreams.conf](../nginx/upstreams.conf) 使用共享 zone 与 Docker DNS `127.0.0.11` 动态解析 backend/frontend，DNS 有效期与解析超时均为 5 秒。HTTP 与 TLS 共用 [locations.conf](../nginx/locations.conf)。

| 入口                                | 目标/限制                                        |
| ----------------------------------- | ------------------------------------------------ |
| `/`                                 | frontend，SPA history fallback、安全头与高德 CSP |
| `/api/`                             | backend，边缘限流与 2 MB JSON 上限               |
| `/api/v1/reports/`、`/api/reports/` | 180 秒代理超时；可信小时汇总加必要原始窗口       |
| 场景 asset 上传路径                 | 原始字节，边缘 64 MB，后端按类型再限额           |
| `/health`、`/health/ready`          | 公开后端探针                                     |
| `/openapi.json`、`/docs`            | 需认证的契约与同源 Swagger UI                    |
| `/ws`                               | 认证 WebSocket upgrade                           |
| `/scene-maps/`                      | 需认证的地图资源，禁缓存                         |

`/metrics` **不代理**，监控从网络内抓 `backend:3000/metrics`。边缘访问 `/metrics` 可能得到 200 的 SPA HTML，而不是指标或 404，抓取时检查 Content-Type 和响应内容。`stub_status` 仅监控叠加内部 8081，不是 Web 公共路由。

TLS 使用 [docker-compose.tls.yml](../docker-compose.tls.yml)，不是把 `tls.conf` 直接覆盖到 `default.conf`：叠加以空的 `tls-default.conf` 替换 HTTP 入口，并把 `tls.conf` 挂成模板，仅渲染 `HTTPS_HOST_PORT`。

```bash
# 实验自签证书；生产改为安装组织签发的证书
sh deploy/tools/generate-dev-certs.sh navfleet.local
docker compose --env-file deploy/.env -p navfleet -f deploy/docker-compose.yml \
  -f deploy/docker-compose.tls.yml up -d
```

证书目录需包含完整证书链与私钥，私钥须对 uid 101 可读但不得公开。基础 HTTP 端口返回保留方法/请求体的 308，HTTPS 宿主默认 443（容器 8443）；非 443 跳转带配置端口。TLS 只接受 1.2/1.3，HSTS 只在 HTTPS，Cookie Secure 被固定开启。私钥目录已忽略，不应提交。

## 6. 监控与备份组件

### 6.1 监控

在私有环境配置 `GRAFANA_ADMIN_PASSWORD` 与 `MQTT_MONITOR_PASSWORD` 后启用；两者无默认值。

```bash
docker compose --env-file deploy/.env -p navfleet -f deploy/docker-compose.yml \
  -f deploy/docker-compose.monitoring.yml up -d
```

Grafana 默认主机 3001，Prometheus / Alertmanager 默认仅本机 9090 / 9093。`monitoring` 成员包括 backend、Prometheus、Alertmanager、Grafana 和三个 exporter；Mongo exporter 同时在 data，Broker exporter 在 bus，nginx exporter 在 edge。Prometheus 不直接加入 data/bus，但不能把整段监控网说成只有 backend 和 Grafana 或「没有任何 exporter 能访问数据库/Broker」。exporter 不发布宿主端口。

抓取任务与告警以 [prometheus.yml](../prometheus/prometheus.yml)、[alerts.yml](../prometheus/alerts.yml) 为准，监控采集反映连接、写入、队列削峰和 WS 慢消费者等事实，不等于数据无损证明。`scripts/verify-stack.sh --monitoring` 检查 backend 与 exporter 的抓取存活。

[Alertmanager 默认接收器](../alertmanager/alertmanager.yml) 没有通知渠道：可查看、分组、去重和静默，但不会发邮件/webhook。现场自行配置渠道，凭据挂文件，不内联。分组按 `alertname` / `severity`，等待只合并同规则同级别，不把不同规则攒成一组；critical 使用较短等待/重发。抑制采用配置中的明确因果规则对（Broker 断开对无遥测/过半离线、摄入削峰对队列积压、写失败/丢弃对缓冲积压），不是同名 critical 自动抑制 warning。

Grafana 面板/数据源由配置文件提供，`allowUiUpdates: false`，长期修改应落到对应配置，不依赖 UI 编辑。监控告警与平台业务消息是两套用途，不混称。

### 6.2 备份

启用 `docker-compose.backup.yml` 可定时保存数据库与运行配置，手动备份、保留、真实恢复和隔离演练均见 [备份与恢复](backup-and-restore.md)。这里只给入口，不维护第二份步骤或验收口径。

## 7. 排障入口

构建/网络、代理 502、设备空态、配置回退、地图配准、数据库认证、报表和通知故障按 [部署排障](troubleshooting.md) 分层定位。失败时先保留日志与数据，不把重启全栈、关闭校验或清卷作为普通重试。
