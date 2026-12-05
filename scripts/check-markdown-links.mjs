#!/usr/bin/env node
/** Validate repository-local documentation links without fetching external URLs. */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, extname, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(
  process.argv[2] === "--root"
    ? process.argv[3]
    : resolve(dirname(fileURLToPath(import.meta.url)), ".."),
);
const ignored = new Set([
  ".git",
  "node_modules",
  "dist",
  "coverage",
  "test-results",
  "playwright-report",
  ".claude",
  ".vscode",
]);
const screenshotRoot = resolve(root, "docs/screenshots");

const markdownFiles = (directory) =>
  readdirSync(directory, { withFileTypes: true }).flatMap((item) => {
    if (ignored.has(item.name)) return [];
    const path = resolve(directory, item.name);
    return item.isDirectory()
      ? markdownFiles(path)
      : item.isFile() && extname(path) === ".md"
        ? [path]
        : [];
  });

/** Mask code without moving line positions used by diagnostics. */
const withoutCode = (source) => {
  let fence = null;
  const html = [];
  return source
    .split("\n")
    .map((line) => {
      const match = line.match(/^\s{0,3}(`{3,}|~{3,})/);
      if (match) {
        if (!fence) fence = match[1];
        else if (match[1][0] === fence[0] && match[1].length >= fence.length) fence = null;
        return " ".repeat(line.length);
      }
      if (
        !fence &&
        (html.length || /^\s{0,3}<(?:table|div|details|section|article)\b/i.test(line))
      ) {
        for (const tag of line.matchAll(/<(\/?)(table|div|details|section|article)\b[^>]*>/gi)) {
          if (tag[1]) {
            const index = html.lastIndexOf(tag[2].toLowerCase());
            if (index >= 0) html.splice(index);
          } else html.push(tag[2].toLowerCase());
        }
        return line;
      }
      return fence || /^ {4}\S/.test(line) ? " ".repeat(line.length) : line;
    })
    .join("\n")
    .replace(/(`+)([^\n]*?)\1/g, (text) => " ".repeat(text.length));
};
const slug = (title) =>
  title
    .replace(/!?\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/<[^>]*>/g, "")
    .replace(/(?<!\w)_{1,2}(.+?)_{1,2}(?!\w)/g, "$1")
    .replace(/[`*~]/g, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\p{M}_\-\s]/gu, "")
    .trim()
    .replace(/\s/g, "-");

const anchors = (source) => {
  const result = new Set();
  const counts = new Map();
  let fence = null;
  const lines = source.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const boundary = line.match(/^\s{0,3}(`{3,}|~{3,})/);
    if (boundary) {
      if (!fence) fence = boundary[1];
      else if (boundary[1][0] === fence[0] && boundary[1].length >= fence.length) fence = null;
      continue;
    }
    if (fence) continue;
    const heading =
      line.match(/^\s{0,3}#{1,6}\s+(.+?)(?:\s+#+)?\s*$/)?.[1] ??
      (i + 1 < lines.length && /^\s{0,3}(?:=+|-+)\s*$/.test(lines[i + 1]) && line.trim()
        ? line
        : null);
    if (heading) {
      const base = slug(heading);
      let count = counts.get(base) ?? 0;
      let value = count ? `${base}-${count}` : base;
      while (result.has(value)) {
        count++;
        value = `${base}-${count}`;
      }
      result.add(value);
      counts.set(base, count + 1);
    }
    for (const match of line.matchAll(/\b(?:id|name)=["']([^"']+)["']/g)) result.add(match[1]);
  }
  return result;
};

const links = (source) => {
  const text = withoutCode(source);
  const references = new Map();
  const normalRef = (label) => label.trim().replace(/\s+/g, " ").toLowerCase();
  for (const match of text.matchAll(/^\s{0,3}\[([^\]^]+)\]:\s*(<[^>]+>|\S+)/gm)) {
    references.set(normalRef(match[1]), match[2].replace(/^<|>$/g, ""));
  }
  const result = [];
  const add = (target, at) => result.push({ target, line: text.slice(0, at).split("\n").length });
  for (const match of text.matchAll(
    /!?\[[^\]]*\]\(\s*(<[^>]*>|(?:\\.|[^()\s]|\([^)]*\))+)(?:\s+["'][^\n]*?["'])?\s*\)/g,
  )) {
    add(match[1].replace(/^<|>$/g, ""), match.index);
  }
  for (const match of text.matchAll(/!?\[([^\]]+)\]\[([^\]]*)\]/g)) {
    const key = normalRef(match[2] || match[1]);
    add(references.get(key) ?? null, match.index);
  }
  for (const match of text.matchAll(/(?<!!)\[([^\]^]+)\](?![(:\[])/g)) {
    if (references.has(normalRef(match[1]))) add(references.get(normalRef(match[1])), match.index);
  }
  for (const match of text.matchAll(/\b(?:href|src)=["']([^"']+)["']/g)) add(match[1], match.index);
  return result;
};

const cache = new Map();
const problems = [];
let checked = 0;
let screenshots = 0;
const files = markdownFiles(root).sort();
for (const file of files) {
  for (const { target, line } of links(readFileSync(file, "utf8"))) {
    const prefix = `${relative(root, file)}:${line}`;
    if (target === null) {
      problems.push(`${prefix} 未定义的引用式链接`);
      continue;
    }
    if (!target || /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(target)) continue;
    let path;
    let fragment;
    try {
      const [rawPath, rawFragment] = target.split("#", 2);
      const local = decodeURIComponent(
        rawPath.split("?", 1)[0].replace(/\\([\\()[\]<>\s])/g, "$1"),
      );
      path = local
        ? resolve(local.startsWith("/") ? root : dirname(file), local.replace(/^\//, ""))
        : file;
      fragment = rawFragment ? decodeURIComponent(rawFragment) : "";
    } catch {
      problems.push(`${prefix} 链接编码无效：${target}`);
      continue;
    }
    // Gallery files are owned by the maintainer and intentionally pending this documentation batch.
    if (path === screenshotRoot || path.startsWith(`${screenshotRoot}${sep}`)) {
      screenshots++;
      continue;
    }
    checked++;
    if (!existsSync(path)) {
      problems.push(`${prefix} 目标不存在：${target}`);
      continue;
    }
    if (fragment && extname(path) === ".md" && statSync(path).isFile()) {
      if (!cache.has(path)) cache.set(path, anchors(readFileSync(path, "utf8")));
      if (!cache.get(path).has(fragment)) problems.push(`${prefix} 标题锚点不存在：${target}`);
    }
  }
}
for (const problem of problems) console.error(problem);
console.log(
  `文档 ${files.length} 份 · 内部链接 ${checked} 个 · 负责人管理的截图引用 ${screenshots} 个（不校验） · 错误 ${problems.length}`,
);
process.exitCode = problems.length ? 1 : 0;
