import { useContext, useEffect, useState } from "react";
import { Link, Navigate } from "react-router-dom";
import { WLOffering, WLStorefrontSettings } from "../libraries/Web-Legos/api/models.ts";
import { closedDates, HOURS_FIELDS, parseHours, policyText, WEEKDAY_NAMES } from "../libraries/Web-Legos/api/storefront.js";
import { AddModelButton, ModelEditButton, ModelEditModal } from "../libraries/Web-Legos/components/Modals.jsx";
import { AuthenticationManager } from "../libraries/Web-Legos/api/auth.ts";
import { cancelBooking, fetchBookings } from "../libraries/Web-Legos/api/services.ts";
import { lengthLabel, timeLabel } from "./Book.jsx";
import { useEditPermissions } from "../api/permissions.jsx";
import { Header, Text } from "../components/Wl.jsx";
import { useOfferings, useStorefrontSettings } from "../components/storefront/storefront.js";
import { ReactComponent as BreadcrumbChevron } from "../assets/icons/breadcrumb-chevron.svg";

/**
 * /admin/storefront (WL-40): Heidi's settings for the whole storefront. Opening hours, closed dates,
 * the cancellation policy and default capacities are one WLStorefrontSettings record; offerings are
 * WLOffering records. Both are edited with web-legos' ModelEditModal. Admins only (the "events"
 * permission); everyone else is sent to the home page. Upcoming bookings (WL-39) are listed at the
 * end, from wl-events, with a cancel button each.
 */
export default function StorefrontSettings() {
  const { events: isAdmin, ready } = useEditPermissions();

  useEffect(() => {
    document.title = "Storefront settings | Room 01890";
  }, []);

  if (ready && !isAdmin) return <Navigate to="/" replace />;
  if (!isAdmin) {
    return (
      <section className="r01-evpage">
        <div className="r01-store__checking" role="status">
          Checking your sign-in…
        </div>
      </section>
    );
  }
  return <StorefrontAdmin />;
}

const minutesText = (m) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
const usd = (n) => n.toLocaleString("en-US", { style: "currency", currency: "USD" });

/** "10:00–18:00", "Closed", or the stored text flagged as unreadable. */
function hoursText(value) {
  if (!String(value || "").trim()) return "Closed";
  const hours = parseHours(value);
  return hours ? `${minutesText(hours.open)}–${minutesText(hours.close)}` : `"${value}" (not read as hours; closed)`;
}

function StorefrontAdmin() {
  const { record, settings, loaded } = useStorefrontSettings();
  const { offerings, loaded: offeringsLoaded } = useOfferings();
  const [editModalOpen, setEditModalOpen] = useState(false);
  const [currentModel, setCurrentModel] = useState(() => new WLStorefrontSettings());

  // Monday first, as people read a week.
  const week = [1, 2, 3, 4, 5, 6, 0];
  const dates = closedDates(settings);
  const policy = policyText(settings);

  const editSettingsButton = (label) => (
    <ModelEditButton
      userCanEdit
      model={WLStorefrontSettings}
      data={record}
      setCurrentModel={setCurrentModel}
      setEditModalOpen={setEditModalOpen}
      buttonComponent={
        <button type="button" className="r01-button r01-button--ink r01-evnew">
          {label}
        </button>
      }
    />
  );

  return (
    <section className="r01-evpage r01-store">
      <ModelEditModal model={currentModel} open={editModalOpen} setOpen={setEditModalOpen} />
      <nav aria-label="Breadcrumbs" className="r01-breadcrumb">
        <Link to="/">Home</Link>
        <BreadcrumbChevron className="r01-breadcrumb__chevron" aria-hidden="true" />
        <Link to="/events">Events</Link>
        <BreadcrumbChevron className="r01-breadcrumb__chevron" aria-hidden="true" />
        <span aria-current="page">Storefront settings</span>
      </nav>

      <Header id="storefront-page-header" level={1} className="r01-evpage__title" />
      <Text id="storefront-page-text" className="r01-evpage__intro" />

      <div className="r01-store__section">
        <Header id="storefront-hours-header" level={2} className="r01-store__heading" />
        {!loaded ? (
          <div role="status">Loading…</div>
        ) : (
          <>
            <dl className="r01-evdetail__facts r01-store__facts">
              {week.map((day) => (
                <div key={day} className="r01-store__fact">
                  <dt>{WEEKDAY_NAMES[day]}</dt>
                  <dd>{hoursText(settings[HOURS_FIELDS[day]])}</dd>
                </div>
              ))}
              <div className="r01-store__fact">
                <dt>Closed dates</dt>
                <dd>{dates.length ? dates.join(", ") : "None"}</dd>
              </div>
              <div className="r01-store__fact">
                <dt>Policy</dt>
                <dd className="r01-store__policy">{policy || "None (nothing is shown on event pages or in emails)"}</dd>
              </div>
            </dl>
            <div className="r01-store__actions">{editSettingsButton("Edit hours & policy")}</div>
          </>
        )}
      </div>

      <div className="r01-store__section">
        <Header id="storefront-offerings-header" level={2} className="r01-store__heading" />
        {offeringsLoaded && !offerings.length && <div className="r01-store__empty">No offerings yet.</div>}
        <ul className="r01-store__offerings">
          {offerings.map((offering) => (
            <li key={offering.id} className={`r01-store__offering${offering.active === false ? " r01-store__offering--inactive" : ""}`}>
              <div className="r01-store__offering-body">
                <strong className="r01-store__offering-name">{offering.name || "Untitled offering"}</strong>
                {offering.active === false && <span className="r01-evbadge">Not offered</span>}
                <div className="r01-store__offering-meta">
                  {typeof offering.price === "number" ? `${usd(offering.price)} ${offering.priceUnit || "per booking"}` : "No set price"}
                  {offering.defaultMinutes ? ` · ${offering.defaultMinutes} minutes` : ""}
                  {offering.usesRoom ? " · uses the room" : ""}
                </div>
                {offering.description && <div className="r01-store__offering-description">{offering.description}</div>}
              </div>
              <ModelEditButton
                userCanEdit
                model={WLOffering}
                data={offering}
                setCurrentModel={setCurrentModel}
                setEditModalOpen={setEditModalOpen}
                buttonComponent={
                  <button type="button" className="r01-button r01-button--paper r01-evedit">
                    Edit
                  </button>
                }
              />
            </li>
          ))}
        </ul>
        <div className="r01-store__actions">
          <AddModelButton
            userCanEdit
            model={WLOffering}
            setCurrentModel={setCurrentModel}
            setEditModalOpen={setEditModalOpen}
            buttonComponent={
              <button type="button" className="r01-button r01-button--ink r01-evnew">
                New offering
              </button>
            }
          />
        </div>
      </div>

      <BookingsAdmin />

      <div className="r01-store__section">
        <Header id="storefront-defaults-header" level={2} className="r01-store__heading" />
        {loaded && (
          <>
            <dl className="r01-evdetail__facts r01-store__facts">
              <div className="r01-store__fact">
                <dt>Lesson capacity</dt>
                <dd>{settings.defaultLessonCapacity ?? "Not set"} (new events start with this)</dd>
              </div>
              <div className="r01-store__fact">
                <dt>Room at tables</dt>
                <dd>{settings.roomCapacityTables ?? "Not set"}</dd>
              </div>
              <div className="r01-store__fact">
                <dt>Room in rows</dt>
                <dd>{settings.roomCapacityRows ?? "Not set"}</dd>
              </div>
            </dl>
            <div className="r01-store__actions">{editSettingsButton("Edit defaults")}</div>
          </>
        )}
      </div>
    </section>
  );
}

/** "Tue, Jan 12" from "YYYY-MM-DDTHH:MM". */
function dayLabel(start) {
  const [y, m, d] = start.slice(0, 10).split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString("en-US", { timeZone: "UTC", weekday: "short", month: "short", day: "numeric" });
}

const minutesBetween = (start, end) => (Date.parse(`${end}:00Z`) - Date.parse(`${start}:00Z`)) / 60000;

/**
 * Upcoming bookings (WL-39, R4): offering, time, name, email, message, paid or not, and a cancel
 * button that frees the time. Refunds stay in Stripe. wl-events checks the admin's sign-in through
 * wl-auth, so this sends the Firebase ID token.
 */
function BookingsAdmin() {
  const { authenticationManager } = useContext(AuthenticationManager.Context);
  const [state, setState] = useState({ bookings: [], loaded: false, error: "" });
  const [cancelling, setCancelling] = useState("");

  const idToken = () => {
    const user = authenticationManager?.auth?.currentUser;
    return user ? user.getIdToken() : Promise.reject(new Error("Sign in again."));
  };

  async function load() {
    try {
      setState({ bookings: await fetchBookings(await idToken()), loaded: true, error: "" });
    } catch (err) {
      setState({ bookings: [], loaded: true, error: err.message || "Couldn't load bookings." });
    }
  }

  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function cancel(booking) {
    if (!window.confirm(`Cancel ${booking.name}'s booking on ${dayLabel(booking.start)} at ${timeLabel(booking.start)}? The time opens up again. Refunds are done in Stripe.`)) return;
    setCancelling(booking.id);
    try {
      await cancelBooking(booking.id, await idToken());
      await load();
    } catch (err) {
      window.alert(err.message || "Couldn't cancel that booking.");
    }
    setCancelling("");
  }

  return (
    <div className="r01-store__section">
      <Header id="storefront-bookings-header" level={2} className="r01-store__heading" />
      {!state.loaded && <div role="status">Loading…</div>}
      {state.error && (
        <div className="r01-tickets__error" role="alert">
          {state.error}
        </div>
      )}
      {state.loaded && !state.error && !state.bookings.length && <div className="r01-store__empty">No upcoming bookings.</div>}
      <ul className="r01-store__offerings">
        {state.bookings.map((b) => (
          <li key={b.id} className="r01-store__offering">
            <div className="r01-store__offering-body">
              <strong className="r01-store__offering-name">
                {dayLabel(b.start)}, {timeLabel(b.start)}–{timeLabel(b.end)}
              </strong>
              <div className="r01-store__offering-meta">
                {b.offeringName} · {lengthLabel(minutesBetween(b.start, b.end))} ·{" "}
                {b.status === "held" ? "Waiting for payment" : b.paid ? `Paid ${usd((b.amountTotal || 0) / 100)}` : b.amount > 0 ? "Not paid" : "Free"}
              </div>
              <div className="r01-store__offering-description">
                {b.name} · {b.email}
                {b.message ? `\n${b.message}` : ""}
              </div>
            </div>
            <button type="button" className="r01-button r01-button--paper r01-evedit" disabled={cancelling === b.id} onClick={() => cancel(b)}>
              {cancelling === b.id ? "Cancelling…" : "Cancel"}
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}
