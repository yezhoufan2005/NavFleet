#!/usr/bin/env node
/**
 * Static deployment-wiring checks across Compose, nginx and image workflows. Valid syntax
 * in each file cannot prove that service names, mounts, limits and environment wiring agree.
 * No containers are started here; runtime verification belongs to scripts/verify-stack.sh.
 * Run node scripts/check-deploy-wiring.mjs; every check must pass for exit status zero.
 */
import { readFileSync, existsSync, readdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DEPLOY = join(ROOT, "deploy");

let pass = 0;
const failures = [];
const ok = (msg) => {
  pass += 1;
  console.log(`  ✓ ${msg}`);
};
const bad = (msg) => {
  failures.push(msg);
  console.log(`  ✗ ${msg}`);
};

const read = (p) => readFileSync(p, "utf8");

/**
 * Base and overlay Compose inventory.
 */
const composeFiles = readdirSync(DEPLOY)
  .filter((f) => /^docker-compose.*\.ya?ml$/.test(f))
  .sort();

/**
 * Read service keys at two-space indentation under services without adding a YAML dependency
 * solely for this static gate. This parser targets the repository's Compose formatting.
 */
const servicesOf = (text) => {
  const lines = text.split("\n");
  const start = lines.findIndex((l) => l === "services:");
  if (start < 0) return [];
  const names = [];
  for (let i = start + 1; i < lines.length; i += 1) {
    const l = lines[i];
    if (l.trim() === "" || l.startsWith("#")) continue;
    // Top-level indentation ends the services mapping.
    if (/^\S/.test(l)) break;
    const m = l.match(/^ {2}([A-Za-z0-9_-]+):\s*$/);
    if (m) names.push(m[1]);
  }
  return names;
};

const baseText = read(join(DEPLOY, "docker-compose.yml"));
const baseServices = servicesOf(baseText);

console.log("部署接线检查:\n");

// ---------------------------------------------------------------------------
// 1. nginx upstream hosts must name existing Compose services.
// ---------------------------------------------------------------------------
// An unresolved backend host in proxy_pass would fail only at nginx startup
// with host not found in upstream; catch the cross-file mismatch statically.
for (const conf of ["nginx/locations.conf", "nginx/default.conf", "nginx/tls.conf"]) {
  const p = join(DEPLOY, conf);
  if (!existsSync(p)) {
    bad(`${conf} 不存在`);
    continue;
  }
  const upstreams = [
    ...new Set([...read(p).matchAll(/proxy_pass\s+https?:\/\/([A-Za-z0-9_-]+)/g)].map((m) => m[1])),
  ];
  for (const host of upstreams) {
    if (baseServices.includes(host)) ok(`${conf} 的上游 ${host} 是 compose 服务`);
    else bad(`${conf} 的上游 ${host} 不是 compose 服务（现有：${baseServices.join(", ")}）`);
  }
}

// Named upstreams need runtime resolution as well as a valid Compose service name.
const dnsConfig = join(DEPLOY, "nginx/upstreams.conf");
if (!existsSync(dnsConfig)) {
  bad("nginx/upstreams.conf 不存在");
} else {
  const text = read(dnsConfig);
  if (
    /resolver\s+127\.0\.0\.11\s+[^;]*valid=[1-9]\d*s[^;]*;/.test(text) &&
    /resolver_timeout\s+[1-9]\d*s\s*;/.test(text)
  ) {
    ok("nginx 使用 Docker DNS，缓存与解析超时有明确时限");
  } else {
    bad("nginx 动态 DNS 缺少 Docker resolver、有限缓存或解析超时");
  }
  for (const [service, port] of [
    ["backend", 3000],
    ["frontend", 8080],
  ]) {
    const block = text.match(new RegExp(`upstream\\s+${service}\\s*\\{([^}]+)\\}`))?.[1] ?? "";
    const zone = new RegExp(`\\bzone\\s+${service}\\s+\\d+[km]?\\s*;`);
    const target = new RegExp(`\\bserver\\s+${service}:${port}\\s+resolve\\s*;`);
    if (baseServices.includes(service) && zone.test(block) && target.test(block)) {
      ok(`nginx 动态上游 ${service} 使用独立 zone 和服务端口 ${port}`);
    } else {
      bad(`nginx 动态上游 ${service} 的服务、zone、端口或 resolve 不匹配`);
    }
  }
  if (baseText.includes("./nginx/upstreams.conf:/etc/nginx/conf.d/00-upstreams.conf:ro")) {
    ok("nginx 动态上游配置在 HTTP/TLS 共用的 conf.d 中只读挂载");
  } else {
    bad("基础 Compose 缺少 nginx 动态上游的只读挂载");
  }
  if (
    /proxy_pass\s+http:\/\/(?:backend|frontend):\d+/.test(
      read(join(DEPLOY, "nginx/locations.conf")),
    )
  ) {
    bad("命名 nginx 上游不能在 proxy_pass 中重复指定端口");
  } else {
    ok("nginx 路由使用命名上游，端口由 upstream 管理");
  }
}

// ---------------------------------------------------------------------------
// 2. Replacement overlays must use existing service names.
// ---------------------------------------------------------------------------
// Compose merges mappings and appends ordinary lists; a replacement overlay
// cannot remove an inherited dependency simply by adding a differently named service.
// Monitoring, backup and demo overlays intentionally add services and are allowlisted.
const ADDITIVE = new Set([
  "docker-compose.monitoring.yml",
  "docker-compose.backup.yml",
  "docker-compose.demo.yml",
]);
for (const f of composeFiles) {
  if (f === "docker-compose.yml") continue;
  const svcs = servicesOf(read(join(DEPLOY, f)));
  if (ADDITIVE.has(f)) {
    ok(`${f} 是新增型叠加（${svcs.join(", ")}），跳过复用检查`);
    continue;
  }
  for (const s of svcs) {
    if (baseServices.includes(s)) ok(`${f} 覆盖的服务 ${s} 在基础编排里`);
    else bad(`${f} 引入了新服务 ${s} —— 覆盖型叠加必须复用基础服务名，否则会同时拉起两套`);
  }
}

// ---------------------------------------------------------------------------
// 3. Compose and publishing Dockerfile paths must exist.
// ---------------------------------------------------------------------------
for (const f of composeFiles) {
  for (const m of read(join(DEPLOY, f)).matchAll(/^\s*dockerfile:\s*(\S+)\s*$/gm)) {
    const rel = m[1];
    if (existsSync(join(ROOT, rel))) ok(`${f} 引用的 ${rel} 存在`);
    else bad(`${f} 引用的 dockerfile 不存在：${rel}`);
  }
}
const publish = join(ROOT, ".github/workflows/publish-images.yml");
for (const m of read(publish).matchAll(/^\s*dockerfile:\s*(\S+)\s*$/gm)) {
  const rel = m[1];
  if (existsSync(join(ROOT, rel))) ok(`publish-images 引用的 ${rel} 存在`);
  else bad(`publish-images 引用的 dockerfile 不存在：${rel}`);
}

// ---------------------------------------------------------------------------
// 4. Upstream images must carry versioned tags, not latest.
// ---------------------------------------------------------------------------
// Floating tags make identical Compose files produce different, harder-to-diagnose deployments.
for (const f of composeFiles) {
  for (const m of read(join(DEPLOY, f)).matchAll(/^\s*image:\s*(\S+)/gm)) {
    const image = m[1];
    if (/:latest$/.test(image) || !image.includes(":")) bad(`${f} 的镜像未钉版本：${image}`);
    else ok(`${f} 的镜像已钉版本：${image}`);
  }
}

// ---------------------------------------------------------------------------
// 5. Every Compose variable must be documented in the example environment inventory.
// ---------------------------------------------------------------------------
// A missing variable either silently takes a default or makes required interpolation fail;
// the deployment inventory should expose it before startup.
const envExample = read(join(DEPLOY, ".env.example"));
const declared = new Set([...envExample.matchAll(/^([A-Z][A-Z0-9_]*)=/gm)].map((m) => m[1]));
const referenced = new Set();
for (const f of composeFiles) {
  for (const m of read(join(DEPLOY, f)).matchAll(/\$\{([A-Z][A-Z0-9_]*)/g)) referenced.add(m[1]);
}
const undeclared = [...referenced].filter((v) => !declared.has(v)).sort();
if (undeclared.length === 0) ok(`compose 引用的 ${referenced.size} 个变量都在 .env.example 里`);
else bad(`.env.example 缺少 compose 引用的变量：${undeclared.join(", ")}`);

// ---------------------------------------------------------------------------
// 6. Repository-relative bind sources must exist.
// ---------------------------------------------------------------------------
// A missing bind source may become an empty directory instead of the intended config file.
//
// Only intentionally gitignored assets may be absent in a clean checkout,
// such as private certificate directories; local files do not prove repository completeness.
// Use gitignore as the exemption source rather than hardcoding each certificate path,
// so an accidentally uncommitted, nonignored mount still fails.
//
// Check both directory spellings: without a trailing slash, a missing path
// may not match a directory-only gitignore rule.
// This matters specifically on clean checkouts without the private directory.
const ignored = (rel) => {
  const target = join("deploy", rel);
  return ["", "/"].some(
    (suffix) =>
      spawnSync("git", ["check-ignore", "-q", target + suffix], { cwd: ROOT }).status === 0,
  );
};
for (const f of composeFiles) {
  for (const m of read(join(DEPLOY, f)).matchAll(/^\s*-\s+(\.\/[^:\s]+):/gm)) {
    const rel = m[1];
    // Interpolated sources are not statically resolvable; the backup directory is created on use.
    if (rel.includes("$")) continue;
    if (existsSync(join(DEPLOY, rel))) ok(`${f} 挂载的 ${rel} 存在`);
    else if (ignored(rel)) ok(`${f} 挂载的 ${rel} 刻意不入库（gitignore），跳过`);
    else bad(`${f} 挂载了不存在的路径：${rel}（docker 会静默建一个空目录）`);
  }
}

// ---------------------------------------------------------------------------
// 7. Every nginx include must have a matching container mount.
// ---------------------------------------------------------------------------
// An unmounted include fails nginx startup with open() failed;
// check includes from locations.conf, default.conf and the TLS template
// against container destinations in all Compose files,
// including the shared locations file itself.
const mountTargets = new Set();
for (const f of composeFiles) {
  for (const m of read(join(DEPLOY, f)).matchAll(/:\s*(\/etc\/nginx\/[A-Za-z0-9_.-]+):ro\b/g)) {
    mountTargets.add(m[1]);
  }
}
const includeTargets = new Set();
for (const conf of ["nginx/locations.conf", "nginx/default.conf", "nginx/tls.conf"]) {
  const p = join(DEPLOY, conf);
  if (!existsSync(p)) continue;
  for (const m of read(p).matchAll(/^\s*include\s+(\/etc\/nginx\/\S+?);/gm)) {
    includeTargets.add(m[1]);
  }
}
for (const target of includeTargets) {
  if (mountTargets.has(target)) ok(`nginx include 的 ${target} 有对应的 volume 挂载`);
  else
    bad(
      `nginx include 了 ${target} 但没有任何 compose 把文件挂到该路径（nginx 启动会 open() 失败）`,
    );
}

// 8. Body limits and timeouts must match the console's actual request paths,
// not merely a similarly named location block. Default nginx limits are smaller than
// the backend JSON/upload caps and report timeout. Resolve fleetApi.ts paths using
// nginx precedence: first matching regex, otherwise longest prefix,
// so both versioned and unversioned routes receive the intended limits.
{
  const locations = read(join(DEPLOY, "nginx/locations.conf"));
  const toBytes = (v) => {
    const m = String(v)
      .trim()
      .toLowerCase()
      .match(/^(\d+)\s*([km]?)b?$/);
    if (!m) return Number.NaN;
    return Number(m[1]) * (m[2] === "m" ? 1024 * 1024 : m[2] === "k" ? 1024 : 1);
  };
  const toSeconds = (v) => {
    const m = String(v ?? "").match(/^(\d+)(ms|s|m)?$/);
    if (!m) return Number.NaN;
    const n = Number(m[1]);
    return m[2] === "ms" ? n / 1000 : m[2] === "m" ? n * 60 : n;
  };
  // Top-level location modifier, match expression and body.
  const blocks = [
    ...locations.matchAll(/^location\s+(=|~\*?|\^~)?\s*(\S+)\s*\{([\s\S]*?)^\}/gm),
  ].map((m) => ({ modifier: m[1] ?? "", match: m[2], body: m[3] }));
  const blockFor = (path) => {
    const exact = blocks.find((b) => b.modifier === "=" && b.match === path);
    if (exact) return exact;
    const prefixes = blocks
      .filter((b) => (b.modifier === "" || b.modifier === "^~") && path.startsWith(b.match))
      .sort((a, b) => b.match.length - a.match.length);
    if (prefixes[0]?.modifier === "^~") return prefixes[0];
    const regex = blocks.find(
      (b) =>
        b.modifier.startsWith("~") &&
        new RegExp(b.match, b.modifier === "~*" ? "i" : "").test(path),
    );
    return regex ?? prefixes[0] ?? null;
  };
  const directive = (block, name) =>
    block?.body.match(new RegExp(`^\\s*${name}\\s+(\\S+);`, "m"))?.[1] ?? null;

  const fleetApi = read(join(ROOT, "frontend/src/lib/fleet/fleetApi.ts"));
  const assetPath =
    fleetApi
      .match(/`(\/api\/[^`]*\/scenes\/)\$\{[^}]+\}(\/asset\/)\$\{[^}]+\}`/)
      ?.slice(1)
      .join("demo-scene") + "backdrop";
  const reportPath = fleetApi.match(/`(\/api\/[^`$]*\/reports\/availability)/)?.[1];
  const jsonPath = fleetApi.match(/"(\/api\/[^"]*\/codebook)"/)?.[1];

  const scenesSrc = read(join(ROOT, "backend/src/routes/scenes.ts"));
  const rawLimit = scenesSrc.match(/const RAW_LIMIT = "([^"]+)"/)?.[1];
  const appSrc = read(join(ROOT, "backend/src/app.ts"));
  const jsonLimit = appSrc.match(/express\.json\(\{ limit: "([^"]+)" \}\)/)?.[1];
  const configSrc = read(join(ROOT, "backend/src/config.ts"));
  const reportTimeoutMs = Number(
    configSrc.match(/REPORT_QUERY_TIMEOUT_MS:\s*envInt\(([\d_]+)/)?.[1]?.replace(/_/g, ""),
  );

  const limits = [
    [assetPath, rawLimit, "底图上传（RAW_LIMIT）"],
    [jsonPath, jsonLimit, "JSON 请求体（express.json）"],
    [reportPath, jsonLimit, "报表接口的 JSON 请求体"],
  ];
  for (const [path, backend, label] of limits) {
    if (!path || path.includes("undefined")) {
      bad(`从 fleetApi.ts 读不到 ${label} 用的请求路径`);
      continue;
    }
    const block = blockFor(path);
    const edge = directive(block, "client_max_body_size");
    if (!backend) bad(`读不到后端的 ${label} 上限`);
    else if (!block) bad(`nginx 没有 location 能匹配 ${path}`);
    else if (!edge)
      bad(
        `${path} 落进的 nginx 块（${block.match}）没设 client_max_body_size（默认 1 MB < 后端 ${backend}）`,
      );
    else if (toBytes(edge) !== toBytes(backend))
      bad(
        `${path} 落进的 nginx 块（${block.match}）上限 ${edge} 与后端 ${label} ${backend} 不一致`,
      );
    else ok(`${path} 的 nginx 上限与后端 ${label} 一致（${backend}）`);
  }

  if (!reportPath || !Number.isFinite(reportTimeoutMs)) {
    bad("读不到报表请求路径或后端 REPORT_QUERY_TIMEOUT_MS 默认值");
  } else {
    const block = blockFor(reportPath);
    const edge = toSeconds(directive(block, "proxy_read_timeout") ?? "60s");
    if (edge * 1000 <= reportTimeoutMs)
      bad(
        `${reportPath} 落进的 nginx 块读超时 ${edge}s 不长于后端报表查询超时 ${reportTimeoutMs / 1000}s，慢报表会在边缘 504`,
      );
    else
      ok(`${reportPath} 的 nginx 读超时 ${edge}s 长于后端报表查询超时 ${reportTimeoutMs / 1000}s`);
  }
}

// 9. Configurable backend variables must actually enter the backend container.
// There is no env_file; only environment keys are passed through.
// Compare backend config-schema keys, not every variable for nginx, Grafana or backups
// from the example deployment environment.
{
  const configSrc = read(join(ROOT, "backend/src/config.ts"));
  const schemaStart = configSrc.indexOf("const configSchema = z.object({");
  const schema = configSrc.slice(schemaStart, configSrc.indexOf("\n});", schemaStart));
  const backendKeys = [...schema.matchAll(/^ {2}([A-Z][A-Z0-9_]*):/gm)].map((m) => m[1]);
  const compose = read(join(DEPLOY, "docker-compose.yml"));
  const serviceAt = compose.indexOf("\n  backend:\n");
  const envAt = compose.indexOf("\n    environment:\n", serviceAt);
  const envEnd = compose.slice(envAt + 1).search(/\n {4}[a-z_]+:/);
  const envBlock = compose.slice(envAt, envEnd < 0 ? undefined : envAt + 1 + envEnd);
  const passed = new Set([...envBlock.matchAll(/^ {6}([A-Z][A-Z0-9_]*):/gm)].map((m) => m[1]));
  const documented = new Set(
    [...envExample.matchAll(/^#?\s*([A-Z][A-Z0-9_]*)=/gm)].map((m) => m[1]),
  );
  if (serviceAt < 0 || envAt < 0 || backendKeys.length === 0) {
    bad("读不到 backend 的 env schema 或 compose 的 backend environment 块");
  } else {
    const missing = backendKeys.filter((k) => documented.has(k) && !passed.has(k));
    if (missing.length === 0)
      ok(
        `.env.example 里的 ${backendKeys.filter((k) => documented.has(k)).length} 个后端变量都传进了 backend 容器`,
      );
    else bad(`.env.example 写了、compose 却没传给 backend 的变量：${missing.join(", ")}`);
  }
}

console.log(`\n通过 ${pass} · 失败 ${failures.length}`);
if (failures.length) {
  console.error("\n部署接线检查未通过：");
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
