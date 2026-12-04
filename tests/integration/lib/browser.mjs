/**
 * Playwright for integration tests (WL-33). Only one test pays through the hosted Stripe Checkout
 * page; Stripe warns that automating that page can be brittle, so payWithTestCard retries and the
 * caller falls back (and says so) if it still can't.
 */
import { chromium } from "playwright";

export const TEST_CARD = { number: "4242 4242 4242 4242", expiry: "12 / 34", cvc: "123", zip: "02110" };

export async function launch({ headless = true } = {}) {
  const browser = await chromium.launch({ headless });
  const context = await browser.newContext({ locale: "en-US", viewport: { width: 1280, height: 1000 } });
  return { browser, context };
}

/** Fills a field if it's on the page (Checkout shows some fields only for some countries). */
async function fillIfVisible(page, selector, value) {
  const el = page.locator(selector);
  if (await el.count()) {
    if (await el.first().isVisible()) await el.first().fill(value);
  }
}

/**
 * On a hosted Stripe Checkout page: pays with card 4242 and waits until Stripe sends the browser
 * to a URL matching `returnUrl` (a RegExp). Card-only sessions show the card form directly; with
 * several methods the Card accordion is opened first.
 */
export async function payOnHostedCheckout(page, { name, returnUrl, timeoutMs = 90000 }) {
  await page.waitForURL(/checkout\.stripe\.com/, { timeout: 30000 });
  const accordion = page.locator('[data-testid="card-accordion-item-button"]');
  if ((await accordion.count()) && (await accordion.first().isVisible())) await accordion.first().click();
  await page.locator("#cardNumber").waitFor({ state: "visible", timeout: 30000 });
  await page.locator("#cardNumber").fill(TEST_CARD.number);
  await page.locator("#cardExpiry").fill(TEST_CARD.expiry);
  await page.locator("#cardCvc").fill(TEST_CARD.cvc);
  await fillIfVisible(page, "#billingName", name);
  await fillIfVisible(page, "#billingPostalCode", TEST_CARD.zip);
  // Don't sign the test buyer up for Link.
  const link = page.locator("#enableStripePass");
  if ((await link.count()) && (await link.first().isChecked().catch(() => false))) await link.first().uncheck();
  const submit = page.locator('[data-testid="hosted-payment-submit-button"], button[type="submit"]').first();
  await submit.click();
  await page.waitForURL(returnUrl, { timeout: timeoutMs });
}

/**
 * Runs `attempt(page)` in a fresh page up to `tries` times. Returns { ok, attempts, error, screenshot }.
 * `screenshot` is the last failure's PNG path under `dir`, if one was taken.
 */
export async function withRetries(context, attempt, { tries = 3, dir = null, label = "attempt", afterFailure = null } = {}) {
  let lastError = null;
  let screenshot = null;
  for (let i = 1; i <= tries; i++) {
    // Undo what a failed attempt left behind (an open checkout holds a spot) before the next one.
    if (i > 1 && afterFailure) await afterFailure(i - 1, lastError);
    const page = await context.newPage();
    try {
      const value = await attempt(page, i);
      await page.close();
      return { ok: true, attempts: i, value };
    } catch (error) {
      lastError = error;
      if (dir) {
        screenshot = `${dir}/${label}-${i}.png`;
        await page.screenshot({ path: screenshot, fullPage: true }).catch(() => (screenshot = null));
      }
      await page.close().catch(() => {});
    }
  }
  return { ok: false, attempts: tries, error: lastError, screenshot };
}
