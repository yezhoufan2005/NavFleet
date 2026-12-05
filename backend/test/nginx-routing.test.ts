import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const deploy = path.resolve(__dirname, "../../deploy");
const read = (name: string): string => readFileSync(path.join(deploy, name), "utf8");

describe("edge proxy service resolution", () => {
  it("resolves both service addresses at runtime with independent shared zones", () => {
    const config = read("nginx/upstreams.conf");
    expect(config).toMatch(/resolver 127\.0\.0\.11 valid=5s ipv6=off;/);
    expect(config).toMatch(/resolver_timeout 5s;/);
    expect(config).toMatch(
      /upstream backend\s*\{\s*zone backend 64k;\s*server backend:3000 resolve;/,
    );
    expect(config).toMatch(
      /upstream frontend\s*\{\s*zone frontend 64k;\s*server frontend:8080 resolve;/,
    );
    expect(read("docker-compose.yml")).toContain(
      "./nginx/upstreams.conf:/etc/nginx/conf.d/00-upstreams.conf:ro",
    );
    expect(read("nginx/default.conf")).toContain("include /etc/nginx/locations.conf;");
    expect(read("nginx/tls.conf")).toContain("include /etc/nginx/locations.conf;");
  });

  it("keeps the existing route URI suffixes and WebSocket forwarding", () => {
    const routes = read("nginx/locations.conf");
    const targets = Array.from(routes.matchAll(/proxy_pass\s+(\S+);/g), (match) => match[1]);
    expect(targets).toEqual([
      "http://backend",
      "http://backend",
      "http://backend/api/",
      "http://backend/health",
      "http://backend/openapi.json",
      "http://backend/docs",
      "http://backend/ws",
      "http://backend/scene-maps/",
      "http://frontend/",
    ]);
    expect(routes).toContain("proxy_set_header Upgrade $http_upgrade;");
    expect(routes).toContain('proxy_set_header Connection "upgrade";');
    expect(routes).toContain("proxy_set_header Host $http_host;");
    expect(routes).toContain("proxy_read_timeout 180s;");
    expect(routes).toContain("client_max_body_size 64m;");
  });

  it("checks both upstreams with bounded loopback health probes in HTTP and TLS", () => {
    const plain = read("docker-compose.yml");
    const tls = read("docker-compose.tls.yml");
    expect(plain).toContain(
      "wget -T 2 -qO /dev/null http://127.0.0.1:8080/health && wget -T 2 -qO /dev/null http://127.0.0.1:8080/",
    );
    expect(tls).toContain(
      "wget -T 2 -qO /dev/null --no-check-certificate https://127.0.0.1:8443/health && wget -T 2 -qO /dev/null --no-check-certificate https://127.0.0.1:8443/",
    );
  });
});
