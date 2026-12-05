// POST /v1/checkout (R2.2, R2.3, R2.5): validate, hold spots, then create a Stripe Checkout Session
// on the site's connected account: a direct charge with no application fee, card only, 31 minutes.
const { getStripe, keyProblem } = require("./stripe-client");
const { returnOrigin } = require("./sites");
const { readEvent, saleStatus, ticketPriceCents, formatEventWhen, SALE_MESSAGES } = require("./events");
const holds = require("./holds");
const logger = require("./logger");

const MAX_QUANTITY = 4; // A2
const EMAIL = /^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/;

function httpError(statusCode, message, extra = {}) {
  const error = new Error(message);
  error.statusCode = statusCode;
  Object.assign(error, extra);
  return error;
}

/** Checks the buyer's input. Only these fields come from the browser; the price never does (R2.3). */
function validateInput(body) {
  const b = body || {};
  const eventId = typeof b.eventId === "string" ? b.eventId.trim() : "";
  if (!eventId || eventId.length > 200 || eventId.includes("/")) throw httpError(400, "Missing or invalid event.");
  const quantity = Number(b.quantity);
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > MAX_QUANTITY) {
    throw httpError(400, `You can get 1 to ${MAX_QUANTITY} spots at a time.`);
  }
  const name = typeof b.name === "string" ? b.name.trim().replace(/\s+/g, " ") : "";
  if (!name || name.length > 100) throw httpError(400, "Please enter your name.");
  const email = typeof b.email === "string" ? b.email.trim() : "";
  if (!EMAIL.test(email) || email.length > 254) throw httpError(400, "Please enter a valid email address.");
  return { eventId, quantity, name, email };
}

/**
 * A Checkout Session on the site's connected account: a direct charge with no application fee, card
 * only, expiring with the hold (HOLD_MS). Shared by event tickets and paid bookings (WL-39), which
 * differ only in the line item, metadata and return URLs. Throws whatever Stripe throws.
 */
async function createCheckoutSession({ site, stripe, now, item, email, referenceId, metadata, paymentDescription, successUrl, cancelUrl, idempotencyKey }) {
  return (stripe || getStripe()).checkout.sessions.create(
    {
      mode: "payment",
      payment_method_types: ["card"], // card (incl. Apple Pay / Google Pay) only: no delayed methods
      line_items: [
        {
          quantity: item.quantity || 1,
          price_data: {
            currency: "usd",
            unit_amount: item.unitAmount,
            product_data: { name: item.name, description: item.description },
          },
        },
      ],
      customer_email: email,
      client_reference_id: referenceId,
      metadata,
      payment_intent_data: { metadata, description: paymentDescription },
      expires_at: Math.floor(now / 1000) + holds.HOLD_MS / 1000,
      success_url: successUrl,
      cancel_url: cancelUrl,
      // No payment_intent_data.application_fee_amount: the platform takes no fee (WL-28 goal).
    },
    { stripeAccount: site.stripeAccount, idempotencyKey },
  );
}

/**
 * Creates the hold and the Checkout Session. Returns { url, registrationId }.
 * Throws errors with statusCode: 400 bad input, 404 no such event, 409 not on sale / sold out,
 * 429 too many open checkouts, 503 Stripe failed (reason "stripe-error") or not configured
 * ("stripe-not-configured"). Never 502: Cloudflare replaces an origin 502 with its own HTML page,
 * so the buyer would never see the message.
 */
async function createCheckout({ site, db, body, stripe, now = Date.now(), env = process.env }) {
  const input = validateInput(body);

  const problem = keyProblem(env);
  if (problem) {
    logger.warn("checkout_unavailable", { site: site.slug, problem });
    throw httpError(503, "Online ticket sales aren't available right now.", { reason: "stripe-not-configured" });
  }
  if (!site.stripeAccount) throw httpError(409, SALE_MESSAGES["not-connected"], { reason: "not-connected" });

  const event = await readEvent(db, site, input.eventId);
  if (!event) throw httpError(404, "We couldn't find that event.");
  const sale = saleStatus(event, new Date(now));
  if (!sale.onSale) throw httpError(409, SALE_MESSAGES[sale.reason], { reason: sale.reason });
  const unitAmount = ticketPriceCents(event);

  await holds.sweepStaleHolds(db, site, { now, eventId: event.id });
  const open = await holds.openHoldsFor(db, site, event.id, input.email, { now });
  if (open >= holds.MAX_OPEN_HOLDS_PER_EMAIL) {
    throw httpError(429, "You already have checkouts open for this event. Finish one, or try again in half an hour.");
  }

  const { registrationId } = await holds.holdSpots(db, site, event, input, { now }); // throws SoldOutError

  const origin = returnOrigin(site, body && body.returnOrigin, env);
  const eventPath = `${origin}/events/${encodeURIComponent(event.id)}`;
  const title = String(event.title || "Event").slice(0, 200);
  let session;
  try {
    session = await createCheckoutSession({
      site,
      stripe,
      now,
      item: { name: title, description: formatEventWhen(event), unitAmount, quantity: input.quantity },
      email: input.email,
      referenceId: registrationId,
      metadata: { site: site.slug, eventId: event.id, registrationId, quantity: String(input.quantity) },
      paymentDescription: `${title} (${input.quantity} × spot)`,
      successUrl: `${eventPath}?registered={CHECKOUT_SESSION_ID}`,
      cancelUrl: eventPath,
      idempotencyKey: `wl-events-checkout-${registrationId}`,
    });
  } catch (error) {
    logger.error("checkout_session_failed", { site: site.slug, eventId: event.id, registrationId, error: error.message });
    await holds.releaseHold(db, site, registrationId, { reason: "stripe-error", now }).catch((e) =>
      logger.error("hold_release_failed", { registrationId, error: e.message }),
    );
    throw httpError(503, "We couldn't start checkout. Please try again.", { reason: "stripe-error" });
  }

  try {
    await holds.attachSession(db, site, registrationId, session);
  } catch (error) {
    // The hold stands either way; the webhook finds it by metadata.registrationId.
    logger.error("attach_session_failed", { registrationId, error: error.message });
  }
  logger.info("checkout_created", {
    site: site.slug,
    eventId: event.id,
    registrationId,
    sessionId: session.id,
    quantity: input.quantity,
  });
  return { url: session.url, registrationId };
}

module.exports = { MAX_QUANTITY, EMAIL, httpError, validateInput, createCheckoutSession, createCheckout };
