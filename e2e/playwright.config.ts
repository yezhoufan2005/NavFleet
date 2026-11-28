import { defineConfig, devices } from "@playwright/test";
import path from "node:path";
import {
  BACKEND_PORT,
  BACKEND_URL,
  FRONTEND_PORT,
  FRONTEND_URL,
  REPO_ROOT,
  backendEnv,
  frontendEnv,
} from "./support/harness";

/**
 * Every spec in `specs/`. Matched by pattern, not listed by name, so a new spec file
 * runs without being registered anywhere.
 */
const SPECS = /\.spec\.ts$/;

/**
 * Escape hatch for a machine whose bundled-browser download will not complete — set
 * `E2E_BROWSER_CHANNEL=chrome` to run against an installed Chrome instead. Left
 * unset everywhere it matters (CI included), so the pinned build stays the one the
 * suite is judged on; this exists only so a stalled download does not mean "cannot
 * verify locally", which has now cost two investigations.
 */
const BROWSER_CHANNEL = process.env.E2E_BROWSER_CHANNEL ?? undefined;

/**
 * End-to-end suite: real backend + real vite dev server, driven through
 * chromium.
 *
 * `@playwright/test` is pinned to an exact version in the root manifest, not a
 * caret range. Playwright downloads a browser build matched to its own version,
 * so a patch bump silently invalidates the local browser cache and every run
 * then fails with "Executable doesn't exist" until someone re-runs
 * `playwright install`. The `e2e` script also installs chromium first (a no-op
 * once cached), so a fresh checkout and a version bump both self-heal. Playwright owns both processes (`webServer` below), so
 * `npm run e2e` works from a clean checkout with no MongoDB and no MQTT broker
 * running — see `support/harness.ts` for why that is safe.
 *
 * Serial by design: the two servers hold shared state (one in-memory fleet), so
 * parallel workers would race over the seeded devices.
 */
export default defineConfig({
  testDir: "./specs",
  fullyParallel: false,
  workers: 1,
  forbidOnly: !!process.env.CI,
  /*
   * **零重试，CI 也一样。**
   *
   * 这里原来是 `process.env.CI ? 1 : 0`，而那个 1 的作用不是「容忍偶发」，是**把真缺陷标成
   * flaky 然后放行**：一条重跑就过的用例，在报告里读作「flaky」，而它可能是一个真实的竞态。
   *
   * 之所以现在敢去掉，是因为疑虑已经被逐个消掉了：`fleet.setup.ts` 通过 `POST /debug/ingest`
   * 同步注入种子（不依赖 broker 的时序），套件本身 `workers: 1` 且 `fullyParallel: false`
   * （不存在跨用例竞争），端口固定（后端 3199，控制台 5298）且从不复用已有 server
   * （不会连到上一次运行的残留）。
   * 也就是说这个套件里没有「同一份代码有时过有时不过」的合法来源。
   *
   * 所以从现在起，红就是红。如果哪天真的抖了，正确的反应是找出那条用例为什么不确定，
   * 而不是把 retries 加回来 —— 加回来只会让下一次抖动更难被看见。
   */
  retries: 0,
  timeout: 45_000,
  expect: { timeout: 10_000 },
  // Kept at the repo root so CI can archive them with a stable path.
  outputDir: path.join(REPO_ROOT, "test-results"),
  // The `github` reporter is what makes a CI failure diagnosable at all. Job
  // logs and the uploaded HTML report both need repository admin rights to
  // download, so without it a red E2E job reports nothing beyond "Process
  // completed with exit code 1" — which is exactly the wall an intermittent
  // failure on 2026-08-29 ran into. This reporter emits `::error::` workflow
  // commands, and GitHub turns those into check annotations carrying the spec
  // file, line and assertion message, readable by anyone who can see the repo.
  reporter: [
    ["list"],
    ...(process.env.CI ? ([["github"]] as const) : []),
    [
      "html",
      {
        outputFolder: path.join(REPO_ROOT, "playwright-report"),
        open: "never",
      },
    ],
  ],
  use: {
    baseURL: FRONTEND_URL,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    video: "off",
  },
  projects: [
    // Ingests the demo telemetry once, before any spec runs. `fleet.setup.ts`
    // issues relative `/api/...` calls, so it needs a baseURL that proxies to the
    // backend — the console's dev server does. Pinned rather than inherited so a
    // later change to the file-level default cannot silently move the seed.
    {
      name: "seed",
      testMatch: /.*\.setup\.ts/,
      use: { baseURL: FRONTEND_URL },
    },
    {
      name: "frontend",
      testMatch: SPECS,
      use: {
        ...devices["Desktop Chrome"],
        baseURL: FRONTEND_URL,
        viewport: { width: 1440, height: 900 },
        channel: BROWSER_CHANNEL,
      },
      dependencies: ["seed"],
    },
  ],
  webServer: [
    {
      // `npx tsx src/index.ts` rather than the workspace `dev` script: no file
      // watcher to restart the fleet state mid-run.
      command: "npx tsx src/index.ts",
      cwd: path.join(REPO_ROOT, "backend"),
      url: `${BACKEND_URL}/health/ready`,
      env: backendEnv,
      // Never reuse: this run's throw-away credentials only exist in a server
      // this run started (see support/harness.ts).
      reuseExistingServer: false,
      timeout: 120_000,
    },
    {
      // The dev server, not `vite preview`: only dev proxies /api, /ws, /health
      // and /scene-maps to the backend. The trailing --port wins over the one in
      // the workspace `dev` script.
      command: `npm run dev -w navfleet-frontend -- --port ${FRONTEND_PORT}`,
      cwd: REPO_ROOT,
      url: FRONTEND_URL,
      env: frontendEnv,
      reuseExistingServer: false,
      timeout: 120_000,
    },
  ],
  metadata: {
    ports: {
      backend: BACKEND_PORT,
      frontend: FRONTEND_PORT,
    },
  },
});
