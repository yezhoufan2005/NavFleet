import { existsSync } from "node:fs";
import { spawnSync } from "node:child_process";

const localChromePaths = () => {
  if (process.platform === "darwin") {
    return [
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      `${process.env.HOME ?? ""}/Applications/Google Chrome.app/Contents/MacOS/Google Chrome`,
    ];
  }
  if (process.platform === "win32") {
    return [
      `${process.env.PROGRAMFILES ?? "C:\\Program Files"}\\Google\\Chrome\\Application\\chrome.exe`,
      `${process.env["PROGRAMFILES(X86)"] ?? "C:\\Program Files (x86)"}\\Google\\Chrome\\Application\\chrome.exe`,
      `${process.env.LOCALAPPDATA ?? ""}\\Google\\Chrome\\Application\\chrome.exe`,
    ];
  }
  return [
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ];
};

export const hasInstalledChrome = () => {
  if (localChromePaths().some((path) => path && existsSync(path))) return true;
  if (process.platform === "linux") {
    return ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser"].some(
      (command) => spawnSync("which", [command], { stdio: "ignore" }).status === 0,
    );
  }
  return false;
};

const shouldReuseChrome =
  process.env.E2E_BROWSER_CHANNEL === "chrome" || (!process.env.CI && hasInstalledChrome());

if (shouldReuseChrome) {
  console.log("E2E browser: reusing installed Chrome; skipping Playwright Chromium download.");
  process.exit(0);
}

console.log("E2E browser: installing pinned Playwright Chromium.");
const PLAYWRIGHT_COMMAND = process.platform === "win32" ? "playwright.cmd" : "playwright";
const result = spawnSync(PLAYWRIGHT_COMMAND, ["install", "chromium"], { stdio: "inherit" });
if (result.error) throw result.error;
process.exit(result.status ?? 1);
