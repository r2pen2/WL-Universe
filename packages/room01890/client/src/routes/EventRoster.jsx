import { useCallback, useContext, useEffect, useMemo, useState } from "react";
import { Link, Navigate, useParams } from "react-router-dom";
import { AuthenticationManager } from "../libraries/Web-Legos/api/auth.ts";
import { cancelRegistration, fetchEventRoster, refundEveryone, setRegistrationCheckedIn } from "../libraries/Web-Legos/api/services.ts";
import { formatEventWhen } from "../libraries/Web-Legos/api/events.js";
import { toCsv } from "../libraries/Web-Legos/api/csv.js";
import { useEditPermissions } from "../api/permissions.jsx";
import { ReactComponent as BreadcrumbChevron } from "../assets/icons/breadcrumb-chevron.svg";

/**
 * /admin/events/:id/roster: who's coming to one event (WL-29) and refunds / cancellations (WL-30).
 * Built for a phone at the door: a search box, one big check-in button per registration, and counts
 * at the top. Refund and cancel free the spots; refunds go through Stripe on Heidi's own account,
 * and refunds she makes in her Stripe dashboard show up here too (wl-events' charge.refunded
 * webhook). The storefront's refund policy (WL-40) is shown as a reminder; it doesn't block anything.
 * Admins only (the "events" permission); everyone else is sent to the home page.
 */
export default function EventRoster() {
  const { events: isAdmin, ready } = useEditPermissions();
  useEffect(() => {
    document.title = "Roster | Room 01890";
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
  return <RosterAdmin />;
}

const usd = (cents) => (Number(cents) / 100).toLocaleString("en-US", { style: "currency", currency: "USD" });
/** What a refund would still send back, in cents (part may have been refunded in Stripe already). */
const refundable = (r) => Math.max(0, (Number(r.amountTotal) || 0) - (Number(r.amountRefunded) || 0));
const STATUS_LABELS = { paid: "Paid", held: "In checkout", cancelled: "Cancelled (not refunded)", refunded: "Refunded" };

function paidLabel(r) {
  const parts = [];
  if (r.amountTotal) parts.push(`${usd(r.amountTotal)}`);
  if (r.paidAt) parts.push(new Date(r.paidAt).toLocaleDateString("en-US", { month: "short", day: "numeric" }));
  if (r.status === "paid" && r.amountRefunded) parts.push(`${usd(r.amountRefunded)} refunded`);
  if (r.status === "refunded") parts.push(r.refundSource === "stripe" ? "refunded in Stripe" : "refunded");
  return parts.join(" · ");
}

/** The roster as a CSV file (WL-29). */
function downloadCsv(roster) {
  const head = ["Name", "Email", "Spots", "Status", "Paid (USD)", "Paid at", "Refunded (USD)", "Checked in", "Checked in at"];
  const rows = roster.registrations.map((r) => [
    r.name,
    r.email,
    r.quantity,
    STATUS_LABELS[r.status] || r.status,
    r.amountTotal ? (r.amountTotal / 100).toFixed(2) : "",
    r.paidAt || "",
    r.amountRefunded ? (r.amountRefunded / 100).toFixed(2) : "",
    r.checkedIn ? "yes" : "no",
    r.checkedInAt || "",
  ]);
  const url = URL.createObjectURL(new Blob([toCsv([head, ...rows])], { type: "text/csv;charset=utf-8" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = `roster-${(roster.event.title || roster.event.id).replace(/[^A-Za-z0-9]+/g, "-").toLowerCase()}.csv`;
  a.click();
  URL.revokeObjectURL(url);
}

function RosterAdmin() {
  const { id } = useParams();
  const { authenticationManager } = useContext(AuthenticationManager.Context);
  const [state, setState] = useState({ roster: null, loaded: false, error: "" });
  const [busy, setBusy] = useState("");
  const [search, setSearch] = useState("");

  const idToken = useCallback(() => {
    const user = authenticationManager?.auth?.currentUser;
    return user ? user.getIdToken() : Promise.reject(new Error("Sign in again."));
  }, [authenticationManager]);

  const load = useCallback(async () => {
    try {
      setState({ roster: await fetchEventRoster(id, await idToken()), loaded: true, error: "" });
    } catch (err) {
      // Keep the list that's on screen: a dropped connection at the door shouldn't empty the page.
      const error = err.message || "Couldn't load the roster.";
      setState((s) => ({ roster: s.roster, loaded: true, error: s.roster ? `This list may be out of date: ${error}` : error }));
    }
  }, [id, idToken]);

  useEffect(() => {
    load();
  }, [load]);

  const roster = state.roster;
  const shown = useMemo(() => {
    const q = search.trim().toLowerCase();
    const list = roster?.registrations || [];
    return q ? list.filter((r) => `${r.name} ${r.email}`.toLowerCase().includes(q)) : list;
  }, [roster, search]);

  async function run(key, fn) {
    setBusy(key);
    try {
      await fn();
    } catch (err) {
      window.alert(err.message || "That didn't work. Please try again.");
    }
    await load(); // after a failure too: the registration may have changed in Stripe or on another phone
    setBusy("");
  }

  const toggleCheckIn = (r) => run(r.id, async () => setRegistrationCheckedIn(id, r.id, !r.checkedIn, await idToken()));

  function cancel(r, refund) {
    const spots = `${r.quantity} ${r.quantity === 1 ? "spot" : "spots"}`;
    const what = refund
      ? r.status === "cancelled"
        ? `Refund ${usd(refundable(r))} to ${r.name}? Their spots are already free.`
        : `Refund ${usd(refundable(r))} to ${r.name} and free their ${spots}?`
      : `Cancel ${r.name}'s ${spots} without a refund? The spots open up again; you can still refund later.`;
    const policy = roster.policy ? `\n\nYour policy: ${roster.policy}` : "";
    if (!window.confirm(what + policy)) return;
    run(r.id, async () => cancelRegistration(id, r.id, refund, await idToken()));
  }

  function refundAll() {
    const due = roster.registrations.filter((r) => r.status === "paid" && r.amountTotal);
    if (!due.length) return window.alert("Nobody with spots on this event has a payment left to refund.");
    if (!window.confirm(`Refund all ${due.length} paid registrations for this cancelled event?`)) return;
    run("all", async () => {
      const result = await refundEveryone(id, await idToken());
      if (result.failed.length) {
        window.alert(`Refunded ${result.refunded}. These didn't go through; try again or refund them in Stripe:\n${result.failed.map((f) => `${f.name}: ${f.error}`).join("\n")}`);
      }
    });
  }

  const c = roster?.counts;
  return (
    <section className="r01-evpage r01-roster">
      <nav aria-label="Breadcrumbs" className="r01-breadcrumb">
        <Link to="/events">Events</Link>
        <BreadcrumbChevron className="r01-breadcrumb__chevron" aria-hidden="true" />
        <Link to={`/events/${id}`}>{roster?.event.title || "Event"}</Link>
        <BreadcrumbChevron className="r01-breadcrumb__chevron" aria-hidden="true" />
        <span aria-current="page">Roster</span>
      </nav>

      {!state.loaded && <div role="status">Loading…</div>}
      {state.error && (
        <div className="r01-tickets__error" role="alert">
          {state.error}
        </div>
      )}

      {roster && (
        <>
          <h1 className="r01-evdetail__title">{roster.event.title || "Untitled event"}</h1>
          <div className="r01-store__offering-meta">{formatEventWhen(roster.event)}</div>

          <div className="r01-roster__counts" role="status">
            <span>
              <strong>{c.checkedIn}</strong> of {c.paid} checked in
            </span>
            <span>
              <strong>{c.paid}</strong>
              {c.capacity ? ` of ${c.capacity}` : ""} spots paid
            </span>
            {c.left !== null && (
              <span>
                <strong>{c.left}</strong> left
              </span>
            )}
            {c.held > 0 && (
              <span>
                <strong>{c.held}</strong> in checkout
              </span>
            )}
            {c.refunded > 0 && (
              <span>
                <strong>{c.refunded}</strong> refunded
              </span>
            )}
          </div>

          {roster.policy && (
            <div className="r01-roster__policy">
              <strong>Your refund policy:</strong> {roster.policy}
            </div>
          )}

          <div className="r01-roster__tools">
            <input
              type="search"
              className="r01-roster__search"
              placeholder="Find a name or email"
              aria-label="Find a name or email"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
            <button type="button" className="r01-button r01-button--paper" onClick={() => downloadCsv(roster)} disabled={!roster.registrations.length}>
              Export CSV
            </button>
            {roster.event.status === "cancelled" && (
              <button type="button" className="r01-button r01-button--ink" onClick={refundAll} disabled={busy === "all"}>
                {busy === "all" ? "Refunding…" : "Refund everyone"}
              </button>
            )}
          </div>

          {!roster.registrations.length && <div className="r01-store__empty">Nobody has registered yet.</div>}
          <ul className="r01-store__offerings">
            {shown.map((r) => (
              <li key={r.id} className={`r01-store__offering r01-roster__row r01-roster__row--${r.status}`}>
                <div className="r01-store__offering-body">
                  <strong className="r01-store__offering-name">
                    {r.name || "(no name)"}
                    {r.quantity > 1 ? ` × ${r.quantity}` : ""}
                  </strong>
                  <div className="r01-store__offering-meta">
                    {STATUS_LABELS[r.status] || r.status}
                    {paidLabel(r) ? ` · ${paidLabel(r)}` : ""}
                  </div>
                  <div className="r01-store__offering-description">{r.email}</div>
                  {(r.status === "paid" || r.status === "cancelled") && (
                    <div className="r01-roster__actions">
                      {r.amountTotal > 0 && (
                        <button type="button" className="r01-roster__link" disabled={busy === r.id} onClick={() => cancel(r, true)}>
                          Refund
                        </button>
                      )}
                      {r.status === "paid" && (
                        <button type="button" className="r01-roster__link" disabled={busy === r.id} onClick={() => cancel(r, false)}>
                          Cancel without refund
                        </button>
                      )}
                    </div>
                  )}
                </div>
                {r.status === "paid" && (
                  <button
                    type="button"
                    className={`r01-button ${r.checkedIn ? "r01-button--ink" : "r01-button--paper"} r01-roster__checkin`}
                    aria-pressed={r.checkedIn}
                    disabled={busy === r.id}
                    onClick={() => toggleCheckIn(r)}
                  >
                    {r.checkedIn ? "✓ Checked in" : "Check in"}
                  </button>
                )}
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}
