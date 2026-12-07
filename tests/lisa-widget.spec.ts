import { expect, gotoHome, rejectOptional, test } from "./helpers";
import type { Page } from "@playwright/test";

/**
 * Lisa chat widget behaviour.
 *
 * `vite preview` is extended with a dev-only `/api/lisa` mock middleware (see
 * `vite.config.ts`), so these tests exercise the same same-origin request path
 * the deployed Vercel function uses — no live AI, no n8n, no secrets.
 */

async function dismissConsentIfShown(page: Page): Promise<void> {
  const necessary = page.locator('.cm button[data-role="necessary"]');
  if (await necessary.isVisible().catch(() => false)) {
    await rejectOptional(page);
  }
}

async function openWidget(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Chat with Lisa" }).click();
  await expect(page.getByRole("dialog", { name: "Chat with Lisa" })).toBeVisible();
}

test.describe("Lisa chat widget", () => {
  test("launcher opens the window with disclosure and intro", async ({ page }) => {
    await gotoHome(page);
    await dismissConsentIfShown(page);

    await openWidget(page);

    await expect(page.getByText("Lisa — AI Assistant")).toBeVisible();
    await expect(
      page.getByText("Hi! I'm Lisa, Edward Kwinane's AI assistant. How can I help you today?"),
    ).toBeVisible();
    await expect(page.getByText(/AI disclosure:/)).toBeVisible();
    await expect(page.locator("#lisa-chat-input")).toBeFocused();
  });

  test("sending a message renders it and a mocked reply", async ({ page }) => {
    await gotoHome(page);
    await dismissConsentIfShown(page);
    await openWidget(page);

    await page.locator("#lisa-chat-input").fill("What services do you offer?");
    await page.getByRole("button", { name: "Send message" }).click();

    await expect(page.getByText("What services do you offer?")).toBeVisible();
    await expect(
      page.getByText(/Edward Kwinane designs and builds AI-native products/),
    ).toBeVisible();
    // Input is cleared as soon as the message is sent.
    await expect(page.locator("#lisa-chat-input")).toHaveValue("");
  });

  test("uses a stable session id for conversation memory", async ({ page }) => {
    const sessionIds: string[] = [];
    await page.route("**/api/lisa", async (route) => {
      const body = route.request().postDataJSON() as { sessionId?: string };
      if (body.sessionId) sessionIds.push(body.sessionId);
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ kind: "success", reply: "Stub reply", retryAfterSeconds: null }),
      });
    });

    await gotoHome(page);
    await dismissConsentIfShown(page);
    await openWidget(page);

    await page.locator("#lisa-chat-input").fill("First question");
    await page.getByRole("button", { name: "Send message" }).click();
    await expect(page.getByText("Stub reply")).toHaveCount(1);

    await page.locator("#lisa-chat-input").fill("Second question");
    await page.getByRole("button", { name: "Send message" }).click();
    await expect(page.getByText("Stub reply")).toHaveCount(2);

    expect(sessionIds).toHaveLength(2);
    expect(sessionIds[0]).toMatch(/^[A-Za-z0-9_-]{8,64}$/);
    expect(sessionIds[0]).toBe(sessionIds[1]);
  });

  test("employment questions point to the contact page 'Other' option", async ({ page }) => {
    await gotoHome(page);
    await dismissConsentIfShown(page);
    await openWidget(page);

    await page.locator("#lisa-chat-input").fill("Are you hiring right now?");
    await page.getByRole("button", { name: "Send message" }).click();

    await expect(page.getByText(/select "Other" as the project type/)).toBeVisible();
    await expect(
      page.locator('#lisa-chat-window a[href="/contact"]').first(),
    ).toBeVisible();
  });

  test("close and reopen keeps the session-only history", async ({ page }) => {
    await gotoHome(page);
    await dismissConsentIfShown(page);
    await openWidget(page);

    await page.locator("#lisa-chat-input").fill("Hello Lisa");
    await page.getByRole("button", { name: "Send message" }).click();
    await expect(page.getByText("Hello Lisa")).toBeVisible();
    await expect(page.getByText(/I'm Lisa, Edward Kwinane's AI assistant/).last()).toBeVisible();

    await page.getByRole("button", { name: "Close chat" }).click();
    await expect(page.getByRole("dialog", { name: "Chat with Lisa" })).toBeHidden();
    // Focus returns to the launcher that opened the dialog.
    await expect(page.getByRole("button", { name: "Chat with Lisa" })).toBeFocused();

    await openWidget(page);
    await expect(page.getByText("Hello Lisa")).toBeVisible();
  });

  test("contact link navigates in-app and keeps the widget available", async ({ page }) => {
    await gotoHome(page);
    await dismissConsentIfShown(page);
    await openWidget(page);

    await page.locator('#lisa-chat-window a[href="/contact"]').first().click();
    await expect(page).toHaveURL(/\/contact$/);
    await expect(page.getByRole("button", { name: /Chat with Lisa|Close Lisa chat/ })).toBeVisible();
  });

  test("network failure shows a friendly, retryable message", async ({ page }) => {
    await gotoHome(page);
    await dismissConsentIfShown(page);
    await openWidget(page);

    await page.route("**/api/lisa", (route) => route.abort("failed"));
    await page.locator("#lisa-chat-input").fill("Can you help?");
    await page.getByRole("button", { name: "Send message" }).click();

    await expect(
      page.getByText("I couldn't connect right now. Please check your connection and try again."),
    ).toBeVisible();
    // The message is preserved as history and the composer stays usable.
    await expect(page.getByText("Can you help?")).toBeVisible();
    await expect(page.locator("#lisa-chat-input")).toBeEnabled();

    // Recovery: once the endpoint is reachable again, a retry succeeds.
    await page.unroute("**/api/lisa");
    await page.locator("#lisa-chat-input").fill("Can you help?");
    await page.getByRole("button", { name: "Send message" }).click();
    await expect(page.getByText(/I'm Lisa, Edward Kwinane's AI assistant/).last()).toBeVisible();
  });

  test("fits inside a narrow mobile viewport", async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 667 });
    await gotoHome(page);
    await dismissConsentIfShown(page);
    await openWidget(page);

    const box = await page.getByRole("dialog", { name: "Chat with Lisa" }).boundingBox();
    expect(box).not.toBeNull();
    if (!box) return;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.y).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(375);
    expect(box.y + box.height).toBeLessThanOrEqual(667);
  });
});
