import { useEffect, useState } from "react";
import { Link, Navigate } from "react-router-dom";
import { WLOffering, WLStorefrontSettings } from "../libraries/Web-Legos/api/models.ts";
import { closedDates, HOURS_FIELDS, parseHours, policyText, WEEKDAY_NAMES } from "../libraries/Web-Legos/api/storefront.js";
import { AddModelButton, ModelEditButton, ModelEditModal } from "../libraries/Web-Legos/components/Modals.jsx";
import { useEditPermissions } from "../api/permissions.jsx";
import { Header, Text } from "../components/Wl.jsx";
import { useOfferings, useStorefrontSettings } from "../components/storefront/storefront.js";
import { ReactComponent as BreadcrumbChevron } from "../assets/icons/breadcrumb-chevron.svg";

/**
 * /admin/storefront (WL-40): Heidi's settings for the whole storefront. Opening hours, closed dates,
 * the cancellation policy and default capacities are one WLStorefrontSettings record; offerings are
 * WLOffering records. Both are edited with web-legos' ModelEditModal. Admins only (the "events"
 * permission); everyone else is sent to the home page.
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
