import { randomUUID } from "node:crypto";
import type { APIRequestContext } from "@playwright/test";
import { expect, test } from "../support/fixtures";
import { ADMIN } from "../support/harness";
import { SEEDED_ALERTING } from "../support/seed";

const createAccount = async (
  request: APIRequestContext,
  role: "viewer" | "operator",
  kiosk = false,
) => {
  await expect(await request.post("/api/auth/login", { data: ADMIN })).toBeOK();
  // UUID v4 supplies a digit. Append a letter to meet the password policy even
  // if every random hex digit happens to be numeric.
  const account = { username: `e2e-${role}-${randomUUID()}`, password: randomUUID().concat("a") };
  await expect(await request.post("/api/v1/users", { data: { ...account, role, kiosk } })).toBeOK();
  return account;
};

test("viewer sees live messages without disposition actions or system diagnostics", async ({
  request,
  page,
}) => {
  const account = await createAccount(request, "viewer");
  await expect(await page.request.post("/api/auth/login", { data: account })).toBeOK();
  await page.goto("/alerts");
  await expect(
    page.locator(".alert-row").filter({ hasText: SEEDED_ALERTING.deviceName }),
  ).toBeVisible();
  await expect(page.getByRole("button", { name: /^我来处理/ })).toHaveCount(0);
  await expect(
    page.getByRole("navigation", { name: "主导航" }).getByRole("link", { name: "系统" }),
  ).toHaveCount(0);

  await page.goto("/reports");
  await expect(page.getByText(/暂无历史可聚合/)).toBeVisible();
  await expect(page.getByRole("link", { name: "系统 / 状态" })).toHaveCount(0);
  await page.goto("/system");
  await expect(page).toHaveURL(/\/$/);
});

test("operator sees disposition actions while management tabs remain hidden", async ({
  request,
  page,
}) => {
  const account = await createAccount(request, "operator");
  await expect(await page.request.post("/api/auth/login", { data: account })).toBeOK();
  await page.goto("/alerts");
  await expect(
    page
      .locator(".alert-row")
      .filter({ hasText: SEEDED_ALERTING.deviceName })
      .getByRole("button", { name: /^我来处理/ }),
  ).toBeEnabled();
  await expect(page.getByRole("link", { name: "消息规则", exact: true })).toHaveCount(0);
  await page.goto("/alerts/rules");
  await expect(page).toHaveURL(/\/$/);
});

test("a formation-only role lands on its available deployment tab", async ({ request, page }) => {
  const account = await createAccount(request, "viewer");
  const response = await request.post("/api/v1/rbac/roles", {
    data: { name: account.username, capabilities: ["formations:write"] },
  });
  await expect(response).toBeOK();
  const { role } = (await response.json()) as { role: { id: string } };
  await expect(
    await request.post("/api/v1/rbac/groups", {
      data: { name: account.username, roleIds: [role.id], memberUsernames: [account.username] },
    }),
  ).toBeOK();

  await expect(await page.request.post("/api/auth/login", { data: account })).toBeOK();
  await page.goto("/deploy");
  await expect(page).toHaveURL(/\/deploy\/formations$/);
  // The single accessible tab needs no tab strip.
  await expect(page.getByRole("navigation", { name: "分区导航" })).toHaveCount(0);
  await page.getByRole("button", { name: "新增编队" }).click();
  await expect(page.getByRole("dialog").getByRole("checkbox").first()).toBeVisible();
});

test("kiosk keeps an authenticated wall view after reload", async ({ request, page }) => {
  const account = await createAccount(request, "viewer", true);
  await expect(await page.request.post("/api/auth/login", { data: account })).toBeOK();
  await page.goto("/wall");
  await expect(page.locator(".wall-pill")).toHaveText("实时");
  await page.reload();
  await expect(page.locator(".wall-pill")).toHaveText("实时");
  await expect(page.getByRole("navigation")).toHaveCount(0);
});
