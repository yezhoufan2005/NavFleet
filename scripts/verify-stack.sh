#!/usr/bin/env bash
# Stack startup and verification (Bash 3.2+ / Python 3). Cache builds and reuse unchanged services.
# Wait for backfill/live heartbeat before starting the platform. Protect running history work;
# failures/interruption preserve services and diagnostic logs. CLI usage below remains Chinese.
set -uo pipefail

usage() {
  printf '%s\n' \
    '用法：scripts/verify-stack.sh [参数]' \
    '' \
    '常用命令：' \
    '  scripts/verify-stack.sh                         缓存构建、按需起栈、完整演示验收' \
    '  scripts/verify-stack.sh --allow-dirty           明确允许从未提交的磁盘改动构建' \
    '  scripts/verify-stack.sh --start-only            起栈并等完整历史与所有服务就绪' \
    '  scripts/verify-stack.sh --no-build --start-only 复用镜像，快速重复启动' \
    '  scripts/verify-stack.sh --check-only            有限等待后验收已有栈' \
    '' \
    '参数：' \
    '  --start-only  跳过账号播种、模拟事件注入及业务验收；不跳过历史和依赖等待' \
    '  --no-build    不构建；应用镜像缺失时在停止服务前失败' \
    '  --recreate    显式重建容器并保留卷；默认不强制重建。挂载文件变化需明确使用此项' \
    '  --check-only  不构建、不起停容器、不播种、不注入；鉴权仍会产生会话和审计记录' \
    '  --no-mock     不叠加演示车队；已有模拟器回填仍受保护' \
    '  --no-seed     跳过演示账号、角色、组、会话与审计播种' \
    '  --mqtt-tls    叠加 MQTT TLS；证书缺失时先用 deploy/tools/generate-mqtt-certs.sh 生成' \
    '  --monitoring  叠加监控栈并验证所有 target' \
    '  --allow-dirty 明确允许从未提交的磁盘改动构建' \
    '  --fresh       先移除本项目容器，保留卷；与 --purge 互斥' \
    '  --purge       先删除本项目容器和全部卷；必须在终端输入准确项目名称确认' \
    '                已停止且拒绝回填的 sim 可经此确认手工恢复；运行中的回填仍优先保护' \
    '  --down        仅在正常完成后停栈并保留卷；失败或 Ctrl-C 不拆栈' \
    '  -h, --help    显示本帮助' \
    '' \
    '边界：已有 sim 正在回填时只等待，不执行 --fresh/--purge 或重建依赖。' \
    '      --check-only 与启动、构建、重建、清理参数冲突。默认完整历史，不提供缩短历史开关。' \
    '      NAVFLEET_PROJECT 指定项目（默认 navfleet）；配置来自 deploy/.env，shell 环境优先。'
}

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PROJECT="${NAVFLEET_PROJECT:-navfleet}"
ENV_FILE="$ROOT/deploy/.env"
HELPER="$ROOT/scripts/verify-stack.py"
DO_MOCK=1 DO_SEED=1 DO_DOWN=0 DO_FRESH=0 DO_PURGE=0 CHECK_ONLY=0
MQTT_TLS=0 MONITORING=0 ALLOW_DIRTY=0 START_ONLY=0 NO_BUILD=0 RECREATE=0
PASS=0 FAIL=0 SKIP=0 PURGE_CONFIRMED=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --down) DO_DOWN=1 ;;
    --no-mock) DO_MOCK=0 ;;
    --no-seed) DO_SEED=0 ;;
    --fresh) DO_FRESH=1 ;;
    --purge) DO_PURGE=1 ;;
    --check-only) CHECK_ONLY=1 ;;
    --allow-dirty) ALLOW_DIRTY=1 ;;
    --mqtt-tls) MQTT_TLS=1 ;;
    --monitoring) MONITORING=1 ;;
    --start-only) START_ONLY=1 ;;
    --no-build) NO_BUILD=1 ;;
    --recreate) RECREATE=1 ;;
    -h|--help) usage; exit 0 ;;
    *) printf '未知参数：%s\n' "$1"; exit 1 ;;
  esac
  shift
done
if [[ "$DO_FRESH" == 1 && "$DO_PURGE" == 1 ]] ||
  [[ "$CHECK_ONLY" == 1 && "$DO_DOWN$DO_FRESH$DO_PURGE$START_ONLY$NO_BUILD$RECREATE" != 000000 ]]; then
  printf '参数冲突：--fresh 与 --purge 互斥；--check-only 不能与启动、构建、重建或清理参数组合。\n'
  exit 1
fi
[[ "$PROJECT" =~ ^[a-z0-9][a-z0-9_-]*$ ]] || { printf '项目名称无效。\n'; exit 1; }
for tool in python3 docker curl; do
  command -v "$tool" >/dev/null 2>&1 || { printf '找不到 %s。\n' "$tool"; exit 1; }
done
umask 077
LOGDIR="$(mktemp -d "${TMPDIR:-/tmp}/navfleet-verify.XXXXXX")" || exit 1
CONFIG="$LOGDIR/config.json" SETTINGS="$LOGDIR/settings.json" STATE="$LOGDIR/state.json"
COOKIE="$LOGDIR/cookies" UP_LOG="$LOGDIR/startup.log" ATTEMPT_LOG="$LOGDIR/attempt.raw"
LOCK="/tmp/navfleet-verify-${PROJECT}.lock"
LOCKED=0 STAGE=预检 STAGE_AT=$SECONDS ACTIVE_PID='' ACTIVE_LOG='' PLATFORM_DEADLINE=''
py() { python3 -I "$HELPER" "$@"; }
bounded() {
  local result=0
  ACTIVE_LOG="$2"
  python3 -I "$HELPER" run "$@" &
  ACTIVE_PID=$!
  wait "$ACTIVE_PID" || result=$?
  ACTIVE_PID=''
  return "$result"
}
cleanup() {
  local status=$?
  # Cancel only this run's host CLI process group, never an existing container or simulator.
  if [[ -n "$ACTIVE_PID" ]]; then
    kill -TERM "$ACTIVE_PID" 2>/dev/null || true
    wait "$ACTIVE_PID" 2>/dev/null || true
    if [[ "$ACTIVE_LOG" != "$CONFIG" && -f "$ACTIVE_LOG" ]]; then
      py redact "$ACTIVE_LOG" "$CONFIG" >>"$UP_LOG"
    fi
  fi
  # Only credentials and raw responses are removed. Sanitized diagnostics remain private.
  for file in "$LOGDIR"/*; do
    [[ "$file" == *.log ]] || rm -f "$file"
  done
  if [[ "$LOCKED" == 1 ]]; then rm -f "$LOCK/owner"; rmdir "$LOCK" 2>/dev/null || true; fi
  if [[ "$status" != 0 ]]; then
    printf '\n阶段「%s」失败（耗时 %ss，退出码 %s）。保留服务；诊断日志：%s\n' "$STAGE" "$((SECONDS-STAGE_AT))" "$status" "$LOGDIR" >&2
  fi
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
stage() {
  printf '[完成] %s（%ss）\n' "$STAGE" "$((SECONDS-STAGE_AT))"
  STAGE="$1" STAGE_AT=$SECONDS
  printf '[开始] %s\n' "$STAGE"
}
fatal() { printf '%s\n' "$1" | tee -a "$UP_LOG" >&2; exit "${2:-1}"; }
ok() { printf '  通过 %s\n' "$1"; PASS=$((PASS+1)); }
bad() { printf '  失败 %s\n' "$1"; FAIL=$((FAIL+1)); }
skip() { printf '  跳过 %s（%s）\n' "$1" "$2"; SKIP=$((SKIP+1)); }
eq() { [[ "$2" == "$3" ]] && ok "$1" || bad "$1：期望 $2，实得 $3"; }
has() { [[ "$3" == *"$2"* ]] && ok "$1" || bad "$1"; }
field() { py field "$SETTINGS" "$1"; }
log_raw() { py redact "$1" "$CONFIG" >>"$2"; }
show_tail() { py redact "$1" "$CONFIG" | tail -30; }
COMPOSE_ARGS=(-f "$ROOT/deploy/docker-compose.yml")
[[ "$MQTT_TLS" == 0 ]] || COMPOSE_ARGS+=(-f "$ROOT/deploy/docker-compose.mqtt-tls.yml")
[[ "$MONITORING" == 0 ]] || COMPOSE_ARGS+=(-f "$ROOT/deploy/docker-compose.monitoring.yml")
[[ "$DO_MOCK" == 0 ]] || COMPOSE_ARGS+=(-f "$ROOT/deploy/docker-compose.demo.yml")
compose_capture() {
  local timeout="$1" file="$2"
  shift 2
  bounded "$timeout" "$file" docker compose --env-file "$ENV_FILE" -p "$PROJECT" "${COMPOSE_ARGS[@]}" "$@"
}
compose_logged() {
  local result=0
  compose_capture 300 "$ATTEMPT_LOG" "$@" || result=$?
  log_raw "$ATTEMPT_LOG" "$UP_LOG"
  [[ "$result" == 0 ]] || show_tail "$ATTEMPT_LOG"
  return "$result"
}
QUERY_TIMEOUT="${NAVFLEET_STATE_TIMEOUT_SECONDS:-30}"
HISTORY_TIMEOUT="${NAVFLEET_HISTORY_WAIT_SECONDS:-7200}"
READY_TIMEOUT="${NAVFLEET_READY_WAIT_SECONDS:-180}"
POLL="${NAVFLEET_POLL_SECONDS:-5}"
HTTP_TIMEOUT="${NAVFLEET_HTTP_TIMEOUT_SECONDS:-20}"
for value in "$QUERY_TIMEOUT" "$HISTORY_TIMEOUT" "$READY_TIMEOUT" "$POLL" "$HTTP_TIMEOUT"; do
  [[ "$value" =~ ^[1-9][0-9]*$ ]] || fatal '等待和请求超时必须是正整数秒。'
done
printf '[开始] 预检（project %s）；日志：%s\n' "$PROJECT" "$LOGDIR"
[[ -f "$ENV_FILE" ]] || fatal '缺少 deploy/.env；先复制 deploy/.env.example 并配置 MQTT_SUBSCRIBER_PASSWORD / MQTT_PUBLISHER_PASSWORD / JWT_SECRET / ADMIN_PASSWORD。'
for ((i=1; i<${#COMPOSE_ARGS[@]}; i+=2)); do
  [[ -f "${COMPOSE_ARGS[$i]}" ]] || fatal '缺少所选 Compose 配置文件。'
done
mkdir "$LOCK" 2>/dev/null || fatal "项目 ${PROJECT} 已有启动或验收进程持锁（${LOCK}）；先确认原进程已退出，不自动抢锁。"
LOCKED=1
printf '%s\n%s\n' "$$" "$LOGDIR" >"$LOCK/owner"
bounded "$QUERY_TIMEOUT" "$ATTEMPT_LOG" docker info || fatal 'Docker 未就绪或状态查询超时。'
bounded "$QUERY_TIMEOUT" "$ATTEMPT_LOG" docker compose version || fatal 'Docker Compose 不可用。'
compose_capture "$QUERY_TIMEOUT" "$CONFIG" config --format json || { show_tail "$CONFIG"; fatal 'Compose 配置解析失败。'; }
py config "$CONFIG" "$SETTINGS" || fatal '有效 Compose 配置、项目名称或宿主端口不符合要求。'
[[ "$(field project)" == "$PROJECT" ]] || fatal '有效 Compose 项目名称不匹配。'
BASE="$(field base)" MAILPIT_BASE="$(field mailpit)" PROM_BASE="$(field prometheus)"
if [[ "$START_ONLY" == 0 ]]; then
  [[ -n "$(field password)" ]] || fatal '有效 Compose 环境中缺少 ADMIN_PASSWORD，无法验收鉴权。'
fi
if [[ "$DO_SEED" == 1 && "$CHECK_ONLY" == 0 && "$START_ONLY" == 0 ]]; then
  command -v node >/dev/null 2>&1 && command -v npm >/dev/null 2>&1 || fatal '完整账号播种需要宿主 Node.js 和 npm；仅启动请用 --start-only。'
  [[ -f "$ROOT/node_modules/tsx/dist/cli.mjs" ]] || fatal '缺少宿主 tsx 依赖；先在仓库根执行 npm ci，或使用 --no-seed / --start-only。'
fi
if [[ "$MQTT_TLS" == 1 ]]; then
  for cert in ca.crt server.crt server.key; do
    [[ -f "$ROOT/deploy/mosquitto/certs/$cert" ]] || fatal '缺少 MQTT TLS 证书；先运行 sh deploy/tools/generate-mqtt-certs.sh。'
  done
fi
SERVICES=() PLATFORM_SERVICES=() DEPENDENCIES=(mongo mosquitto)
while IFS= read -r svc; do
  SERVICES+=("$svc")
  case "$svc" in mongo|mosquitto|sim|mailpit) ;; *) PLATFORM_SERVICES+=("$svc") ;; esac
done < <(field services)
[[ "$DO_MOCK" == 0 ]] || DEPENDENCIES+=(mailpit sim)

query_state() {
  local limit="${1:-$QUERY_TIMEOUT}"
  [[ "$limit" -le "$QUERY_TIMEOUT" ]] || limit="$QUERY_TIMEOUT"
  compose_capture "$limit" "$LOGDIR/ps.raw" ps --all --format json || {
    log_raw "$LOGDIR/ps.raw" "$UP_LOG"; show_tail "$LOGDIR/ps.raw"
    fatal 'Compose 状态查询失败或超时，停止后续操作。'
  }
  py states "$LOGDIR/ps.raw" "$CONFIG" "$STATE" || fatal 'Compose 状态不可识别，停止后续操作。'
}
sim_logs() {
  local limit="${1:-$QUERY_TIMEOUT}" result=0 id
  [[ "$limit" -le "$QUERY_TIMEOUT" ]] || limit="$QUERY_TIMEOUT"
  if [[ "$DO_MOCK" == 1 ]]; then
    compose_capture "$limit" "$LOGDIR/sim.raw" logs --no-color --no-log-prefix --tail 40 sim || result=$?
  else
    id="$(py sim "$STATE" id)"
    bounded "$limit" "$LOGDIR/sim.raw" docker logs --tail 40 "$id" || result=$?
  fi
  if [[ "$result" != 0 ]]; then
    log_raw "$LOGDIR/sim.raw" "$UP_LOG"; show_tail "$LOGDIR/sim.raw"
    fatal '无法读取模拟器的有界日志。'
  fi
  py redact "$LOGDIR/sim.raw" "$CONFIG" "$LOGDIR/sim.log"
  if grep -qiE '^\[sim\] refused:|CatchUpRefused|checkpoint.*(corrupt|refus)|refusing to regenerate|catch.up refused' "$LOGDIR/sim.log"; then
    show_tail "$LOGDIR/sim.log"
    fatal '模拟器拒绝回填；保留现场，不重启或清卷。' 3
  fi
}
check_state() {
  local result=0
  py check "$STATE" "$@" || result=$?
  if [[ "$result" == 3 ]]; then
    local limit="$QUERY_TIMEOUT" id
    if [[ -n "$PLATFORM_DEADLINE" ]]; then
      recovery_budget
      [[ "$limit" -le "$remaining" ]] || limit="$remaining"
    fi
    if [[ "$DO_MOCK" == 1 || -n "$(py sim "$STATE" id)" ]]; then sim_logs "$limit"; fi
    # OOM is not exposed by compose ps; inspect only after detecting a crash, not each poll.
    id="$(py sim "$STATE" id)"
    if [[ -n "$id" ]]; then
      if [[ -n "$PLATFORM_DEADLINE" ]]; then recovery_budget; limit="$remaining"; fi
      bounded "$limit" "$LOGDIR/oom.raw" docker inspect --format '{{.State.OOMKilled}} {{.State.ExitCode}}' "$id" || true
      log_raw "$LOGDIR/oom.raw" "$UP_LOG"
      [[ "$(<"$LOGDIR/oom.raw")" != true* ]] || printf '模拟器发生 OOM。\n' >&2
    fi
    fatal '容器退出、重启或健康检查失败；保留现场。' 3
  fi
  return "$result"
}
wait_ready() {
  local timeout="$1" history="$2" deadline last='' line result remaining pause
  shift 2
  deadline=$((SECONDS+timeout))
  while :; do
    remaining=$((deadline-SECONDS))
    [[ "$remaining" -gt 0 ]] || fatal "就绪等待超过 ${timeout}s，未继续播种或业务验收。"
    query_state "$remaining"
    result=0
    check_state ready "$@" || result=$?
    [[ "$result" != 0 ]] || return 0
    if [[ "$history" == 1 ]]; then
      remaining=$((deadline-SECONDS))
      [[ "$remaining" -gt 0 ]] || fatal "历史等待超过 ${timeout}s，未继续播种或业务验收。"
      sim_logs "$remaining"
      line="$(grep '^\[sim\]' "$LOGDIR/sim.log" | tail -1)"
      if [[ -n "$line" && "$line" != "$last" ]]; then printf '  %s\n' "$line"; last="$line"; fi
    fi
    remaining=$((deadline-SECONDS))
    [[ "$remaining" -gt 0 ]] || fatal "就绪等待超过 ${timeout}s，未继续播种或业务验收。"
    pause="$POLL"; [[ "$pause" -le "$remaining" ]] || pause="$remaining"
    sleep "$pause"
  done
}
stop_backend() {
  compose_logged stop backend || fatal '停止 backend 失败，未变更依赖。'
  query_state
  py check "$STATE" stopped backend || fatal 'backend 未确认停止，未变更依赖。'
}
query_state
PROTECTED=0
stopped_purge_candidate() {
  [[ "$DO_PURGE" == 1 ]] && py check "$STATE" purgeable sim
}
protect_catchup() {
  if ! stopped_purge_candidate && [[ "$DO_MOCK" == 1 || -n "$(py sim "$STATE" id)" ]]; then
    check_state ready sim || true
  fi
  if [[ "$(py sim "$STATE")" == catchup ]]; then
    PROTECTED=1
    printf '检测到已有 sim 正在回填；复用现有依赖，不执行 --fresh/--purge 或重建依赖。\n'
    [[ "$CHECK_ONLY" == 1 ]] || stop_backend
    stage 历史等待
    wait_ready "$HISTORY_TIMEOUT" 1 mongo mosquitto sim
  fi
}
# Reject an already crashing simulator before any operation can hide its original failure.
if stopped_purge_candidate; then
  printf '检测到已停止的 sim；仅在镜像准备成功且确认准确项目名后允许 --purge 手工恢复。\n'
elif [[ "$DO_MOCK" == 1 || -n "$(py sim "$STATE" id)" ]]; then
  check_state ready sim || true
  sim_logs
fi

network_failure() {
  if grep -qiE 'unauthorized|authentication required|pull access denied|manifest unknown|no matching manifest|toomanyrequests' "$ATTEMPT_LOG"; then return 1; fi
  grep -qiE 'EOF|ECONNRESET|ETIMEDOUT|EAI_AGAIN|connection reset|connection refused|TLS handshake timeout|i/o timeout|context deadline exceeded|network aborted|network connectivity|502 Bad Gateway|503 Service Unavailable|504 Gateway Timeout' "$ATTEMPT_LOG" &&
    grep -qiE 'load metadata|failed to resolve (source metadata|reference)|registry|https?://|failed to fetch .*token|failed to copy|npm (ERR!|error)|Pulling' "$ATTEMPT_LOG"
}
prepare_images() {
  local label="$1" attempt
  shift
  for attempt in 1 2 3; do
    printf '%s（第 %s/3 次）\n' "$label" "$attempt"
    if compose_capture 1800 "$ATTEMPT_LOG" "$@"; then log_raw "$ATTEMPT_LOG" "$UP_LOG"; return 0; fi
    log_raw "$ATTEMPT_LOG" "$UP_LOG"
    if [[ "$attempt" == 3 ]] || ! network_failure; then return 1; fi
    printf '暂时性网络错误，%ss 后重试；已有服务保持不变。\n' "$((attempt*2))"
    sleep "$((attempt*2))"
  done
}
preflight_failed() {
  printf '镜像准备失败，未停止或重建已有服务。\n'
  show_tail "$ATTEMPT_LOG"
  if grep -qiE 'load metadata|failed to resolve (source metadata|reference)|registry-1.docker.io|auth.docker.io|failed to fetch .*token|failed to copy|Pulling' "$ATTEMPT_LOG"; then
    printf 'Docker 镜像仓库访问失败，不是 npm 安装或源码错误。\n'
    printf '检查 Docker 引擎的代理、VPN、DNS 和可信镜像源。NPM_CONFIG_REGISTRY 不能解决 Docker Hub 的 EOF、限流或鉴权问题。\n'
  elif grep -qiE 'npm (ERR!|error)' "$ATTEMPT_LOG" && network_failure; then
    printf '构建阶段 npm 下载网络失败，可检查 NPM_CONFIG_REGISTRY。\n'
  fi
  exit 1
}

# Every request has a deadline. Responses are reused for status, body, headers and timing.
API_POLL=0
request() {
  local timeout="$1" result=0
  shift
  : >"$LOGDIR/response.json"
  : >"$LOGDIR/headers.raw"
  ACTIVE_LOG="$LOGDIR/http.raw"
  curl --disable --noproxy '*' --silent --show-error --connect-timeout 5 --max-time "$timeout" \
    -D "$LOGDIR/headers.raw" -o "$LOGDIR/response.json" -w '%{http_code} %{time_total} %{content_type}' \
    "$@" >"$LOGDIR/http-meta.raw" 2>"$LOGDIR/http.raw" &
  ACTIVE_PID=$!
  wait "$ACTIVE_PID" || result=$?
  ACTIVE_PID=''
  HTTP_META="$(<"$LOGDIR/http-meta.raw")"
  printf '%s\n' "$HTTP_META" >>"$LOGDIR/http.log"
  HTTP_CODE="${HTTP_META%% *}"
  HTTP_REST="${HTTP_META#* }" HTTP_TIME="${HTTP_META#* }"
  HTTP_TIME="${HTTP_TIME%% *}" HTTP_TYPE="${HTTP_REST#* }"
  if [[ "$result" != 0 ]]; then
    log_raw "$LOGDIR/http.raw" "$LOGDIR/http.log"
    [[ "$API_POLL" == 1 ]] || bad "HTTP 请求失败或超时（curl ${result}）"
    HTTP_CODE=000
    return 1
  fi
}
get() { request "$HTTP_TIMEOUT" "$@"; }
response() { [[ ! -f "$LOGDIR/response.json" ]] || python3 -I -c 'import pathlib,sys; print(pathlib.Path(sys.argv[1]).read_text())' "$LOGDIR/response.json"; }
facts() { py facts "$LOGDIR/response.json" "$@"; }
expect_get() { local label="$1" expected="$2"; shift 2; get "$@" || true; eq "$label" "$expected" "$HTTP_CODE"; }

recovery_budget() {
  remaining=$((PLATFORM_DEADLINE-SECONDS))
  [[ "$remaining" -gt 0 ]] || fatal "API 就绪等待超过 ${READY_TIMEOUT}s（HTTP ${HTTP_CODE:-未响应}）；依赖未全部就绪、代理或首页异常，未播种或登录。"
}
proxy_request() {
  local limit
  recovery_budget
  limit="$HTTP_TIMEOUT"; [[ "$limit" -le "$remaining" ]] || limit="$remaining"
  request "$limit" "$1"
}
proxy_ready() {
  PROXY_FAILED=0
  proxy_request "$BASE/health/ready" || return 1
  if [[ "$HTTP_CODE" != 200 ]]; then
    [[ "$HTTP_CODE" == 000 ]] || PROXY_FAILED=1
    return 1
  fi
  # A well-formed degraded backend response is not evidence of stale proxy addresses.
  if ! facts ready 2>>"$LOGDIR/http.log"; then
    facts ready-response 2>>"$LOGDIR/http.log" || PROXY_FAILED=1
    return 1
  fi
  READY="$(response)"
  proxy_request "$BASE/" || return 1
  if [[ "$HTTP_CODE" != 200 ]] || ! py html "$LOGDIR/response.json" "$HTTP_TYPE" 2>>"$LOGDIR/http.log"; then
    [[ "$HTTP_CODE" == 000 ]] || PROXY_FAILED=1
    return 1
  fi
}
proxy_command() {
  local id="$1" result=0
  shift
  recovery_budget
  bounded "$remaining" "$ATTEMPT_LOG" docker exec "$id" "$@" || result=$?
  log_raw "$ATTEMPT_LOG" "$UP_LOG"
  return "$result"
}
direct_upstreams_ready() {
  local id="$1" limit
  recovery_budget
  limit="$HTTP_TIMEOUT"; [[ "$limit" -le "$remaining" ]] || limit="$remaining"
  proxy_command "$id" wget -T "$limit" -qO- "http://backend:$(field backend_port)/health/ready" &&
    py facts "$ATTEMPT_LOG" ready 2>>"$UP_LOG" || return 1
  recovery_budget
  limit="$HTTP_TIMEOUT"; [[ "$limit" -le "$remaining" ]] || limit="$remaining"
  proxy_command "$id" wget -T "$limit" -qO- -S 'http://frontend:8080/' &&
    py html "$ATTEMPT_LOG" 2>>"$UP_LOG"
}
platform_state() {
  local purpose=ready
  [[ "$CHECK_ONLY" == 1 ]] || purpose=platform-recovering
  recovery_budget
  query_state "$remaining"
  ALL_READY=0
  check_state "$purpose" "${SERVICES[@]}" && ALL_READY=1
  # Never diagnose or signal a proxy while a simulator is catching up or refusing history.
  if [[ "$DO_MOCK" == 1 || -n "$(py sim "$STATE" id)" ]]; then
    recovery_budget
    sim_logs "$remaining"
    check_state "$purpose" sim || return 1
  fi
  check_state "$purpose" "${DEPENDENCIES[@]}" || return 1
  py check "$STATE" "$purpose" backend frontend
}
wait_platform() {
  local id changed proxy_ok pause attempted=0
  API_POLL=1
  while :; do
    if platform_state; then
      id="$(py id "$STATE" nginx)"
      changed=0 proxy_ok=0
      if [[ -n "$BEFORE_BACKEND" && -n "$(py id "$STATE" backend)" && "$BEFORE_BACKEND" != "$(py id "$STATE" backend)" ]] ||
        [[ -n "$BEFORE_FRONTEND" && -n "$(py id "$STATE" frontend)" && "$BEFORE_FRONTEND" != "$(py id "$STATE" frontend)" ]]; then changed=1; fi
      proxy_ready && proxy_ok=1
      if [[ "$CHECK_ONLY" == 0 && "$attempted" == 0 && -n "$BEFORE_NGINX" && "$id" == "$BEFORE_NGINX" ]] &&
        [[ "$changed" == 1 || "$PROXY_FAILED" == 1 ]] && direct_upstreams_ready "$id"; then
        attempted=1
        proxy_command "$id" nginx -t || { show_tail "$ATTEMPT_LOG"; fatal 'nginx 配置校验失败或超时，未重载；保留现场。'; }
        # Pin the signal to the surviving container, not a replacement created by another operator.
        if platform_state && [[ "$(py id "$STATE" nginx)" == "$id" ]]; then
          proxy_command "$id" nginx -s reload || { show_tail "$ATTEMPT_LOG"; fatal 'nginx 优雅重载失败或超时；保留现场。'; }
          printf '已校验并优雅重载存活的 nginx，等待代理恢复。\n'
        fi
        proxy_ok=0
      fi
      if [[ "$proxy_ok" == 1 && "$ALL_READY" == 1 ]]; then
        recovery_budget
        API_POLL=0
        ok 'API 就绪且未降级（store / mongo / mqtt / config）'
        ok '控制台首页返回 HTML（Content-Type / 页面内容）'
        PLATFORM_DEADLINE=''
        return 0
      fi
    fi
    recovery_budget
    pause="$POLL"; [[ "$pause" -le "$remaining" ]] || pause="$remaining"
    sleep "$pause"
  done
}
BEFORE_NGINX='' BEFORE_BACKEND='' BEFORE_FRONTEND=''

if [[ "$CHECK_ONLY" == 0 ]]; then
  if [[ "$NO_BUILD" == 0 ]]; then
    printf '构建依据 HEAD：'; git -C "$ROOT" log --oneline -1 2>/dev/null || true
    if [[ -n "$(git -C "$ROOT" status --porcelain 2>/dev/null)" && "$ALLOW_DIRTY" == 0 ]]; then
      fatal '工作树有未提交改动；确认没有并行编辑后用 --allow-dirty 从当前磁盘构建。'
    fi
  fi
  stage 镜像准备
  if [[ "$NO_BUILD" == 1 ]]; then
    while IFS= read -r image; do
      bounded "$QUERY_TIMEOUT" "$ATTEMPT_LOG" docker image inspect "$image" || fatal '--no-build 所需应用镜像缺失或查询失败，未停止已有服务。'
    done < <(field images)
  else
    prepare_images '缓存构建应用镜像' build || preflight_failed
  fi
  prepare_images '按需准备运行镜像' pull --ignore-buildable --policy missing || preflight_failed
  # Re-read after image preparation: another operator may have begun catch-up meanwhile.
  query_state
  protect_catchup
  if [[ "$PROTECTED" == 0 ]]; then
    if [[ "$DO_PURGE" == 1 ]]; then
      [[ -t 0 ]] || fatal '--purge 必须在交互终端确认准确项目名称；未删除任何资源。'
      printf '将删除项目 %s 的容器与全部卷（历史与模拟器状态不可恢复）。输入项目名称确认：' "$PROJECT"
      IFS= read -r confirmation || fatal '取消清卷。'
      [[ "$confirmation" == "$PROJECT" ]] || fatal '项目名称不匹配，取消清卷。'
      PURGE_CONFIRMED=1
    fi
    stage 依赖启动
    FORCE=(--no-build)
    [[ "$RECREATE" == 0 ]] || FORCE+=(--force-recreate)
    plan_result=0
    compose_capture "$QUERY_TIMEOUT" "$LOGDIR/plan.raw" --dry-run --progress json up -d "${FORCE[@]}" "${DEPENDENCIES[@]}" || plan_result=$?
    log_raw "$LOGDIR/plan.raw" "$UP_LOG"
    if [[ "$plan_result" != 0 ]]; then show_tail "$LOGDIR/plan.raw"; fatal 'Compose 启动计划失败；未变更依赖。'; fi
    PLAN="$(py plan "$LOGDIR/plan.raw" "$STATE" "$PROJECT" "${DEPENDENCIES[@]}")" || fatal 'Compose 启动计划不可识别；未变更依赖。'
    # This is the final guard before any dependency or volume lifecycle operation.
    query_state
    protect_catchup
    if [[ "$PROTECTED" == 0 ]]; then
      if [[ "$PLAN" == mutate || "$DO_FRESH" == 1 || "$DO_PURGE" == 1 ]]; then
        if [[ "$DO_PURGE" == 1 && "$PURGE_CONFIRMED" != 1 ]]; then fatal '未确认项目名称，未停止或删除服务。'; fi
        stop_backend
        query_state
        protect_catchup
        if [[ "$PROTECTED" == 0 ]]; then
          if [[ "$DO_PURGE" == 1 ]]; then compose_logged down -v || fatal '删除项目资源失败。'
          elif [[ "$DO_FRESH" == 1 ]]; then compose_logged down || fatal '移除项目容器失败。'; fi
          compose_logged up -d "${FORCE[@]}" "${DEPENDENCIES[@]}" || fatal '依赖启动失败。'
        fi
      else
        printf '启动计划确认依赖未变更，复用现有容器。\n'
      fi
    fi
  fi
  if [[ "$DO_MOCK" == 1 && "$PROTECTED" == 0 ]]; then
    stage 历史等待
    wait_ready "$HISTORY_TIMEOUT" 1 "${DEPENDENCIES[@]}"
  else
    wait_ready "$READY_TIMEOUT" 0 "${DEPENDENCIES[@]}"
  fi
  stage 平台就绪
  PLATFORM_FORCE=(--no-build --no-deps)
  [[ "$RECREATE" == 0 ]] || PLATFORM_FORCE+=(--force-recreate)
  PLATFORM_DEADLINE=$((SECONDS+READY_TIMEOUT))
  recovery_budget
  query_state "$remaining"
  BEFORE_NGINX="$(py id "$STATE" nginx)"
  BEFORE_BACKEND="$(py id "$STATE" backend)"
  BEFORE_FRONTEND="$(py id "$STATE" frontend)"
  recovery_budget
  result=0
  compose_capture "$remaining" "$ATTEMPT_LOG" up -d "${PLATFORM_FORCE[@]}" "${PLATFORM_SERVICES[@]}" || result=$?
  log_raw "$ATTEMPT_LOG" "$UP_LOG"
  [[ "$result" == 0 ]] || { show_tail "$ATTEMPT_LOG"; fatal '平台启动失败或超时。'; }
else
  protect_catchup
  stage 已有栈就绪
  if [[ "$DO_MOCK" == 1 ]]; then wait_ready "$HISTORY_TIMEOUT" 1 "${DEPENDENCIES[@]}"; fi
  PLATFORM_DEADLINE=$((SECONDS+READY_TIMEOUT))
fi

stage API就绪
wait_platform
for svc in "${SERVICES[@]}"; do ok "服务 ${svc} 就绪"; done

SEEDED=0
if [[ "$START_ONLY" == 0 && "$DO_SEED" == 1 && "$CHECK_ONLY" == 0 ]]; then
  stage 演示账号
  export SEED_BASE_URL="$BASE" ADMIN_USERNAME="$(field username)" ADMIN_PASSWORD="$(field password)"
  cd "$ROOT/backend" || fatal '无法进入后端目录。'
  seed_result=0
  bounded 300 "$LOGDIR/seed.raw" npm run seed:demo || seed_result=$?
  cd "$ROOT" || fatal '无法返回仓库根目录。'
  log_raw "$LOGDIR/seed.raw" "$LOGDIR/seed.log"
  if [[ "$seed_result" != 0 ]]; then
    show_tail "$LOGDIR/seed.raw"
    fatal 'seed:demo 失败或超时，中止后续验收。'
  fi
  ok 'seed:demo 完成'
  if [[ "$DO_MOCK" == 1 ]]; then
    compose_logged exec -T sim npx tsx sim/main.ts accounts || fatal '演示账号日期对齐失败。'
    ok '演示账号日期与历史对齐'
  fi
  SEEDED=1
fi

if [[ "$START_ONLY" == 0 ]]; then
  stage 业务验收
  expect_get '健康探针公开可访问' 200 "$BASE/health"
  for expected in '"ready":true' '"degraded":false' '"store":true' '"mongo":true' '"mqtt":true' '"config":true'; do
    has "就绪探针 ${expected}" "$expected" "$READY"
  done
  if [[ "$MQTT_TLS" == 1 ]]; then
    compose_capture "$QUERY_TIMEOUT" "$ATTEMPT_LOG" logs --no-color --tail 100 mosquitto || fatal '读取 TLS broker 日志失败。'
    log_raw "$ATTEMPT_LOG" "$UP_LOG"
    has 'broker 开启 8883 TLS 监听器' 'port 8883' "$(<"$ATTEMPT_LOG")"
    has 'backend 经 mqtts 就绪' '"mqtt":true' "$READY"
  fi
  for route in /api/fleet/snapshot /api/v1/alerts /api/scenes /openapi.json /docs /scene-maps/; do
    expect_get "未登录 ${route} 被拒" 401 "$BASE$route"
  done
  py login "$SETTINGS" "$LOGDIR/login.json" wrong
  get -H 'Content-Type: application/json' --data-binary "@$LOGDIR/login.json" "$BASE/api/auth/login" || true
  eq '错误口令登录被拒' 401 "$HTTP_CODE"
  py login "$SETTINGS" "$LOGDIR/login.json"
  get -c "$COOKIE" -H 'Content-Type: application/json' --data-binary "@$LOGDIR/login.json" "$BASE/api/auth/login" || fatal '管理员登录请求失败，中止后续鉴权验收。'
  [[ "$HTTP_CODE" == 200 ]] || fatal "管理员登录失败（HTTP ${HTTP_CODE}），中止后续鉴权验收。"
  ok '管理员登录成功'
  expect_get '会话信息' 200 -b "$COOKIE" "$BASE/api/auth/me"
  expect_get 'token 续签' 200 -b "$COOKIE" -c "$COOKIE" -X POST "$BASE/api/auth/refresh"

  expect_get '车队快照' 200 -b "$COOKIE" "$BASE/api/fleet/snapshot"
  SNAP="$(response)"
  has '快照带 devices 数组' '"devices"' "$SNAP"
  has '快照带 formations' '"formations"' "$SNAP"
  DEVICE_ID="$(facts device)" || fatal '车队快照数据无效。'
  DEVICES="$(facts count devices)" || fatal '车队快照缺少设备数组。'
  if [[ "$DO_MOCK" == 1 ]]; then
    [[ "$DEVICES" -gt 0 ]] && ok "快照有 ${DEVICES} 台设备" || bad '演示快照没有设备'
    [[ -n "$DEVICE_ID" ]] || fatal '演示车队没有可用于完整验收的在线非急停设备，不能验证摄入、历史与事件链路。'
  fi
  DEVICE_PATH="$(py quote "${DEVICE_ID:-unconfigured-device}")"
  expect_get '编队列表' 200 -b "$COOKIE" "$BASE/api/formations"
  expect_get '消息查询' 200 -b "$COOKIE" "$BASE/api/v1/alerts?status=active"
  expect_get '消息非法参数' 400 -b "$COOKIE" "$BASE/api/v1/alerts?severity=fatal"
  expect_get 'history 超上界' 400 -b "$COOKIE" "$BASE/api/v1/devices/$DEVICE_PATH/history?limit=99999"
  expect_get '场景列表' 200 -b "$COOKIE" "$BASE/api/scenes"
  SCENE_IDS="$(facts osm)" || fatal '场景列表数据无效。'
  for scene in $SCENE_IDS; do
    scene_path="$(py quote "$scene")"
    expect_get "场景 ${scene} OSM overlay" 200 -b "$COOKIE" "$BASE/api/scenes/$scene_path/overlay"
    has 'OSM overlay 带 lanelets' '"lanelets"' "$(response)"
  done

  if [[ "$DO_MOCK" == 1 && -n "$DEVICE_ID" ]]; then
    expect_get '历史落库' 200 -b "$COOKIE" "$BASE/api/v1/devices/$DEVICE_PATH/history?limit=5"
    HIST_N="$(facts count items)" || fatal '历史数据无效。'
    [[ "$HIST_N" -gt 0 ]] && ok '历史可查' || bad '历史为空'
    RETENTION="$(field retention)"
    PLAY_WINDOW="$RETENTION"; [[ "$PLAY_WINDOW" -le 86400 ]] || PLAY_WINDOW=86400
    FROM="$(py window "$PLAY_WINDOW")" NOW="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
    expect_get '回放历史' 200 -b "$COOKIE" "$BASE/api/v1/devices/$DEVICE_PATH/history?from=$FROM&to=$NOW&sampling=even"
    POSED="$(facts pose)" || fatal '回放数据无效。'
    [[ "${POSED%% *}" -gt 0 && "${POSED%% *}" == "${POSED##* }" ]] && ok "回放每帧带位姿（${POSED##* } 帧）" || bad "回放缺少位姿（${POSED}）"
    REPORT_WINDOW="$RETENTION" MAX_REPORT_SECONDS="$(($(field report_days)*86400))"
    [[ "$REPORT_WINDOW" -le "$MAX_REPORT_SECONDS" ]] || REPORT_WINDOW="$MAX_REPORT_SECONDS"
    FROM="$(py window "$REPORT_WINDOW")"
    request "$(field report_timeout)" -b "$COOKIE" "$BASE/api/v1/reports/availability?from=$FROM&to=$NOW&bucket=day" || true
    if [[ "$HTTP_CODE" == 200 ]] && facts available; then ok "保留窗口全车队可用率报表（${HTTP_TIME}s）"; else bad "保留窗口报表失败（HTTP ${HTTP_CODE}）"; fi
    expect_get '已消除消息史' 200 -b "$COOKIE" "$BASE/api/v1/alerts?status=cleared"
    facts count items >/dev/null || bad '消息史响应缺少 items 数组'

    if [[ "$CHECK_ONLY" == 1 ]]; then
      skip '模拟事件与实时外发' '--check-only'
    else
      expect_get '生效外发渠道配置' 200 -b "$COOKIE" "$BASE/api/v1/notify/config"
      NOTIFY_CHANNELS="$(facts channels)" || fatal '外发渠道配置数据无效。'
      INJECT_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
      if compose_logged exec -T sim npx tsx sim/main.ts inject "$DEVICE_ID" estop 1; then
        deadline=$((SECONDS+30)) INJECTED=none
        while [[ "$SECONDS" -lt "$deadline" ]]; do
          get -b "$COOKIE" "$BASE/api/fleet/snapshot" || break
          INJECTED="$(facts error "$DEVICE_ID")" || break
          [[ "$INJECTED" != 5701 ]] || break
          sleep 1
        done
        eq '模拟急停实时到达平台' 5701 "$INJECTED"
        SENDS='' EMAIL_STATUS=none deadline=$((SECONDS+45))
        while [[ "$NOTIFY_CHANNELS" -gt 0 && "$SECONDS" -lt "$deadline" ]]; do
          get -b "$COOKIE" "$BASE/api/v1/notify/log?deviceId=$DEVICE_PATH&from=$INJECT_AT" || break
          SENDS="$(facts sends)" || break
          EMAIL_STATUS="$(facts email)" || break
          [[ "$SENDS" != *:sent* && "$SENDS" != *:failed* ]] || break
          sleep 1
        done
        # Notification channels are deployment configuration, not fixed demo names.
        if [[ "$NOTIFY_CHANNELS" -gt 0 ]]; then
          has '本次消息实时外发送达' ':sent' "$SENDS"
          [[ "$SENDS" != *:failed* ]] || bad "本次消息有外发失败（${SENDS}）"
        else
          skip '实时外发送达' '没有已配置且订阅 critical 的启用渠道'
        fi
        if [[ "$EMAIL_STATUS" == sent ]]; then
          expect_get '邮件收件箱' 200 "$MAILPIT_BASE/api/v1/messages?limit=1"
          MAIL_N="$(py field "$LOGDIR/response.json" total)" || MAIL_N=0
          [[ "$MAIL_N" -gt 0 ]] && ok '邮件实时送达收件箱' || bad '外发已发邮件但收件箱为空'
        elif [[ "$EMAIL_STATUS" == failed ]]; then
          bad '本次邮件外发失败'
        else
          skip '邮件收件箱送达' '此刻没有邮件发送（渠道或静默配置）'
        fi
      else
        bad '模拟事件注入命令失败'
      fi
    fi
  else
    skip '历史、回放、报表与模拟事件' '--no-mock 或没有设备'
  fi

  if [[ "$SEEDED" == 1 ]]; then
    expect_get '演示用户' 200 -b "$COOKIE" "$BASE/api/v1/users"
    for username in zhaoyun wugang xujie; do has '演示用户已创建' "$username" "$(response)"; done
    expect_get '角色列表' 200 -b "$COOKIE" "$BASE/api/v1/rbac/roles"
    has '演示自定义角色已创建' '报码维护' "$(response)"
    expect_get '用户组列表' 200 -b "$COOKIE" "$BASE/api/v1/rbac/groups"
    has '演示现场运维组已创建' '现场运维组' "$(response)"
    has '演示账号管理组已创建' 'IT 支持组' "$(response)"
    expect_get '演示会话' 200 -b "$COOKIE" "$BASE/api/v1/users/zhaoyun/sessions"
    has '演示会话带浏览器 UA' 'Edg/131' "$(response)"
    has '演示会话带办公网地址' '10.20.3.21' "$(response)"
    expect_get '审计记录' 200 -b "$COOKIE" "$BASE/api/v1/audit?limit=20"
    AUDIT_N="$(facts count entries)" || AUDIT_N=0
    [[ "$AUDIT_N" -gt 0 ]] && ok '审计有记录' || bad '审计为空'
  else
    skip '演示账号播种' '--no-seed 或 --check-only'
  fi

  expect_get 'Swagger UI' 200 -b "$COOKIE" "$BASE/docs"
  has '/docs 是 Swagger UI 而非 SPA' 'swagger-ui' "$(response)"
  expect_get 'Swagger 同源契约' 200 -b "$COOKIE" "$BASE/docs/openapi.json"
  expect_get 'Swagger 同源 CSS' 200 -b "$COOKIE" "$BASE/docs/swagger-ui.css"
  expect_get '禁止 petstore 入口' 404 -b "$COOKIE" "$BASE/docs/index.html"
  expect_get 'OpenAPI 契约' 200 -b "$COOKIE" "$BASE/openapi.json"
  has 'OpenAPI 声明 3.1' '"openapi":"3.1' "$(response)"
  get -H 'Accept-Encoding: gzip' -b "$COOKIE" "$BASE/openapi.json" || true
  eq '边缘 JSON gzip' gzip "$(py header "$LOGDIR/headers.raw" content-encoding)"
  expect_get '边缘 metrics 为 SPA' 200 "$BASE/metrics"
  has '边缘 metrics 返回 HTML' 'text/html' "$HTTP_TYPE"
  BACKEND_PORT="$(field backend_port)"
  compose_capture "$QUERY_TIMEOUT" "$ATTEMPT_LOG" exec -T backend wget -T 10 -qO- "http://127.0.0.1:$BACKEND_PORT/metrics" || bad '读取容器内指标失败'
  INNER="$(<"$ATTEMPT_LOG")"
  for metric in 'navfleet_up 1' navfleet_devices_total navfleet_ingest_queue_depth; do has '容器内真实指标' "$metric" "$INNER"; done
  for route in / /devices "/devices/$DEVICE_PATH" /alerts /reports /admin /admin/system /admin/scenes /wall; do
    expect_get "SPA 深链 ${route}" 200 -b "$COOKIE" "$BASE$route"
    has 'SPA 深链返回 HTML' 'text/html' "$HTTP_TYPE"
  done
  expect_get '登出' 204 -b "$COOKIE" -X POST "$BASE/api/auth/logout"
  if [[ "$MONITORING" == 1 ]]; then
    expect_get 'Prometheus 健康探针' 200 "$PROM_BASE/-/healthy"
    for job in navfleet-backend mongodb mosquitto nginx; do
      deadline=$((SECONDS+90)) val=none
      while [[ "$SECONDS" -lt "$deadline" ]]; do
        get "$PROM_BASE/api/v1/query?query=up%7Bjob%3D%22$job%22%7D" || break
        val="$(facts prom)" || break
        [[ "$val" != 1 ]] || break
        sleep "$POLL"
      done
      eq "Prometheus target ${job}" 1 "$val"
    done
  fi
fi

[[ "$FAIL" == 0 ]] || fatal "验收失败：通过 ${PASS}，失败 ${FAIL}，跳过 ${SKIP}。"
if [[ "$DO_DOWN" == 1 ]]; then
  stage 正常完成停栈
  compose_logged down || fatal '正常验收后的停栈失败。'
fi
printf '\n[完成] %s（%ss）\n通过 %s，失败 %s，跳过 %s。项目：%s；日志：%s\n' "$STAGE" "$((SECONDS-STAGE_AT))" "$PASS" "$FAIL" "$SKIP" "$PROJECT" "$LOGDIR"
if [[ "$DO_DOWN" == 0 ]]; then
  printf '控制台：%s\nAPI 文档：%s/docs\n' "$BASE" "$BASE"
  [[ "$DO_MOCK" == 0 ]] || printf '邮件收件箱：%s\n演示车队持续实时上报。\n' "$MAILPIT_BASE"
  printf '停栈（保留卷）：'
  printf '%q ' docker compose --env-file "$ENV_FILE" -p "$PROJECT" "${COMPOSE_ARGS[@]}" down
  printf '\n'
fi
exit 0
