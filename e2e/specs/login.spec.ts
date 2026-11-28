import { ADMIN } from "../support/harness";
import { expect, signIn, test } from "../support/fixtures";

/**
 * Sign-in: a wrong password says so and mounts nothing, a right one reaches the
 * shell with the session visible, and signing out puts the login form back.
 */
test.describe("authentication", () => {
  test("rejects a wrong password and stays on the login form", async ({
    page,
    browserIssues,
  }) => {
    browserIssues.allowHttpFailure(401, /\/api\/auth\/login$/);

    await page.goto("/");
    await expect(page.getByText("请登录以访问车队监控台")).toBeVisible();

    await page.getByLabel("用户名").fill(ADMIN.username);
    await page.getByLabel("密码").fill("wrong-password");
    await page.getByRole("button", { name: "登录" }).click();

    await expect(page.getByText("用户名或密码错误")).toBeVisible();
    // Still the form, and the monitoring shell was never mounted.
    await expect(page.getByLabel("密码")).toBeVisible();
    await expect(page.getByRole("navigation")).toHaveCount(0);
  });

  test("signs in with valid credentials and reaches the landing page", async ({
    page,
  }) => {
    await signIn(page);

    await expect(page.getByRole("banner")).toContainText("智能车队监控平台");
    await expect(page.getByRole("banner")).toContainText(ADMIN.username);
    await expect(page.getByRole("banner")).toContainText("管理员");
    await expect(
      page.getByRole("link", { name: "总览", exact: true }),
    ).toBeVisible();
    await expect(
      page.getByRole("heading", { name: "总览" }).first(),
    ).toBeVisible();
  });

  test("logout returns to the login form", async ({ page }) => {
    await signIn(page);

    // Sign-out lives in the session menu, whose trigger is named after the user.
    await page
      .getByRole("button", { name: new RegExp(ADMIN.username) })
      .click();
    await page.getByRole("menuitem", { name: "退出" }).click();

    await expect(page.getByRole("button", { name: "登录" })).toBeVisible();
    await expect(page.getByText("请登录以访问车队监控台")).toBeVisible();
    await expect(page.getByRole("navigation")).toHaveCount(0);
  });
});
