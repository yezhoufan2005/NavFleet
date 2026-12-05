#!/usr/bin/env python3
"""Small standard-library adapters for verify-stack.sh's Compose and JSON data."""

import datetime
import json
import os
import re
import signal
import subprocess
import sys
from pathlib import Path
from urllib.parse import quote


def load(file):
    return json.loads(Path(file).read_text())


def rows(file):
    text = Path(file).read_text().strip()
    if not text:
        return []
    try:
        data = json.loads(text)
        return data if isinstance(data, list) else [data]
    except json.JSONDecodeError:
        return [json.loads(line) for line in text.splitlines() if line.strip()]


def redact(text, config):
    secrets = []
    environments = [os.environ]
    if Path(config).is_file():
        try:
            environments += [s.get("environment", {}) for s in load(config)["services"].values()]
        except (ValueError, KeyError):
            pass
    for env in environments:
        for key, value in env.items():
            if value and re.search(r"PASSWORD|SECRET|TOKEN|(?:URI|URL)$", key, re.I):
                secrets.append(str(value))
    for value in sorted(set(secrets), key=len, reverse=True):
        text = text.replace(value, "[redacted]")
        text = text.replace(json.dumps(value)[1:-1], "[redacted]")
    return re.sub(r"(\w+://)[^\s/@]+:[^\s/@]+@", r"\1[redacted]@", text)


def configuration(file, out):
    config = load(file)
    services = config["services"]
    backend = services["backend"]
    env = backend.get("environment", {})
    name = config.get("name", "")
    if not re.fullmatch(r"[a-z0-9][a-z0-9_-]*", name):
        raise ValueError("Compose 项目名称无效")
    for service in services.values():
        for port in service.get("ports", []):
            published = str(port.get("published", ""))
            if not published.isdigit() or not 1 <= int(published) <= 65535:
                raise ValueError("宿主端口必须是固定的有效端口，不能是动态端口或范围")
    def base(service, target):
        ports = [p for p in services[service].get("ports", []) if int(p["target"]) == target]
        if len(ports) != 1:
            raise ValueError(f"{service} 的宿主端口映射不唯一")
        port = ports[0]
        host = port.get("host_ip") or "127.0.0.1"
        if host == "0.0.0.0":
            host = "127.0.0.1"
        elif host == "::":
            host = "::1"
        if ":" in host:
            host = f"[{host}]"
        return f"http://{host}:{port['published']}"
    settings = {
        "project": name,
        "base": base("nginx", 8080),
        "mailpit": base("mailpit", 8025) if "mailpit" in services else "",
        "prometheus": base("prometheus", 9090) if "prometheus" in services else "",
        "services": list(services),
        "buildable": [name for name, service in services.items() if service.get("build")],
        "images": [service.get("image") or f"{name}-{svc}" for svc, service in services.items()
                   if service.get("build")],
        "backend_port": str(env.get("PORT", "3000")),
        "retention": int(env.get("TELEMETRY_RETENTION_SECONDS", 2592000)),
        "report_days": int(env.get("REPORT_MAX_RANGE_DAYS", 366)),
        "report_timeout": max(180, int(env.get("REPORT_QUERY_TIMEOUT_MS", 150000)) // 1000 + 30),
        "username": env.get("ADMIN_USERNAME", "admin"),
        "password": env.get("ADMIN_PASSWORD", ""),
        "config_root": next((v["source"] for v in backend.get("volumes", [])
                             if v.get("target") == env.get("CONFIG_ROOT_PATH", "/runtime-config")), ""),
    }
    if settings["retention"] <= 0 or settings["report_days"] <= 0:
        raise ValueError("历史保留期或报表窗口无效")
    if settings["config_root"]:
        directory = Path(settings["config_root"])
        if not directory.is_dir():
            raise ValueError("运行期配置挂载目录不存在")
        if "sim" in services:
            for required in ("vehicles.json", "scenes.json"):
                load(directory / required)
    Path(out).write_text(json.dumps(settings))


def states(file, config_file, out):
    config = load(config_file)["services"]
    result = {}
    for item in rows(file):
        service = item["Service"]
        if service in result:
            raise ValueError("单实例项目出现重复服务容器")
        state = str(item.get("State", "")).lower()
        health = str(item.get("Health") or "").lower()
        if state not in ("running", "created", "exited", "restarting", "paused", "removing", "dead"):
            raise ValueError(f"{service} 的容器状态未知")
        if health not in ("", "healthy", "starting", "unhealthy"):
            raise ValueError(f"{service} 的健康状态未知")
        # Dockerfile healthchecks are absent from compose config, but present in ps.
        expected_health = health != "" or bool(config.get(service, {}).get("healthcheck")) or service == "sim"
        result[service] = {
            "name": item.get("Name", ""), "id": item.get("ID", ""),
            "state": state, "health": health, "exit": int(item.get("ExitCode") or 0),
            "ready": state == "running" and (health == "healthy" if expected_health else True),
        }
    Path(out).write_text(json.dumps(result))


def state_check(file, purpose, services):
    data = load(file)
    pending = False
    for service in services:
        item = data.get(service)
        if purpose == "purgeable":
            return 0 if item and item["state"] in ("exited", "dead") else 1
        if purpose == "stopped":
            if item and item["state"] not in ("exited", "created"):
                return 1
            continue
        recovering = purpose == "platform-recovering" and service in ("backend", "frontend", "nginx")
        if item and (item["state"] in ("restarting", "dead", "paused", "removing")
                     or item["state"] == "exited" and (item["exit"] != 0 or purpose == "platform-recovering")
                     or item["health"] == "unhealthy" and not (recovering and item["state"] == "running")):
            print(f"{service} 异常：{item['state']} / {item['health']} / exit={item['exit']}")
            return 3
        if not item or not item["ready"]:
            pending = True
    return 1 if pending else 0


def plan(file, state_file, project, services):
    names = {f"{project}-{s}-1": s for s in services}
    names.update({v["name"]: s for s, v in load(state_file).items() if s in services})
    seen = set()
    mutation = False
    events = rows(file)
    if not events:
        raise ValueError("Compose 未返回机器可读启动计划")
    for event in events:
        identity, status, text = event.get("id", ""), event.get("status", ""), event.get("text", "")
        if status not in ("Working", "Done"):
            raise ValueError("Compose 启动计划含未知或失败事件")
        if identity.startswith("Container "):
            service = names.get(identity[len("Container "):])
            if service is None or text not in ("Running", "Waiting", "Healthy", "Creating", "Created",
                                               "Recreate", "Recreated", "Starting", "Started"):
                raise ValueError("Compose 容器计划未知，保留已有服务")
            seen.add(service)
            mutation |= text not in ("Running", "Waiting", "Healthy")
        elif identity.startswith(("Network ", "Volume ")) and text in ("Creating", "Created"):
            mutation = True
        else:
            raise ValueError("Compose 启动计划未知，保留已有服务")
    if not set(services).issubset(seen):
        raise ValueError("Compose 启动计划缺少依赖服务，保留已有服务")
    print("mutate" if mutation else "reuse")


def run(timeout, outfile, command):
    with open(outfile, "w") as output:
        child = subprocess.Popen(command, stdout=output, stderr=subprocess.STDOUT, start_new_session=True)
        def interrupted(signum, _frame):
            try:
                os.killpg(child.pid, signal.SIGTERM)
            except ProcessLookupError:
                pass
            try:
                child.wait(timeout=5)
            except subprocess.TimeoutExpired:
                os.killpg(child.pid, signal.SIGKILL)
                child.wait()
            sys.exit(128 + signum)
        signal.signal(signal.SIGINT, interrupted)
        signal.signal(signal.SIGTERM, interrupted)
        try:
            return child.wait(timeout=float(timeout))
        except subprocess.TimeoutExpired:
            os.killpg(child.pid, signal.SIGKILL)
            child.wait()
            output.write("\n命令超过截止时间\n")
            return 124


def facts(file, mode, args):
    data = load(file)
    if mode == "ready-response":
        checks = data.get("checks", {}) if isinstance(data, dict) else {}
        return 0 if isinstance(data, dict) and isinstance(checks, dict) and all(
            isinstance(data.get(name), bool) for name in ("ready", "degraded")) and all(
            isinstance(checks.get(name), bool) for name in ("store", "mongo", "mqtt", "config")) else 1
    if mode == "ready":
        checks = data.get("checks", {}) if isinstance(data, dict) else {}
        if not isinstance(checks, dict):
            return 1
        return 0 if isinstance(data, dict) and data.get("ready") is True and data.get("degraded") is False and all(
            checks.get(name) is True for name in ("store", "mongo", "mqtt", "config")) else 1
    if mode == "count":
        print(len(data[args[0]]))
    elif mode == "ids":
        print("\n".join(str(i[args[1]]) for i in data[args[0]]))
    elif mode == "device":
        print(next((str(i["deviceId"]) for i in data["devices"]
                    if i.get("online") and (i.get("errorCode") or {}).get("code") != 5701), ""))
    elif mode == "osm":
        print("\n".join(str(i["sceneId"]) for i in data["items"] if i.get("osmUrl")))
    elif mode == "pose":
        items = data.get("items", [])
        print(sum(isinstance((i.get("measurements") or {}).get("fusionLoc", {}).get("x"), (int, float))
                  for i in items), len(items))
    elif mode == "error":
        device = next((i for i in data["devices"] if i["deviceId"] == args[0]), {})
        print(device.get("errorCode", {}).get("code", "none"))
    elif mode == "sends":
        print(" ".join(sorted({i["channelId"] + ":" + i["status"] for i in data["items"]})))
    elif mode == "email":
        statuses = {i["status"] for i in data["items"] if i.get("channelType") == "email"}
        print("failed" if "failed" in statuses else "sent" if "sent" in statuses else "none")
    elif mode == "channels":
        print(sum(bool(i.get("enabled") and i.get("configured") and "critical" in i.get("severities", []))
                  for i in data["channels"]))
    elif mode == "prom":
        values = data.get("data", {}).get("result", [])
        print(values[0]["value"][1] if values else "none")
    elif mode == "available":
        return 0 if data.get("available") is True else 1
    return 0


def html(file, content_type=None):
    text = Path(file).read_text(errors="replace")
    if content_type is None:
        # wget -S combines response headers and the body in the private capture.
        types = re.findall(r"^\s*Content-Type:\s*([^\r\n]+)", text, re.I | re.M)
        content_type = types[-1] if types else ""
    return 0 if content_type.split(";", 1)[0].strip().lower() == "text/html" and re.search(
        r"<html\b[^>]*>.*</html\s*>", text, re.I | re.S) else 1


def main():
    op, *args = sys.argv[1:]
    if op == "run":
        return run(args[0], args[1], args[2:])
    if op == "config":
        configuration(*args)
    elif op == "field":
        value = load(args[0])[args[1]]
        print("\n".join(map(str, value)) if isinstance(value, list) else value)
    elif op == "states":
        states(*args)
    elif op == "check":
        return state_check(args[0], args[1], args[2:])
    elif op == "id":
        print((load(args[0]).get(args[1]) or {}).get("id", ""))
    elif op == "html":
        return html(*args)
    elif op == "sim":
        item = load(args[0]).get("sim")
        if len(args) > 1:
            print(item.get("id", "") if item else "")
        else:
            print("catchup" if item and item["state"] == "running" and not item["ready"]
                  else "live" if item and item["ready"] else "inactive")
    elif op == "plan":
        plan(args[0], args[1], args[2], args[3:])
    elif op == "redact":
        text = redact(Path(args[0]).read_text(errors="replace"), args[1])
        if len(args) > 2:
            Path(args[2]).write_text(text)
        else:
            print(text, end="")
    elif op == "login":
        settings = load(args[0])
        password = "rejected-on-purpose-" + os.urandom(20).hex() if len(args) > 2 else settings["password"]
        Path(args[1]).write_text(json.dumps({"username": settings["username"], "password": password}))
    elif op == "facts":
        return facts(args[0], args[1], args[2:])
    elif op == "quote":
        print(quote(args[0], safe=""))
    elif op == "window":
        now = datetime.datetime.now(datetime.timezone.utc)
        print((now - datetime.timedelta(seconds=int(args[0]))).strftime("%Y-%m-%dT%H:%M:%SZ"))
    elif op == "header":
        lines = Path(args[0]).read_text().splitlines()
        print(next((line.split(":", 1)[1].strip() for line in reversed(lines)
                    if line.lower().startswith(args[1].lower() + ":")), ""))
    else:
        raise ValueError("未知适配器操作")
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (ValueError, KeyError, TypeError, OSError) as error:
        # Input is configuration data, never code; do not print raw JSON or values.
        print(f"数据解析失败：{error if isinstance(error, ValueError) and not isinstance(error, json.JSONDecodeError) else type(error).__name__}", file=sys.stderr)
        sys.exit(1)
