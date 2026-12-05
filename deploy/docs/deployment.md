# NavFleet 部署说明

本文档说明如何把 NavFleet 作为 Docker 服务部署、更新、验证和维护。配置字段含义见 [config-reference.md](./config-reference.md)。

## 1. 部署目标

默认 Docker Compose 会启动完整闭环：

- `nginx`：统一 Web 入口。
- `frontend`：控制台静态页面，由 `frontend/` 构建；回滚到已发布版本见 [9.6 控制台回滚](#96-控制台回滚)。
- `backend`：后端 API、WebSocket、MQTT 客户端和配置热加载。
- `mongo`：历史遥测、最新快照、告警存储。
- `mosquitto`：MQTT Broker。

默认访问：

```text
Web:  http://127.0.0.1:8080
MQTT: mqtt://127.0.0.1:1883   # 仅宿主机本机可达，且需要凭据
```

## 2. 推荐目录结构

服务器上推荐放在：

```text
/opt/navfleet/
├─ backend/
├─ frontend/         # 控制台
├─ packages/              # shared
├─ config-runtime/
│  ├─ fleet.json
│  ├─ vehicles.json
│  ├─ formations.json
│  ├─ scenes.json
│  └─ scene-maps/
├─ deploy/
│  ├─ docker-compose.yml
│  ├─ .env
│  ├─ nginx/default.conf
│  └─ mosquitto/mosquitto.conf
└─ README.md
```

三个镜像都以**仓库根**为构建上下文（npm workspaces 单一 lockfile），所以 `packages/`
与根 `package.json` / `package-lock.json` 必须一起上传，缺一个 `npm ci` 就会判定
lockfile 不同步而失败。

`config-runtime/` 是运行期配置目录。后端容器会把它挂载为 `/runtime-config`。

## 3. 环境要求

服务器需要安装：

- Docker Engine
- Docker Compose v2

检查：

```bash
docker version
docker compose version
```

### 3.1 为什么 MongoDB 钉在 7.0 而不是 8.0

**因为 8.0 在一大批当代内核上根本起不来。** MongoDB 8.0 及以上自带的 TCMalloc 与 Linux 内核
6.19 到 7.0.13 冲突（[SERVER-121912](https://jira.mongodb.org/browse/SERVER-121912)），`mongod`
在启动时拒绝启动并循环重启，日志只提内核、不提 Docker：

```text
MongoDB cannot start: Linux kernel versions 6.19 and newer has a known incompatibility
with this version of MongoDB. See https://jira.mongodb.org/browse/SERVER-121912
```

MongoDB 官方给的唯一解法是**把宿主内核升到 7.0.14 或更高** —— 8.0.30（2026-09-08）也只是移除了
对 7.0.14+ 的启动拦截，没有哪个 8.0.x 能在受影响内核上跑。而「升级宿主内核」在客户机房不一定是
一句话能办的事，Docker Desktop 用户还会撞上一个更隐蔽的情况：**升级 Docker Desktop 本身不一定
换掉它虚拟机的内核**。

所以这里的取舍是：**本项目一行代码都不需要 8.0。** 时序集合（5.0+）、TTL、`collMod`、唯一索引
全部是 7.0 就有的能力。用 8.0 换来的只是「更新」，代价是一整类宿主起不来 —— 不值得。

想确认自己这台机器：

```bash
docker info --format '{{.KernelVersion}}'
```

**两件要记住的：**

- **7.0 的生命周期到 2027-08-31**（MongoDB 把 7.0 从 3 年延长到了 4 年）。也就是说这个钉法有
  大约一年的余量，之后需要一次有计划的升级 —— 届时宿主内核大概率已经在 7.0.14 以上，届时
  升到 8.x 或更高就是一行 `image:`。
- **已经用 8.0 跑起来过的部署不能直接降。** 8.0 写过的数据卷 mongo 7 打不开，会以
  `exitCode: 62` 退出。这种情况要么继续用 8.0（若宿主内核不在受影响区间），要么
  `mongodump` 导出 → 换镜像 → 清卷 → `mongorestore` 导入（见
  [backup-and-restore.md](./backup-and-restore.md)）。

注意 compose 里 `backend` 对 `mongo` 是 `condition: service_healthy`，所以 mongo 起不来时后端
也不会启动 —— 症状是整栈只有 nginx 与前端在跑。

## 4. 首次部署

### 4.1 上传项目

把完整项目上传到服务器，例如：

```text
/opt/navfleet
```

至少需要包含：

- `backend/`
- `frontend/`
- `packages/`、根 `package.json` 与 `package-lock.json`
- `config-runtime/`
- `deploy/`
- 根目录 `README.md`、`ARCHITECTURE.md`

### 4.2 准备环境变量

```bash
cd /opt/navfleet
cp deploy/.env.example deploy/.env
```

根据现场情况编辑：

```bash
nano deploy/.env
```

默认最小可运行配置（口令为占位符，**部署前务必改**，勿沿用示例值）：

```env
HTTP_HOST_PORT=8080
MQTT_HOST_PORT=1883
MQTT_URL=mqtt://mosquitto:1883
CONFIG_ROOT_PATH=/runtime-config
CONFIG_RUNTIME_HOST_PATH=../config-runtime
MONGO_INITDB_ROOT_USERNAME=root
MONGO_INITDB_ROOT_PASSWORD=change-me-in-production
MONGO_URI=mongodb://root:change-me-in-production@mongo:27017/fleet_monitor?authSource=admin
MONGO_DB_NAME=fleet_monitor
```

生产环境必须修改：

```env
# 数据库口令
MONGO_INITDB_ROOT_PASSWORD=更强的密码
MONGO_URI=mongodb://root:更强的密码@mongo:27017/fleet_monitor?authSource=admin

# 鉴权（缺失将导致：JWT_SECRET 空→会话每次重启失效且生产启动失败；
#        ADMIN_PASSWORD 空→生产拒绝创建默认管理员）
JWT_SECRET=$(openssl rand -hex 32)
ADMIN_PASSWORD=一个强口令

# 经 HTTPS 提供服务时
COOKIE_SECURE=true
```

### 4.2.1 Broker 凭据（必填，否则 compose 拒绝启动）

Mosquitto 已关闭匿名访问，所以这四个变量**没有默认值**：留空时 `docker compose up`
会直接报错退出，而不是起一个谁都能连的 broker。

```env
MQTT_SUBSCRIBER_USERNAME=navfleet-backend
MQTT_SUBSCRIBER_PASSWORD=$(openssl rand -hex 16)
MQTT_PUBLISHER_USERNAME=navfleet-publisher
MQTT_PUBLISHER_PASSWORD=$(openssl rand -hex 16)
```

两个账号权限是分开的：订阅方（后端）对 `/fleet/#` **只读**，发布方（车辆或演示脚本）
**只写**。任一凭据泄露都做不了对方的事 —— 后端凭据无法伪造遥测，车辆凭据无法读取
整个车队。密码文件与 ACL 由容器启动脚本用 `mosquitto_passwd` 现场生成写入
`mosquitto-auth` 卷，不落仓库；改密码后重启即完成轮换。

> 后端读取的仍是 `MQTT_USERNAME` / `MQTT_PASSWORD`，compose 会把
> `MQTT_SUBSCRIBER_*` 映射过去，无需重复填写。

> `NODE_ENV=production`（compose 默认）下，后端在 `AUTH_ENABLED=true` 且 `JWT_SECRET` 为空时会**拒绝启动**；`ADMIN_PASSWORD` 为空时会跳过管理员种子并记录错误日志。务必在首次启动前设置二者。
> 同样在生产下，`DEBUG_INGEST_ENABLED=true` 或 `CORS_ORIGINS` 含 `*` 会**拒绝启动**；`COOKIE_SECURE=false`、`AUTH_ENABLED=false` 只告警。

如果需要 80 端口：

```env
HTTP_HOST_PORT=80
```

如果使用外部 MQTT Broker，把 `MQTT_URL` 改为现场地址：

```env
MQTT_URL=mqtt://10.0.0.10:1883
MQTT_SUBSCRIBER_USERNAME=现场用户名
MQTT_SUBSCRIBER_PASSWORD=现场密码
```

这时内置 Mosquitto 仍会启动，但后端会连接外部 Broker。

### 4.3 启动

```bash
cd /opt/navfleet
scripts/verify-stack.sh --no-mock --no-seed
```

这个命令构建并启动基础栈，等待服务及依赖就绪，然后执行验收。使用默认命令
`scripts/verify-stack.sh` 则叠加演示模拟器和本机收件箱，补齐历史并注入演示账号。

#### 启动模式与重复执行

```bash
scripts/verify-stack.sh --help                       # 完整中文用法
scripts/verify-stack.sh --start-only                 # 等到就绪，不播种账号或执行业务验收
scripts/verify-stack.sh --no-build --start-only      # 使用已经构建的应用镜像
scripts/verify-stack.sh --check-only                # 只验收现有栈
scripts/verify-stack.sh --recreate                   # 明确重建容器，保留卷
scripts/verify-stack.sh --down                       # 正常完成后停栈，保留卷
```

默认使用 BuildKit 缓存，容器的镜像和配置没有变化时复用现有服务。运行中的演示历史回填只会被等待，
不会因为重复运行脚本而重新开始。需要更新挂载文件或明确重建容器时使用 `--recreate`；
它也不能打断正在进行的首次回填。

更新前后端不需要靠 `--recreate` 刷新代理地址。nginx 通过 Docker DNS 动态跟踪两个上游；
脚本先等上游就绪，再检查入口。存活 nginx 的上游容器更换，或代理失败而 nginx 内直连两个上游均健康时，
会先检查 nginx 配置，成功后至多优雅重载一次。健康且未变化的重复启动不会重载。
重载切换与健康状态更新使用剩余就绪预算等待，不在首个 502 或短暂 unhealthy 时立即退出；
配置错误、容器退出、关键依赖失败和模拟器拒绝回填仍会报错，不自动重启全栈或清卷。

首次演示启动需要生成保留窗口内的历史并计算小时汇总，这部分是真实的数据处理，不是固定等待。
缩短重复启动的时间主要依靠复用健康服务、缓存镜像和减少轮询开销，不会删除或缩减默认历史。
脚本输出各阶段耗时和独立日志路径，以便判断是在构建、回填还是服务等待阶段。

`--check-only` 不构建、不重建、不重载 nginx、不播种账号，也不注入模拟事件，但鉴权验收会产生会话及审计记录。
`--start-only` 不执行业务验收，仍等待历史、服务和入口就绪。
所有模式在播种或鉴权验收前都会读取公开的 `/health/ready`，等待 store、MongoDB、MQTT 和配置全部就绪，
并确认首页返回 HTML；仅有容器 healthy 或 HTTP 200 不足以判定启动完成。
失败或 Ctrl-C 时保留容器和历史，便于恢复及排查，不自动执行 `--down`。
`--fresh` 删除容器但保留卷；`--purge` 会删除项目的数据卷，需确认准确项目名，不能用作普通重试。
已停止的模拟器因回填状态损坏而拒绝启动时，可在确认接受历史丢失后显式使用 `--purge` 恢复；
脚本不会自动清卷，且即使确认清卷也不能打断正在进行的回填。

等待预算使用以下 shell 环境变量，单位为秒，必须是正整数。这些变量只调整等待上限或检查频率，
不改变历史范围、模拟器分片和容器资源限制。

| 环境变量                         | 默认值 | 用途                                            |
| -------------------------------- | ------ | ----------------------------------------------- |
| `NAVFLEET_STATE_TIMEOUT_SECONDS` | 30     | Docker 配置、状态、日志和启动计划查询的单次上限 |
| `NAVFLEET_HISTORY_WAIT_SECONDS`  | 7200   | 等待历史补齐并进入实时上报                      |
| `NAVFLEET_READY_WAIT_SECONDS`    | 180    | 服务和 API 就绪等待                             |
| `NAVFLEET_POLL_SECONDS`          | 5      | 状态检查间隔                                    |
| `NAVFLEET_HTTP_TIMEOUT_SECONDS`  | 20     | 普通 HTTP 请求总超时                            |

HTTP 连接超时为 5 秒。聚合报表请求使用独立预算，至少 180 秒，并根据有效的
`REPORT_QUERY_TIMEOUT_MS` 留出返回余量。构建和拉取镜像的单次上限为 1800 秒；
只有暂时性网络错误才最多尝试三次，源码错误不重试。

每次运行生成私有 `navfleet-verify.*` 目录，日志路径会显示在终端。`startup.log` 记录脱敏的构建与启动输出，
`sim.log` 保存最新有界模拟器日志，`seed.log` 保存账号播种输出，`http.log` 保存请求状态和耗时。
这些文件按实际执行的阶段生成。退出时清理 cookie、完整配置和原始响应，保留脱敏诊断日志。
同一项目已有脚本持锁时，新运行会拒绝并提示锁位置，不抢占原进程。

查看状态：

```bash
docker compose --env-file deploy/.env -f deploy/docker-compose.yml ps
```

查看日志：

```bash
docker compose --env-file deploy/.env -f deploy/docker-compose.yml logs -f backend
docker compose --env-file deploy/.env -f deploy/docker-compose.yml logs -f nginx
```

## 5. 验证

### 5.1 HTTP 接口

只有 `/health` 是公开的：

```bash
curl http://127.0.0.1:8080/health
```

如果使用 80 端口：

```bash
curl http://127.0.0.1/health
```

**其余 `/api/*` 全在鉴权门之后**（`app.use(authenticate)` 之下挂着 fleet / scenes /
debug 三个路由），所以直接 `curl http://127.0.0.1:8080/api/scenes` 拿到的是
`401 {"error":"unauthorized"}` —— 这是配置正确的表现，不是故障。要真的验证接口，先登录
换一个会话 Cookie：

```bash
COOKIES="$(mktemp)"
read -rsp 'ADMIN_PASSWORD: ' NAVFLEET_PW; echo

curl -sS -c "$COOKIES" -X POST http://127.0.0.1:8080/api/auth/login \
  -H 'Content-Type: application/json' \
  --data-binary "$(printf '{"username":"%s","password":"%s"}' "${ADMIN_USERNAME:-admin}" "$NAVFLEET_PW")"

curl -sS -b "$COOKIES" http://127.0.0.1:8080/api/scenes
curl -sS -b "$COOKIES" http://127.0.0.1:8080/api/fleet/snapshot

unset NAVFLEET_PW; rm -f "$COOKIES"
```

用 `read -rsp` 而不是把口令写在命令里：写在命令里的那一份会进 shell 历史，且在整条
命令执行期间对 `ps` 可见。

> 只想确认「服务活着」而不想登录，`/health` 与 `/health/ready` 都不需要会话。两者分工不同：
> `/health` 只回 `{ ok: true }`（存活），`/health/ready` 回 `store` / `mongo` / `mqtt` 三项
> 逐项状态，并在 store 尚未初始化完成时返回 **503**。Mongo 与 MQTT 断开只算 `degraded`，
> 不影响 ready —— 后端在两者缺席时会降级运行而不是拒绝服务。

### 5.2 MQTT 接入

broker 已关闭匿名访问，所以**发布必须带发布方凭据**（见 [4.2.1](#421-broker-凭据必填否则-compose-拒绝启动)）。
不带 `-u/-P` 时 `mosquitto_pub` 会以 `Connection Refused: not authorised` 失败：

```bash
# 从 deploy/.env 取发布方凭据，不在命令行里明文写口令
set -a; . deploy/.env; set +a

mosquitto_pub -h 127.0.0.1 -p 1883 \
  -u "$MQTT_PUBLISHER_USERNAME" -P "$MQTT_PUBLISHER_PASSWORD" \
  -t /fleet/agv-a01/status -m '{"online":true}'
```

也可以叠加项目自带的演示车队（模拟器 `sim` 与本机邮件收件箱 `mailpit`）。它用
`MQTT_PUBLISHER_USERNAME` / `MQTT_PUBLISHER_PASSWORD` 连 broker，首次启动先生成保留期内的历史
（29 车 × 30 天，CPU 密集；按 `SIM_SHARDS` 分片并行、受 sim 容器 `SIM_CPUS` 上限约束，默认 4/4，
宿主核够可在 `deploy/.env` 里一起调大加快首启），之后每次启动只补停机期间的空档，再转为实时上报：

```bash
cd /opt/navfleet
docker compose --env-file deploy/.env -f deploy/docker-compose.yml -f deploy/docker-compose.demo.yml up -d
```

**仅用于演示环境**：它会把外发与定时报表的端点指向本机收件服务，接真车的部署不要叠加它。

然后打开：

```text
http://服务器IP:8080
```

页面应出现模拟车辆（需要先登录）。

### 5.3 OSM overlay

同样在鉴权门之后，沿用 5.1 里的 `$COOKIES`：

```bash
curl -sS -b "$COOKIES" http://127.0.0.1:8080/api/scenes/kangcheng-airy/overlay
```

能返回 `lanelets` 数据说明 OSM 解析正常。

## 6. 更新

### 6.1 只更新配置或地图

直接修改：

```text
config-runtime/fleet.json
config-runtime/vehicles.json
config-runtime/formations.json
config-runtime/scenes.json
config-runtime/scene-maps/**
```

生效规则：

- JSON 配置：后端自动热加载。
- `.osm`：后端自动重新解析。
- 图片、点云、普通 JSON 元数据：刷新浏览器即可。

不需要执行 `docker compose up --build`。

### 6.2 更新代码

修改前端、后端、Dockerfile 或 Nginx 配置后执行：

```bash
cd /opt/navfleet
docker compose --env-file deploy/.env -f deploy/docker-compose.yml up -d --build
```

### 6.2.1 涉及 schema 变更的升级（1.2.0 起）

从 1.2.0 起后端带**自动 schema 迁移**：启动时按顺序执行未应用的迁移，成功记入
`schema_migrations` 集合，**迁移出错则拒绝启动**（宁可不服务，也不服务一个迁移到一半的库）。
因此跨版本升级的顺序是「先备份，再升级」：

```bash
# 1) 升级前强制备份（迁移不可逆，回滚靠这一步的产物）
deploy/tools/mongo-backup.sh

# 2) 部署新镜像；后端启动时自动迁移。--remove-orphans 清掉新版本里已改名或删除的服务
#    （例如 1.8.0 把 `web` 改名为 `frontend`，旧的 web 容器会留着占内存，但不再被路由）
docker compose --env-file deploy/.env -f deploy/docker-compose.yml up -d --build --remove-orphans

# 3) 确认后端起来了（迁移失败会让 backend 容器退出，日志有 "Schema migration failed"）
docker compose --env-file deploy/.env -f deploy/docker-compose.yml logs --tail=50 backend
```

**回滚**：迁移是前进单向的（本系统不维护 `down` 脚本，单实例只读监控用备份恢复更可靠）。
若新版本有问题，回到旧镜像并用第 1 步的归档还原数据库：

```bash
deploy/tools/mongo-restore.sh deploy/backups/<升级前那份>.gz
# 再把 compose 指回旧镜像 tag 重启
```

只换回旧镜像、不还原数据库是不行的：旧后端发现库的结构版本比自己认识的新，会拒绝启动（日志里同样是
"Schema migration failed"，并写明两边的版本号）。盘上配置同理，用同一时间戳的 `*.config.tgz`
还原，见 [backup-and-restore.md](./backup-and-restore.md#盘上配置)。

已建库首次升到 1.2.0 时会被**基线**到初始 schema 版本（结构本就已存在，不重跑创建），
之后的迁移从基线之上开始。全新空库则从头依次执行。

### 6.3 停止服务

```bash
docker compose --env-file deploy/.env -f deploy/docker-compose.yml down
```

如果需要连 MongoDB 和 Mosquitto 数据卷一起删除：

```bash
docker compose --env-file deploy/.env -f deploy/docker-compose.yml down -v
```

## 7. 运行期配置目录初始化

默认挂载的是仓库里的 `config-runtime/`。要让现场配置和代码分开（升级时直接替换代码目录），把配置
初始化到仓库**外**的目录，再在 `deploy/.env` 里让 compose 挂它：

```bash
cd /opt/navfleet
sh deploy/tools/init-runtime-assets.sh /srv/navfleet/config-runtime
# deploy/.env
CONFIG_RUNTIME_HOST_PATH=/srv/navfleet/config-runtime
```

脚本会创建：

- `fleet.json`
- `vehicles.json`
- `formations.json`
- `scenes.json`
- `scene-maps/`

如果目标文件已存在，脚本不会覆盖 JSON 配置；地图资源会按缺失文件补齐，重复运行是安全的。目标若就是
仓库自己的 `config-runtime/`，脚本会拒绝并说明。

- 这四个文件是仓库的**示范车队**（29 车 / 6 编队 / 6 场景），要换成现场自己的车辆与场景。
- `rules.json`、`codebook.json`、`notify.json`、`reports.json` 是可选的，脚本不复制：缺省时分别用
  内置的消息规则、内置码表、不外发、不发定时报表。
- 后端以 uid 1000 运行，会写这个目录（车辆向导、码表导入、场景上传）。Linux 上 bind mount 保留宿主
  属主，所以要 `chown -R 1000:1000 /srv/navfleet/config-runtime`；以 root 建的目录不改属主，这些写操作
  会以 EACCES 失败、接口返回 500。仓库自带的 `config-runtime/` 同理（4.1 上传后按需调整属主）。

## 8. 高德地图配置

GPS 地图需要高德地图浏览器 Key。编辑 `deploy/.env`：

```env
VITE_AMAP_KEY=你的Key
VITE_AMAP_SECURITY_JS_CODE=你的安全密钥
```

前端构建时会把这两个值写入静态资源，所以修改后需要重新构建：

```bash
docker compose --env-file deploy/.env -f deploy/docker-compose.yml up -d --build frontend nginx
```

## 9. Nginx 路由

HTTP 入口 `default.conf` 和 TLS 入口共用 `locations.conf` 路由表与 `upstreams.conf` 上游定义。
上游使用独立共享 zone，通过 Docker DNS `127.0.0.11` 动态解析，缓存有效期和解析超时均为 5 秒；
后端、前端容器更换地址后不必重建 nginx。代理健康检查同时覆盖后端存活探针和前端首页。

路由表负责：

- `/` 代理到 `frontend` 容器（并注入 SPA 安全响应头与高德地图作用域的 CSP）。
- `/api/` 代理到后端（边缘限流 ~30r/s）。
- `/health` 代理到后端存活探针。
- `/openapi.json` 代理到后端 OpenAPI 文档（后端侧已要求登录会话）。
- `/docs` 交互式 API 文档（Swagger UI，同源自带资源、无 CDN；同样要求登录会话）。
- `/ws` 代理到后端 WebSocket。
- `/scene-maps/` 代理到后端静态资源。

两个 nginx 容器（边缘与 `frontend`）都用 `nginxinc/nginx-unprivileged` 镜像，以 uid 101
运行、容器内监听 8080；宿主机端口仍由 `HTTP_HOST_PORT` 决定，对外不变。

四个安全响应头（`X-Frame-Options` / `X-Content-Type-Options` / `Referrer-Policy` / CSP）
只挂在 `location /` 内部，因为 nginx 的 `add_header` **不跨 location 继承** —— 加新路由时
要连头一起加，不能指望从 server 段继承下来。`frontend` 镜像自己也设前三个（这样它不挂在边缘
后面时依然正确），边缘用 `proxy_hide_header` 把上游那三个摘掉：否则客户端会各收到两遍，
而两处都不再是唯一权威，之后改其中一处会**看起来生效、实际没有**。`Cache-Control`
故意不摘 —— 镜像对 `/assets/` 发 `immutable`、对入口文档发 `no-store`，这个区分比边缘能
表达的更细。

> **`/metrics` 不再由边缘代理。** 该端点未鉴权，而「只放行内网 IP」在内网部署里是
> 自欺欺人 —— 所有客户端本来就都是内网地址。抓取方应在 compose 网络内直接访问
> `backend:3000/metrics`。
>
> `http://主机:8080/metrics` 返回的是 **200 + SPA 的 index.html**，不是 404——控制台用 web history，
> 任何未知路径都由 `try_files` 兜给 index.html。抓取端看到的是「解析失败」而不是干净的 404，排查时容易看错方向。判断
> 是否指错的办法是看响应体：是 HTML 就说明请求根本没到后端。

### 9.1 网络分段

compose 不再使用单一默认网络，而是三段：

| 网络   | 成员                | 说明                                   |
| ------ | ------------------- | -------------------------------------- |
| `edge` | nginx、web、backend | 唯一有宿主机端口映射的一段             |
| `data` | backend、mongo      | `internal: true`，mongo 无任何出网能力 |
| `bus`  | backend、mosquitto  | broker 段                              |

backend 是唯一同时在三段上的服务。实测：nginx 与 web **连 `mongo` /
`mosquitto` 的域名都解析不了**，backend 两者都能连通。

`bus` 没有设 `internal: true`：docker 会静默丢弃 internal 网络上的端口映射，而文档
里的本机演示要用 `127.0.0.1:1883`。若现场发布端都是远程车辆，删掉 mosquitto 的
`ports` 段并给 `bus` 加上 `internal: true` 即可。

### 9.2 启用 TLS

TLS 是一个**叠加文件**，不改动基础编排：

```bash
# 1) 准备证书：deploy/nginx/certs/{fullchain.pem,privkey.pem}
#    实验环境可生成自签名（浏览器会告警，仅供本地/内网试跑）：
sh deploy/tools/generate-dev-certs.sh navfleet.local   # 或服务器 IP，如 192.168.1.10（写成 IP SAN）

# 2) 带叠加文件启动
docker compose --env-file deploy/.env \
  -f deploy/docker-compose.yml -f deploy/docker-compose.tls.yml up -d
```

生效后：

| 项                               | 行为                                                                                                       |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `https://主机/`（宿主 443）      | 正常提供服务，HTTP/2                                                                                       |
| `http://主机:${HTTP_HOST_PORT}/` | **308** 重定向到 https（308 而非 301：保留方法与请求体，被重定向的 `POST /api/auth/login` 不会退化成 GET） |
| 会话 Cookie                      | 带 `Secure`（叠加文件把 `COOKIE_SECURE` **硬编码**为 true，不受 `.env` 里的旧值影响）                      |
| HSTS                             | 仅在 TLS 响应上出现（`map $scheme $hsts`），明文 HTTP 上不发送 —— RFC 6797 要求如此                        |
| TLS 版本                         | 只接受 1.2 / 1.3；1.1 及以下被拒（实测返回 `alert protocol version`）                                      |

想要经典的 80 → 443 跳转，把 `.env` 里的 `HTTP_HOST_PORT` 设为 `80`。
HTTPS 宿主端口可用 `HTTPS_HOST_PORT` 覆盖，跳转地址会带上这个端口（443 时不带）：叠加把它传给
nginx，`tls.conf` 作为模板在容器启动时渲染。

nginx 以 uid 101 运行，Linux 上 bind mount 保留宿主的属主和权限，所以 `privkey.pem` 必须对 uid 101
可读。`generate-dev-certs.sh` 以 root 运行时设为 640、属组 101，否则设为 644 并提示；换成正式证书
时同样处理（例如 `chgrp 101 privkey.pem && chmod 640 privkey.pem`），否则 nginx 读不到私钥、反复重启。

路由表只有一份：`deploy/nginx/locations.conf` 被明文入口与 TLS 入口共同 `include`，
所以不会出现「HTTP 加了一条路由、HTTPS 忘了加」这种没人会立刻发现的差异。

> 证书目录 `deploy/nginx/certs/` 已在 `.gitignore` 中：私钥不进仓库。生产请用组织
> CA 或 Let's Encrypt 签发的证书替换自签名文件 —— 自签名只提供加密、不提供身份
> 认证，能中间人劫持的一方同样能拿出一张自签证书。

#### 9.2.1 MQTT over TLS

上面那段是**边缘 nginx** 的 TLS，保护浏览器到控制台这一跳。broker 那一跳默认是明文 1883；
下面这个叠加给 **backend ↔ mosquitto** 加密。它**不对宿主发布 8883**，车辆仍按原来的方式连 broker，
要让车辆也走 TLS 见本节末尾。

```bash
# 1) 生成 lab CA + broker 服务端证书（deploy/mosquitto/certs/，已 gitignore）
sh deploy/tools/generate-mqtt-certs.sh            # 车辆也要走 TLS 时，追加服务器 IP/域名

# 2) 带叠加文件启动
docker compose --env-file deploy/.env \
  -f deploy/docker-compose.yml -f deploy/docker-compose.mqtt-tls.yml up -d
```

叠加做两件事：把 mosquitto 换到带 **8883 TLS 监听器**的配置（`mosquitto-tls.conf`，1883
保留给本机演示发布器），并让 backend 连 `mqtts://mosquitto:8883`、用 `MQTT_CA_FILE` 指向
的 CA 校验 broker 证书。鉴权模型不变 —— 账号口令仍由 entrypoint 现场生成，只是这次走在
加密信道里。

| 键                             | 作用                                                                       |
| ------------------------------ | -------------------------------------------------------------------------- |
| `MQTT_CA_FILE`                 | 后端要额外信任的 CA（私有/自签 broker 用）；公共 CA 签发的留空走系统信任库 |
| `MQTT_TLS_REJECT_UNAUTHORIZED` | 证书校验开关，默认 `true`，仅 lab 用不可信证书时临时设 `false`             |

两个键仅在 `MQTT_URL` 是 TLS 协议（`mqtts://` / `tls://`）时生效；明文 URL 下即使设了
`MQTT_CA_FILE` 也是空操作，不会半开一个 TLS。外接一台已有 TLS 的 broker 不必用这个叠加，
直接把 `.env` 的 `MQTT_URL` 设成 `mqtts://…`（必要时配 `MQTT_CA_FILE`）即可。

验证：`scripts/verify-stack.sh --mqtt-tls`。缺少证书时，先运行
`sh deploy/tools/generate-mqtt-certs.sh` 生成 lab 证书。脚本复用就绪探针
的 `mqtt:true` 作为端到端证明 —— 后端连的是 8883 TLS，就绪即代表握手 + CA 校验 + 鉴权全过；
再断言 broker 日志里出现 8883 监听器。

> 证书目录 `deploy/mosquitto/certs/` 同样已在 `.gitignore` 中。`generate-mqtt-certs.sh`
> 出的是 lab 自签 CA（服务端证书 SAN 含 `mosquitto`，即容器内主机名）；生产用组织 CA
> 签发的 broker 证书替换 `server.crt` / `server.key`，并把签发 CA 放进 `ca.crt`。
>
> CA 的签发私钥写在 `deploy/mosquitto/ca/`（也已 gitignore），不在任何容器的挂载里：拿到它就能签出
> 后端会信任的 broker 证书。backend 只挂 `ca.crt` 一个文件。mosquitto 以 uid 1883 读 `server.key`，
> 脚本的权限处理与上面 nginx 私钥相同。

**车辆也走 TLS**：叠加默认只加密 backend ↔ broker。要让车辆连 `mqtts://服务器:8883`，需要两步：
生成证书时把车辆使用的服务器地址写进 SAN（`sh deploy/tools/generate-mqtt-certs.sh 192.168.1.10
broker.example.lan`），并在 compose 里给 mosquitto 加一条 `ports: ["8883:8883"]`。车辆端信任
`ca.crt` 即可。

### 9.3 监控栈（Prometheus + Grafana）

同样是叠加文件，默认不启动：

```bash
# deploy/.env 里先设 GRAFANA_ADMIN_PASSWORD（留空则 compose 拒绝启动），
# 以及 MQTT_MONITOR_PASSWORD（mosquitto-exporter 连 broker 用，留空同样拒绝启动）
docker compose --env-file deploy/.env \
  -f deploy/docker-compose.yml -f deploy/docker-compose.monitoring.yml up -d
```

| 组件         | 地址               | 说明                                                 |
| ------------ | ------------------ | ---------------------------------------------------- |
| Grafana      | `http://主机:3001` | 已预置数据源与「NavFleet 车队监控」面板（18 个面板） |
| Prometheus   | `127.0.0.1:9090`   | **仅本机**：查询接口未鉴权                           |
| Alertmanager | `127.0.0.1:9093`   | **仅本机**：API 未鉴权，且能创建静默（= 能关掉告警） |

三者与 backend 同处一个 `monitoring` 网段，**够不到 mongo 和 mosquitto**。Prometheus
在网络内抓 `backend:3000/metrics` —— 这正是边缘 nginx 不代理 `/metrics` 的原因。

#### 容器侧 exporter（补运维盲区）

后端只报得了它自己看到的那部分（`navfleet_mongo_*` / `navfleet_mqtt_connected` 等）。数据库、
broker、边缘代理**自身**的状态，随监控叠加一起起的三个 exporter 来补：

| exporter                          | 抓取目标            | 补的盲区                               |
| --------------------------------- | ------------------- | -------------------------------------- |
| `percona/mongodb_exporter`        | `mongo`（data 段）  | Mongo 连接数、复制、asserts 等自身指标 |
| `sapcc/mosquitto-exporter`        | broker `$SYS/#`     | broker 侧客户端数 / 消息量 / 字节数    |
| `nginx/nginx-prometheus-exporter` | nginx `stub_status` | 边缘连接数 / 请求数                    |

要点：三者都**不对宿主暴露端口**，各自只接到需要的网段加 `monitoring`；Prometheus 多了
`mongodb` / `mosquitto` / `nginx` 三个 job，`alerts.yml` 相应多了三条 `up{job=…}==0` 规则
（exporter 抓不到即告警，共 **18 条**）。mosquitto-exporter 要读 `$SYS/#`，而订阅方/发布方都无此
权限，所以 broker entrypoint 只在 `MQTT_MONITOR_USERNAME` / `MQTT_MONITOR_PASSWORD` **都非空**时
才现场加一个只读 monitor 用户 —— 不启监控叠加就不加，基础 broker 一字不变。stub_status 走 nginx
容器内一个**不发布到宿主**的 8081 监听器（`stub-status.conf`，仅监控叠加挂载），边缘 8080 上没有它。

验证：`scripts/verify-stack.sh --monitoring`（需 `.env` 里 `GRAFANA_ADMIN_PASSWORD` +
`MQTT_MONITOR_PASSWORD`）。它起监控叠加后，轮询 Prometheus 断言四个 job（backend + 三个 exporter）
的 `up{job=…}==1`。

告警规则在 `deploy/prometheus/alerts.yml`，**18 条**（15 条应用指标 + 3 条 exporter 存活），全部写在
真实存在的指标上（`up{job=…}` 是 Prometheus 为每个抓取目标合成的存活信号）：
后端失联、Mongo/MQTT 断开、遥测写入积压、遥测被丢弃、**Mongo 连着却写失败**、摄入队列积压、
摄入削峰、摄入校验持续拒绝、设备数触顶、「连着 broker 但十分钟没消息」、过半车辆离线、
**WebSocket 消费端跟不上广播**、5xx 比例 >5%、p95 延迟 >1s，外加三个 exporter 抓不到。`for:` 都不为零 ——
MQTT 与 Mongo 本身带有界退避重连，几秒钟的断开是正常运行而不是该叫人起床的事。

#### 告警去哪：出厂接收器是空的

**这一点必须先说清，因为它决定你会不会收到通知。** Alertmanager 出厂配置里的接收器
**没有挂任何通知渠道**，于是：

- ✅ 你得到分组、去重、抑制、静默，以及 `127.0.0.1:9093` 上一个回答「现在什么在烧」的界面；
- ❌ 在你动手配置之前，**邮件 / 群消息 / 呼叫一个都不会发出去**。

这是刻意的：仓库无法知道你的邮件中继或群机器人地址，而**编一个**只会有两种结果 —— 要么每条
告警都报错，要么看起来配好了、实际发进虚空。后者正是这一版之前的状态：13 条规则一直在评估、
一直在 fire，而 Prometheus 根本没有 `alerting:` 段，没有任何接收端，文档却把它们写得像会通知人。

要真的收到通知，编辑 `deploy/alertmanager/alertmanager.yml`，取消其中标了 `↓ TO ENABLE ↓`
的两段之一（邮件或 webhook），然后 `docker compose … restart alertmanager`。口令用
`auth_password_file` 挂进去，不要内联 —— 内联会同时出现在仓库和 `docker inspect` 里。

路由口径：`severity=critical` 走单独一条路由（10s 成组、1h 重发），其余走默认（30s 成组、
4h 重发）；同一条规则同时有 critical 与 warning 在烧时，warning 被抑制 —— 一个降级的管线用
两个严重度各报一次，第二遍不增加任何信息。

Grafana 里也接了 Alertmanager 作为数据源，所以在同一个界面就能看到当前告警，不必知道
「还有另一个 UI 在另一个端口上」。

面板与数据源都是 **provisioned**：UI 里改了不会存活（`allowUiUpdates: false`），仓库里的
JSON 是唯一来源，否则新部署拿到的会是一个坏掉的面板。同理，告警规则**只在
`deploy/prometheus/alerts.yml` 里**：在 Grafana 里点出来的规则只存在于它自己的卷中。

### 9.4 备份自动化与恢复演练

```bash
docker compose --env-file deploy/.env \
  -f deploy/docker-compose.yml -f deploy/docker-compose.backup.yml up -d
```

`mongo-backup` 容器按 `BACKUP_INTERVAL_SECONDS` 循环 `mongodump`，按
`BACKUP_RETENTION_DAYS` 清理旧档，只删自己命名规则的文件（目录是宿主机挂载，可能有
别的东西）。它只接在 `data` 网段上，既碰不到 Web 层也没有出网能力。

「有备份」和「能恢复」是两件事。`deploy/tools/restore-drill.sh` 只证明后者：

```bash
deploy/tools/restore-drill.sh            # 默认取备份目录里最新的归档
deploy/tools/restore-drill.sh /path/to/fleet_monitor-20260830-030000.gz
```

备份目录取自 `BACKUP_HOST_PATH`（默认 `./backups`，相对 `deploy/` 解析），与
`docker-compose.backup.yml` 里那一行挂载同源。`deploy/tools/mongo-backup.sh` 的默认输出
目录也是它 —— 三者以前不同源：把 `BACKUP_HOST_PATH` 指到 NAS 的部署，容器备份进 NAS、
手动备份进 `deploy/backups`，而演练只查 `deploy/backups`，于是**备份好着、演练报告
「找不到归档」**。

它把归档用 `--nsFrom/--nsTo` 恢复到**临时库** `fleet_monitor_restore_drill`，逐集合对比
文档数，然后把临时库删掉 —— 全程不写生产库。只有「恢复成功且每个集合都非空」才返回 0。

实测输出：

```text
collection            restored     live
users                        1        1
alerts                      22       22
telemetry_ts            987532   987767
device_latest                6        6
DRILL PASSED: 4 collection(s) restored, none empty.
```

`telemetry_ts` 少 235 条是正常的：dump 期间车队还在继续上报。

### 9.5 GHCR 镜像发布

合并 release-please 的 release PR 后，`Release` workflow 会在打完 tag 之后直接调用
`publish-images.yml`，把 `navfleet-backend` 与 `navfleet-frontend` 推到
`ghcr.io/<owner>/`，标签为 `<x.y.z>`、`<x.y>`、`latest` 与短 sha。

镜像是**多平台**的（`linux/amd64` + `linux/arm64`，一个 image index，`docker pull` 按宿主机自动选），
并附带每平台的 **SBOM + provenance** 证明（buildx 生成、随镜像存进 GHCR 的 OCI referrers），供供应链审计
回答「镜像里装了什么」。镜像 index 还经 **cosign 无密钥签名**（keyless / OIDC）：workflow 用自己的 GitHub
OIDC 令牌向 Fulcio 换一张短期证书来签，签名进公开的 Rekor 透明日志，**仓库里不存任何长期密钥**，所以要
配置、要轮转、会泄漏的密钥都不存在。验证时要钉的签名者身份是 **workflow 本身**，而不是某把密钥：

```bash
cosign verify \
  --certificate-identity-regexp '^https://github.com/<owner>/NavFleet/\.github/workflows/publish-images\.yml@.*' \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com \
  ghcr.io/<owner>/navfleet-backend:<x.y.z>
```

Dockerfile 改动会触发 `image-smoke.yml` 在 PR 上做一次 **arm64 build-only（不推送）**，把跨架构构建的失败挡在发版之前。

**发布前需要在仓库 Settings → Secrets and variables → Actions 配好两个 secret**：

| Secret                       | 作用                                       |
| ---------------------------- | ------------------------------------------ |
| `VITE_AMAP_KEY`              | 高德地图浏览器 Key，**构建期**烘进前端镜像 |
| `VITE_AMAP_SECURITY_JS_CODE` | 与上面配套的安全密钥                       |

这是 Vite 的构建期变量，不是运行期环境变量 —— 镜像构建时没有它，跑起来的前端 GPS 地图
会显示「未配置 Key」提示（其余功能不受影响），且**必须重新构建镜像**才能补上，改容器
环境变量没有用。

需要为某个已有 tag 补发镜像时，手动触发即可：

```bash
gh workflow run publish-images.yml -f tag=v1.0.0
```

> 历史注意：该 workflow 早期用 `on: release: [published]` 触发，而 release-please 是用
> `GITHUB_TOKEN` 创建 Release 的 —— GitHub 的防循环规则不允许 `GITHUB_TOKEN` 产生的事件
> 触发其他 workflow，所以 v0.2.0 / v0.3.0 / v1.0.0 三个版本都没有自动产出镜像。现在改为
> 由 release job 直接 `workflow_call` 调用，不再依赖那条永远不会触发的链路。

### 9.6 控制台回滚

`frontend` 服务默认从源码构建控制台（`frontend/Dockerfile`）。新版本的控制台有问题、需要退回上一版时，
改用一个已发布的签名镜像，不重新构建：

```bash
cosign verify \
  --certificate-identity-regexp '^https://github.com/<owner>/NavFleet/\.github/workflows/publish-images\.yml@.*' \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com \
  ghcr.io/<owner>/navfleet-frontend:<x.y.z>

ROLLBACK_FRONTEND_IMAGE=ghcr.io/<owner>/navfleet-frontend:<x.y.z> \
docker compose --env-file deploy/.env -f deploy/docker-compose.yml \
  -f deploy/docker-compose.rollback.yml up -d frontend
```

`ROLLBACK_FRONTEND_IMAGE` 也可以写进 `deploy/.env`。叠加文件 `docker-compose.rollback.yml` 只替换 `frontend` 的镜像，
服务名、网络、健康检查与资源上限都继承基础文件，nginx 与 `depends_on` 不用改。回到当前源码：去掉这个叠加文件，
执行 `up -d --build frontend`。

只回滚控制台、不回滚后端时，旧控制台面对的是新后端：接口只增不改的版本之间可以这样做；跨越了接口变更的版本，
后端也要回到同一版本（同样用已发布的 `navfleet-backend:<x.y.z>` 镜像）。

回滚到 1.8.0 之前的版本时，镜像名是 `navfleet-console`（1.8.x 期间新版本也同时推送到这个名字）。
`navfleet-frontend` 名下 1.0.x 的标签是很早以前另一套界面，不要用作回滚目标。

## 10. MQTT 部署策略

### 使用内置 Mosquitto

默认：

```env
MQTT_URL=mqtt://mosquitto:1883
MQTT_HOST_PORT=1883
```

**broker 已关闭匿名访问**，凭据见 [4.2.1](#421-broker-凭据必填否则-compose-拒绝启动)。
端口只绑定在宿主机 `127.0.0.1`（此前是 `0.0.0.0`），所以局域网内的设备**不能**直接
用 `mqtt://服务器IP:1883` 接入；需要现场车辆直连时，把 mosquitto 的 `ports` 改回
`"${MQTT_HOST_PORT}:1883"`，并为车辆单独发一套发布凭据。

设备接入（改回全网段绑定后）：

```text
mqtt://服务器IP:1883   # 用户名/口令 = MQTT_PUBLISHER_*
```

### 使用外部 Broker

把后端连接改成外部地址：

```env
MQTT_URL=mqtt://外部BrokerIP:1883
MQTT_SUBSCRIBER_USERNAME=用户名
MQTT_SUBSCRIBER_PASSWORD=密码
```

内置 Mosquitto 仍会启动（compose 仍会校验它自己的四个凭据变量）。彻底不需要时，把
`mosquitto` 服务从 compose 中移除，或用 `docker compose up -d --scale mosquitto=0`。

## 11. 常见问题

### 构建基础镜像时报 `EOF` 或连接超时

若日志停在 `load metadata for docker.io/library/node:24-alpine`，并出现访问
`registry-1.docker.io` 或 `auth.docker.io` 的 `EOF`、连接重置或超时，失败的是 Docker 镜像下载链路，
还没有运行 Dockerfile 中的 npm 安装和源码构建。

先独立验证 Docker 引擎的访问：

```bash
docker pull node:24-alpine
```

若仍失败，检查 Docker Desktop 的代理设置、VPN、DNS 以及 Docker Hub 可达性。
终端可以访问网络不代表 Docker 引擎使用的代理也正常。使用镜像源时，只配置组织认可、能提供原始镜像的来源；
不要为解决下载问题关闭 TLS 校验或改用不明镜像。遇到限流或鉴权失败时检查登录状态与仓库权限。

`NPM_CONFIG_REGISTRY` 只影响 Dockerfile 中的 npm 包下载，不能解决基础镜像拉取失败。
`--allow-dirty` 只允许用当前工作区构建，也不会改变网络访问方式。

`scripts/verify-stack.sh` 在停止已有服务之前构建应用镜像并准备运行镜像。暂时性网络失败最多尝试三次，
源码错误、镜像标签不存在和鉴权失败不自动重试。镜像准备仍失败时，原有服务保持不变，
即使传入 `--down`、`--fresh` 或 `--purge` 也不会在此时停栈或删卷。
每次运行的诊断日志保存在独立临时目录，实际路径由脚本打印。

### 页面打开但没有车辆

这是正常空状态。车辆不会由 `vehicles.json` 自动生成，必须有 MQTT 数据、调试注入或 MongoDB 恢复数据。

### 无人值守大屏没有告警提示音

浏览器不允许一个**没有被交互过的文档**播放声音，这是自动播放策略，页面里绕不过去。
日常使用不受影响：控制台记住了「这台浏览器启用过声音」，之后任意一次点击或按键都会静默恢复，
所以坐在机器前的人第一次点任何东西时它就已经就绪了。

**真正会失效的只有一种部署：开机加载页面、之后几小时无人触碰的值班大屏。** 这种场景要在启动
浏览器时关掉该策略，例如 Chrome / Edge：

```bash
chromium --kiosk --autoplay-policy=no-user-gesture-required http://<console-host>/
```

不加这个参数时控制台不会假装正常：一旦真有告警级消息在「尚未获得交互」期间到达，
顶栏读数会立刻从「告警响应」变成「告警待就绪」并转为警示色，同时弹出一条可见提示 ——
听不到的告警至少不会同时是看不到的。

### mosquitto 报 `port is already allocated`

compose 把 1883 发布到宿主。同一台机器上如果另有一个 broker 容器占着 1883（例如为了联调临时
起的那种），compose 的 mosquitto 就永远起不来，而**报错只说端口被占，不说被谁占**。查占用者：

```bash
docker ps --format '{{.Names}} {{.Ports}}' | grep 1883
```

如果这台机器上的车辆都从远端连进来、不需要从宿主直连 broker，按第 10 节把 mosquitto 的
`ports` 段删掉即可 —— 容器之间仍走 `bus` 网络互通，不需要宿主端口。

### 修改车辆名称后页面没变

检查后端日志是否有配置重载记录：

```bash
docker compose --env-file deploy/.env -f deploy/docker-compose.yml logs -f backend
```

如果配置 JSON 写坏，后端会保留上一份可用配置并在日志中输出错误。

### 修改 OSM 后页面没变

后端会重新解析，但浏览器不会自动重新拉取 overlay。保存 `.osm` 后刷新页面。

### 宿主机 1883 被占用

修改 `deploy/.env`：

```env
MQTT_HOST_PORT=1884
```

然后重启：

```bash
docker compose --env-file deploy/.env -f deploy/docker-compose.yml up -d
```

设备改连：

```text
mqtt://服务器IP:1884
```

### 宿主机 8080 被占用

修改：

```env
HTTP_HOST_PORT=8081
```

然后重启 compose。

### MongoDB 密码改了以后后端连不上

`MONGO_INITDB_ROOT_PASSWORD` 只在 Mongo 数据卷首次初始化时生效。如果已经创建过数据卷，再改密码需要同步更新 Mongo 用户，或清空数据卷重新初始化：

```bash
docker compose --env-file deploy/.env -f deploy/docker-compose.yml down -v
docker compose --env-file deploy/.env -f deploy/docker-compose.yml up -d --build
```

清空数据卷会删除历史数据。
