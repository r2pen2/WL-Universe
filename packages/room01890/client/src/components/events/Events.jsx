/**
 * Events: wl-cms "events" models (WLEvent; stored per site as events-R01), listed on the home page,
 * /events and /events/:id. Signed-in admins with the "events" permission add and edit them in place
 * with web-legos' ModelEditModal.
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { WLEvent } from "../../libraries/Web-Legos/api/models.ts";
import { CmsManager, cmsAssetUrl } from "../../libraries/Web-Legos/api/cms.ts";
import {
  canRegister,
  eventDateParts,
  eventKind,
  eventLevel,
  eventStatus,
  formatEventWhen,
  isOnSale,
  levelLabel,
  splitEvents,
} from "../../libraries/Web-Legos/api/events.js";
import { ModelEditModal } from "../../libraries/Web-Legos/components/Modals.jsx";
import { useEditPermissions } from "../../api/permissions.jsx";
import { Header, Text } from "../Wl.jsx";
import { useStorefrontSettings } from "../storefront/storefront.js";

/** Loads the site's events once. Drafts are included only for admins. */
export function useEvents() {
  const { events: isAdmin } = useEditPermissions();
  const [all, setAll] = useState([]);
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    let cancelled = false;
    // Straight through CmsManager (not fetchModelData) so a failed request still settles.
    CmsManager.getShared()
      .fetch(`/site-models?collection=${new WLEvent().collection}`)
      .then((res) => (res.ok ? res.json() : Promise.reject(new Error(`HTTP ${res.status}`))))
      .then((data) => {
        if (!cancelled) setAll(Array.isArray(data) ? data : []);
      })
      .catch((err) => console.warn("room01890: couldn't load events", err))
      .finally(() => {
        if (!cancelled) setLoaded(true);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const { upcoming, past } = useMemo(() => splitEvents(all, { includeDrafts: isAdmin }), [all, isAdmin]);
  return { all, upcoming, past, loaded, isAdmin };
}

/**
 * One ModelEditModal per page, plus openers for "New event" and "Edit". A new event starts as a
 * beginner lesson (WL-38: lessons are what Heidi runs; no tournaments yet) with the storefront's
 * default lesson capacity (WL-40, R5.1). Kind and level are fields in the same editor.
 */
export function useEventEditor() {
  const [open, setOpen] = useState(false);
  const [model, setModel] = useState(() => new WLEvent());
  const { settings } = useStorefrontSettings();
  const defaultCapacity = settings.defaultLessonCapacity ?? null;

  const openNew = useCallback(() => {
    const event = new WLEvent();
    event.numbers.capacity = defaultCapacity;
    event.shortStrings.kind = "lesson";
    event.shortStrings.level = "beginner";
    setModel(event);
    setOpen(true);
  }, [defaultCapacity]);
  const openEdit = useCallback((event) => {
    setModel(new WLEvent().fromFirestore(event));
    setOpen(true);
  }, []);

  const modal = <ModelEditModal model={model} open={open} setOpen={setOpen} />;
  return { modal, openNew, openEdit };
}

/** "Draft" (admins only), "Registration closed" or "Cancelled"; nothing for open events. */
export function EventStatusBadge({ event }) {
  const status = eventStatus(event);
  if (status === "open") return null;
  const label = { draft: "Draft (only admins see this)", closed: "Registration closed", cancelled: "Cancelled" }[status];
  return <span className={`r01-evbadge r01-evbadge--${status}`}>{label}</span>;
}

/** "Lesson · Beginner" / "Tournament" (WL-38); nothing for a plain event. */
export function EventKindBadge({ event }) {
  const kind = eventKind(event);
  if (kind === "event") return null;
  const level = eventLevel(event);
  return (
    <span className={`r01-evbadge r01-evbadge--kind${level ? ` r01-evbadge--${level}` : ""}`}>
      {kind === "lesson" ? "Lesson" : "Tournament"}
      {level ? ` · ${levelLabel(level)}` : ""}
    </span>
  );
}

/**
 * Level filter for /events (WL-38): "All levels" plus each level the upcoming lessons have. Hidden
 * when there are no lessons with a level.
 */
export function LevelFilter({ levels, value, onChange }) {
  if (!levels.length) return null;
  const options = [["", "All levels"], ...levels.map((l) => [l, levelLabel(l)])];
  return (
    <div className="r01-evfilter" role="group" aria-label="Filter lessons by level">
      {options.map(([level, label]) => (
        <button
          key={level || "all"}
          type="button"
          className={`r01-evfilter__chip${value === level ? " r01-evfilter__chip--on" : ""}`}
          aria-pressed={value === level}
          onClick={() => onChange(level)}
        >
          {label}
        </button>
      ))}
    </div>
  );
}

/** Admin-only link to the event's roster and check-in (WL-29). */
export function RosterLink({ event }) {
  const { events: isAdmin } = useEditPermissions();
  if (!isAdmin) return null;
  return (
    <Link to={`/admin/events/${event.id}/roster`} className="r01-button r01-button--paper r01-evedit">
      Roster
    </Link>
  );
}

/** The "Register" link, when the event is open and has one. */
export function RegisterButton({ event, className = "" }) {
  if (!canRegister(event)) return null;
  return (
    <a href={event.registerUrl} className={`r01-button r01-button--ink ${className}`}>
      Register
    </a>
  );
}

/** Admin-only edit button. */
export function EditEventButton({ event, onEdit }) {
  const { events: isAdmin } = useEditPermissions();
  if (!isAdmin) return null;
  return (
    <button type="button" className="r01-button r01-button--paper r01-evedit" onClick={() => onEdit(event)}>
      Edit event
    </button>
  );
}

/** Admin-only "New event" button. */
export function NewEventButton({ onNew }) {
  const { events: isAdmin } = useEditPermissions();
  if (!isAdmin) return null;
  return (
    <button type="button" className="r01-button r01-button--ink r01-evnew" onClick={onNew}>
      New event
    </button>
  );
}

/** Admin-only link to /admin/storefront (WL-40), next to "New event". */
export function StorefrontSettingsLink() {
  const { events: isAdmin } = useEditPermissions();
  if (!isAdmin) return null;
  return (
    <Link to="/admin/storefront" className="r01-button r01-button--paper r01-evnew">
      Storefront settings
    </Link>
  );
}

/** A list row: date tile, photo, title, when / where / price, and links. */
export function EventCard({ event, onEdit, past = false }) {
  const date = eventDateParts(event);
  const title = event.title || "Untitled event";
  return (
    <article className={`r01-evcard${past ? " r01-evcard--past" : ""}`}>
      <div className="r01-evcard__date" aria-hidden="true">
        {date ? (
          <>
            <span className="r01-evcard__month">{date.month}</span>
            <span className="r01-evcard__day">{date.day}</span>
            <span className="r01-evcard__weekday">{date.weekday}</span>
          </>
        ) : (
          <span className="r01-evcard__month">TBA</span>
        )}
      </div>
      {event.image && (
        <Link to={`/events/${event.id}`} className="r01-evcard__media" tabIndex={-1} aria-hidden="true">
          <img src={cmsAssetUrl(event.image)} alt="" className="r01-cover" loading="lazy" />
        </Link>
      )}
      <div className="r01-evcard__body">
        <EventStatusBadge event={event} />
        <EventKindBadge event={event} />
        <h3 className="r01-evcard__title">
          <Link to={`/events/${event.id}`}>{title}</Link>
        </h3>
        <div className="r01-evcard__meta">{formatEventWhen(event)}</div>
        {event.location && <div className="r01-evcard__meta">{event.location}</div>}
        {event.price && <div className="r01-evcard__meta r01-evcard__price">{event.price}</div>}
        <div className="r01-evcard__actions">
          {!past &&
            (isOnSale(event) ? (
              // Tickets sold here (WL-28): the event page has the TicketBox and spots left.
              <Link to={`/events/${event.id}`} className="r01-button r01-button--ink">
                Get a spot
              </Link>
            ) : (
              <RegisterButton event={event} />
            ))}
          <Link to={`/events/${event.id}`} className="r01-evcard__more">
            Details
          </Link>
          <EditEventButton event={event} onEdit={onEdit} />
          <RosterLink event={event} />
        </div>
      </div>
    </article>
  );
}

/** Home page strip: the next few events and a link to /events. Hidden when there are none (except for admins). */
export function UpcomingEvents({ limit = 3 }) {
  const { upcoming, loaded, isAdmin } = useEvents();
  const { modal, openNew, openEdit } = useEventEditor();

  if (!loaded || (!upcoming.length && !isAdmin)) return null;

  return (
    <div className="r01-upcoming" id="upcoming-events">
      {modal}
      <Header id="events-upcoming-header" level={3} className="r01-upcoming__title" />
      {upcoming.length ? (
        <div className="r01-evlist">
          {upcoming.slice(0, limit).map((event) => (
            <EventCard key={event.id} event={event} onEdit={openEdit} />
          ))}
        </div>
      ) : (
        <Text id="events-empty-text" className="r01-evempty" />
      )}
      <div className="r01-upcoming__footer">
        <Link to="/events" className="r01-button r01-button--ink">
          See all events
        </Link>
        <NewEventButton onNew={openNew} />
      </div>
    </div>
  );
}
