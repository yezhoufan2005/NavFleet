import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const check = (files: Record<string, string>) => {
  const root = mkdtempSync(path.join(tmpdir(), "navfleet-doc-links-"));
  roots.push(root);
  for (const [name, content] of Object.entries(files)) {
    const target = path.join(root, name);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, content);
  }
  return spawnSync(
    process.execPath,
    [path.resolve(__dirname, "../../scripts/check-markdown-links.mjs"), "--root", root],
    { encoding: "utf8", timeout: 10_000 },
  );
};

describe("documentation link gate", () => {
  it("checks relative paths, Chinese anchors and duplicate headings", () => {
    const result = check({
      "README.md": "# 项目\n[使用](docs/guides/operator.md#消息处置)\n",
      "docs/guides/operator.md":
        "# 使用\n## 消息处置\n[第二概念](../reference/glossary.md#%E6%A6%82%E5%BF%B5-1)\n",
      "docs/reference/glossary.md": "# 概念\n# 概念\n",
    });
    expect(result.status, result.stderr).toBe(0);
  });
  it("supports reference links and angle-delimited filenames", () => {
    const result = check({
      "README.md": '[说明][manual]\n[manual]: <docs/space name.md> "说明"\n[manual]\n',
      "docs/space name.md": "# 文档\n",
    });
    expect(result.status, result.stderr).toBe(0);
  });
  it("does not interpret fenced or inline examples as navigation", () => {
    const result = check({
      "README.md": "# 使用\n```md\n[示例](missing.md#不存在)\n```\n`[示例](missing.md)`\n",
    });
    expect(result.status, result.stderr).toBe(0);
  });
  it("rejects missing local files and gives the source line", () => {
    const result = check({ "README.md": "# 文档\n[指南](docs/missing.md)\n" });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("README.md:2 目标不存在");
  });
  it("rejects obsolete anchors even when the file exists", () => {
    const result = check({
      "README.md": "[指南](docs/guide.md#旧标题)",
      "docs/guide.md": "# 新标题\n",
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("标题锚点不存在");
  });
  it("checks indented links inside raw HTML tables rather than treating them as code", () => {
    const result = check({
      "README.md":
        '<table>\n  <tr>\n    <td><a href="missing.md">文档</a></td>\n  </tr>\n</table>\n',
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("README.md:3 目标不存在");
  });
  it("preserves code identifiers and avoids duplicate-heading slug collisions", () => {
    const result = check({
      "README.md":
        "[集合](#telemetry_ts)\n[第三概念](#概念-2)\n# `telemetry_ts`\n# 概念\n# 概念-1\n# 概念\n",
    });
    expect(result.status, result.stderr).toBe(0);
  });
  it("exempts only the maintainer-owned screenshot directory", () => {
    const result = check({
      "README.md": '<img src="docs/screenshots/pending.png">\n![其他](assets/missing.png)\n',
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("assets/missing.png");
    expect(result.stderr).not.toContain("pending.png");
    expect(result.stdout).toContain("截图引用 1 个（不校验）");
  });
  it("rejects an undefined explicit reference", () => {
    const result = check({ "README.md": "[指南][missing]\n" });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("未定义的引用式链接");
  });
  it("does not fetch external links or validate source-code line fragments", () => {
    const result = check({
      "README.md":
        "[外部](https://example.invalid/manual)\n[联系](mailto:docs@example.invalid)\n[代码](src/module.ts#L4)\n",
      "src/module.ts": "export {};\n",
    });
    expect(result.status, result.stderr).toBe(0);
  });
});
