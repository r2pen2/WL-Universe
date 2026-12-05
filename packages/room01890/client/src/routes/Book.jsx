import { useContext, useEffect, useId, useMemo, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { AnalyticsManager } from "../libraries/Web-Legos/api/analytics.ts";
import { MAX_DAYS_AHEAD, SLOT_STEP_MINUTES, defaultMinutes, isBookable, venueDate, visitorPicksLength, wallTime } from "../libraries/Web-Legos/api/booking.js";
import { policyText } from "../libraries/Web-Legos/api/storefront.js";
import { createBooking, fetchBookingSlots } from "../libraries/Web-Legos/api/services.ts";
import { Header, Text } from "../components/Wl.jsx";
import { useOfferings, useStorefrontSettings } from "../components/storefront/storefront.js";
import { ReactComponent as BreadcrumbChevron } from "../assets/icons/breadcrumb-chevron.svg";

/**
 * /book (WL-39): book an offering (WL-40) at an open time. Pick the offering (space rental by
 * default), a date in the next 60 days, an open time from wl-events, a length for space rental, then
 * name, email and an optional message. Free offerings are confirmed at once; priced ones go through
 * Stripe Checkout and come back here with ?booked=. The total shown is wl-events' (it prices from the
 * stored offering, never from this page), and the cancellation policy shows when it's set.
 */
export default function Book() {
  const { analyticsManager } = useContext(AnalyticsManager.Context);
  const [params] = useSearchParams();
  const { offerings, loaded } = useOfferings();
  const active = useMemo(() => offerings.filter(isBookable), [offerings]);
  const [done, setDone] = useState(params.has("booked"));

  useEffect(() => {
    document.title = "Book | Room 01890";
    analyticsManager?.logPageView("book");
  }, [analyticsManager]);

  return (
    <section className="r01-evpage r01-book">
      <nav aria-label="Breadcrumbs" className="r01-breadcrumb">
        <Link to="/">Home</Link>
        <BreadcrumbChevron className="r01-breadcrumb__chevron" aria-hidden="true" />
        <span aria-current="page">Book</span>
      </nav>
      <Header id="book-page-header" level={1} className="r01-evpage__title" />
      {done ? (
        <div className="r01-tickets__done" role="status">
          <Text id="book-done-text" />
        </div>
      ) : (
        <>
          <Text id="book-page-text" className="r01-evpage__intro" />
          {!loaded ? (
            <div className="r01-store__checking" role="status">
              Loading…
            </div>
          ) : active.length ? (
            <BookingForm offerings={active} requested={params.get("offering")} onBooked={() => setDone(true)} />
          ) : (
            <div className="r01-store__checking">Nothing can be booked online right now.</div>
          )}
        </>
      )}
    </section>
  );
}

/** The offering to start with: the one in the URL, else space rental (the room, priced per hour), else the first. */
export function initialOffering(offerings, requested) {
  return (
    offerings.find((o) => o.id === requested) ||
    offerings.find((o) => o.usesRoom && visitorPicksLength(o)) ||
    offerings[0]
  );
}

const usd = (n) => n.toLocaleString("en-US", { style: "currency", currency: "USD" });

/** "10:30 AM" from "YYYY-MM-DDTHH:MM". */
export function timeLabel(start) {
  const [h, m] = start.slice(11, 16).split(":").map(Number);
  return `${((h + 11) % 12) + 1}:${String(m).padStart(2, "0")} ${h < 12 ? "AM" : "PM"}`;
}

/** "1 hour 30 minutes". */
export function lengthLabel(minutes) {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return [h ? `${h} ${h === 1 ? "hour" : "hours"}` : "", m ? `${m} minutes` : ""].filter(Boolean).join(" ");
}

/** Space rental lengths: half-hour steps up to 12 hours; operating hours limit the times offered. */
const LENGTHS = Array.from({ length: (12 * 60) / SLOT_STEP_MINUTES }, (_, i) => (i + 1) * SLOT_STEP_MINUTES);

function BookingForm({ offerings, requested, onBooked }) {
  const ids = useId();
  const { settings } = useStorefrontSettings();
  const policy = policyText(settings);
  const today = venueDate();
  const [offeringId, setOfferingId] = useState(() => initialOffering(offerings, requested).id);
  const offering = offerings.find((o) => o.id === offeringId) || offerings[0];
  const picksLength = visitorPicksLength(offering);
  const [minutes, setMinutes] = useState(() => defaultMinutes(offering));
  const [date, setDate] = useState(() => wallTime(today, 24 * 60).slice(0, 10));
  const [answer, setAnswer] = useState(null); // { slots, minutes, price } or { error }
  const [refresh, setRefresh] = useState(0);
  const [start, setStart] = useState("");
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => setMinutes(defaultMinutes(offering)), [offering]);

  useEffect(() => {
    let cancelled = false;
    setAnswer(null);
    setStart("");
    if (!date) return undefined;
    fetchBookingSlots(offering.id, date, picksLength ? minutes : undefined)
      .then((a) => !cancelled && setAnswer(a))
      .catch((err) => !cancelled && setAnswer({ error: err.message || "We couldn't load open times." }));
    return () => {
      cancelled = true;
    };
  }, [offering.id, date, minutes, picksLength, refresh]);

  async function submit(e) {
    e.preventDefault();
    if (!start) {
      setError("Please pick a time.");
      return;
    }
    setBusy(true);
    setError("");
    try {
      const result = await createBooking({
        offeringId: offering.id,
        start,
        minutes: picksLength ? minutes : undefined,
        name: name.trim(),
        email: email.trim(),
        message: message.trim(),
      });
      if (result.url) {
        window.location.assign(result.url);
        return;
      }
      onBooked();
    } catch (err) {
      setError(err.message || "We couldn't book that. Please try again.");
      if (err.status === 409) setRefresh((n) => n + 1); // the time was taken: show what's still open
      setBusy(false);
    }
  }

  return (
    <form className="r01-tickets r01-book__form" onSubmit={submit} aria-label="Book">
      <div className="r01-tickets__row">
        <label htmlFor={`${ids}-offering`}>What</label>
        <select id={`${ids}-offering`} value={offering.id} onChange={(e) => setOfferingId(e.target.value)} disabled={busy}>
          {offerings.map((o) => (
            <option key={o.id} value={o.id}>
              {o.name || "Booking"}
            </option>
          ))}
        </select>
      </div>
      {offering.description && <div className="r01-book__description">{offering.description}</div>}
      <div className="r01-tickets__row">
        <label htmlFor={`${ids}-date`}>Date</label>
        <input
          id={`${ids}-date`}
          type="date"
          required
          min={today}
          max={wallTime(today, MAX_DAYS_AHEAD * 24 * 60).slice(0, 10)}
          value={date}
          onChange={(e) => setDate(e.target.value)}
          disabled={busy}
        />
      </div>
      {picksLength ? (
        <div className="r01-tickets__row">
          <label htmlFor={`${ids}-length`}>Length</label>
          <select id={`${ids}-length`} value={minutes} onChange={(e) => setMinutes(Number(e.target.value))} disabled={busy}>
            {LENGTHS.map((m) => (
              <option key={m} value={m}>
                {lengthLabel(m)}
              </option>
            ))}
          </select>
        </div>
      ) : (
        <div className="r01-tickets__note">{lengthLabel(defaultMinutes(offering))}</div>
      )}
      <fieldset className="r01-book__times" disabled={busy}>
        <legend>Time</legend>
        {!answer && <div className="r01-tickets__note">Checking open times…</div>}
        {answer?.error && <div className="r01-tickets__error">{answer.error}</div>}
        {answer?.slots && !answer.slots.length && <div className="r01-tickets__note">No open times on this day. Please try another.</div>}
        {answer?.slots?.map((s) => (
          <button
            key={s}
            type="button"
            className={`r01-book__time${s === start ? " r01-book__time--picked" : ""}`}
            aria-pressed={s === start}
            onClick={() => setStart(s)}
          >
            {timeLabel(s)}
          </button>
        ))}
      </fieldset>
      <div className="r01-tickets__row">
        <label htmlFor={`${ids}-name`}>Name</label>
        <input id={`${ids}-name`} type="text" autoComplete="name" required maxLength={100} value={name} onChange={(e) => setName(e.target.value)} disabled={busy} />
      </div>
      <div className="r01-tickets__row">
        <label htmlFor={`${ids}-email`}>Email</label>
        <input id={`${ids}-email`} type="email" autoComplete="email" required maxLength={254} value={email} onChange={(e) => setEmail(e.target.value)} disabled={busy} />
      </div>
      <div className="r01-book__message">
        <label htmlFor={`${ids}-message`}>Message (optional)</label>
        <textarea id={`${ids}-message`} rows={3} maxLength={2000} value={message} onChange={(e) => setMessage(e.target.value)} disabled={busy} />
      </div>
      {answer?.slots && (
        <div className="r01-tickets__total">
          Total <strong>{answer.price > 0 ? usd(answer.price) : "Free"}</strong>
        </div>
      )}
      {error && (
        <div className="r01-tickets__error" role="alert">
          {error}
        </div>
      )}
      <button type="submit" className="r01-button r01-button--ink" disabled={busy || !start}>
        {busy ? "Booking…" : answer?.price > 0 ? "Continue to payment" : "Book"}
      </button>
      {policy && <div className="r01-tickets__policy">{policy}</div>}
    </form>
  );
}
