/**
 * TicketBox (WL-28): on an event page, buys spots through wl-events and Stripe Checkout. Shown when
 * the event has a ticket price and wl-events says it's on sale: quantity (1 to min(4, spots left)),
 * name, email, the total and spots left. Otherwise it falls back to WL-27's "Register" link (or a
 * "Sold out" / "Sales closed" note). The price shown is only for display: wl-events charges the
 * stored event's price. The storefront's cancellation policy (WL-40) shows under the button when
 * it's set, and nothing shows when it isn't.
 */
import { useEffect, useId, useState } from "react";
import { eventTicketPrice } from "../../libraries/Web-Legos/api/events.js";
import { policyText } from "../../libraries/Web-Legos/api/storefront.js";
import { fetchEventAvailability, startEventCheckout } from "../../libraries/Web-Legos/api/services.ts";
import { RegisterButton } from "./Events.jsx";
import { useStorefrontSettings } from "../storefront/storefront.js";

const usd = (n) => n.toLocaleString("en-US", { style: "currency", currency: "USD" });

/** Availability from wl-events for one event, or null until it answers (or if it can't). */
export function useAvailability(event) {
  const [availability, setAvailability] = useState(null);
  const priced = eventTicketPrice(event) !== null;
  useEffect(() => {
    if (!priced || !event?.id) return undefined;
    let cancelled = false;
    fetchEventAvailability(event.id)
      .then((a) => !cancelled && setAvailability(a))
      .catch((err) => console.warn("room01890: couldn't check ticket availability", err));
    return () => {
      cancelled = true;
    };
  }, [event?.id, priced]);
  return priced ? availability : null;
}

export default function TicketBox({ event }) {
  const availability = useAvailability(event);
  const { settings } = useStorefrontSettings();
  const policy = policyText(settings);
  const ids = useId();
  const [quantity, setQuantity] = useState(1);
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  // No ticket price (or wl-events unreachable): exactly as in WL-27 (R1.2).
  if (eventTicketPrice(event) === null || !availability) return <RegisterButton event={event} />;

  if (!availability.onSale) {
    const note = { "sold-out": "Sold out", started: "Ticket sales have closed" }[availability.reason];
    return (
      <>
        {note && <span className="r01-tickets__note">{note}</span>}
        <RegisterButton event={event} />
      </>
    );
  }

  const max = Math.max(1, availability.maxQuantity || 1);
  const qty = Math.min(quantity, max);
  const price = availability.ticketPrice ?? eventTicketPrice(event);

  async function submit(e) {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      const url = await startEventCheckout({ eventId: event.id, quantity: qty, name: name.trim(), email: email.trim() });
      window.location.assign(url);
    } catch (err) {
      setError(err.message || "We couldn't start checkout. Please try again.");
      setBusy(false);
    }
  }

  return (
    <form className="r01-tickets" onSubmit={submit} aria-label="Get a spot">
      <div className="r01-tickets__row">
        <label htmlFor={`${ids}-qty`}>Spots</label>
        <select id={`${ids}-qty`} value={qty} onChange={(e) => setQuantity(Number(e.target.value))} disabled={busy}>
          {Array.from({ length: max }, (_, i) => i + 1).map((n) => (
            <option key={n} value={n}>
              {n}
            </option>
          ))}
        </select>
        {availability.left !== null && (
          <span className="r01-tickets__left">
            {availability.left} {availability.left === 1 ? "spot" : "spots"} left
          </span>
        )}
      </div>
      <div className="r01-tickets__row">
        <label htmlFor={`${ids}-name`}>Name</label>
        <input id={`${ids}-name`} type="text" autoComplete="name" required maxLength={100} value={name} onChange={(e) => setName(e.target.value)} disabled={busy} />
      </div>
      <div className="r01-tickets__row">
        <label htmlFor={`${ids}-email`}>Email</label>
        <input id={`${ids}-email`} type="email" autoComplete="email" required maxLength={254} value={email} onChange={(e) => setEmail(e.target.value)} disabled={busy} />
      </div>
      <div className="r01-tickets__total">
        Total <strong>{usd(price * qty)}</strong>
      </div>
      {error && (
        <div className="r01-tickets__error" role="alert">
          {error}
        </div>
      )}
      <button type="submit" className="r01-button r01-button--ink" disabled={busy}>
        {busy ? "Opening checkout…" : "Get a spot"}
      </button>
      {policy && <div className="r01-tickets__policy">{policy}</div>}
    </form>
  );
}
