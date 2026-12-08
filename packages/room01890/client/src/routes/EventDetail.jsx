import { useContext, useEffect } from "react";
import { Link, useParams, useSearchParams } from "react-router-dom";
import { AnalyticsManager } from "../libraries/Web-Legos/api/analytics.ts";
import { cmsAssetUrl } from "../libraries/Web-Legos/api/cms.ts";
import { eventLevel, eventParagraphs, eventStatus, formatEventWhen, levelLabel } from "../libraries/Web-Legos/api/events.js";
import { EditEventButton, EventKindBadge, EventStatusBadge, RosterLink, useEventEditor, useEvents } from "../components/events/Events.jsx";
import TicketBox from "../components/events/TicketBox.jsx";
import { ReactComponent as BreadcrumbChevron } from "../assets/icons/breadcrumb-chevron.svg";

/**
 * /events/:id: one event's photo, details and description, and its TicketBox ("Get a spot", or the
 * "Register" link). Stripe Checkout sends a buyer back with ?registered=<session id> (WL-28).
 */
export default function EventDetail() {
  const { id } = useParams();
  const [searchParams] = useSearchParams();
  const registered = Boolean(searchParams.get("registered"));
  const { analyticsManager } = useContext(AnalyticsManager.Context);
  const { all, loaded, isAdmin } = useEvents();
  const { modal, openEdit } = useEventEditor();

  const found = all.find((e) => e.id === id);
  // Drafts are only visible to admins.
  const event = found && (isAdmin || eventStatus(found) !== "draft") ? found : null;

  useEffect(() => {
    document.title = `${event?.title || "Event"} | Room 01890`;
  }, [event?.title]);
  useEffect(() => {
    analyticsManager?.logPageView("event");
  }, [analyticsManager]);

  return (
    <section className="r01-evpage">
      {modal}
      <nav aria-label="Breadcrumbs" className="r01-breadcrumb">
        <Link to="/">Home</Link>
        <BreadcrumbChevron className="r01-breadcrumb__chevron" aria-hidden="true" />
        <Link to="/events">Events</Link>
        <BreadcrumbChevron className="r01-breadcrumb__chevron" aria-hidden="true" />
        <span aria-current="page">{event?.title || "Event"}</span>
      </nav>

      {loaded && !event && (
        <div className="r01-evdetail__missing">
          We couldn't find that event. <Link to="/events">See all events</Link>
        </div>
      )}

      {registered && (
        <div className="r01-tickets__done" role="status">
          You're in! Check your email for your confirmation.
        </div>
      )}

      {event && (
        <article className="r01-evdetail">
          {event.image && (
            <div className="r01-evdetail__media">
              <img src={cmsAssetUrl(event.image)} alt="" className="r01-cover" />
            </div>
          )}
          <div className="r01-evdetail__body">
            <EventStatusBadge event={event} />
            <EventKindBadge event={event} />
            <h1 className="r01-evdetail__title">{event.title || "Untitled event"}</h1>
            <dl className="r01-evdetail__facts">
              <dt>When</dt>
              <dd>{formatEventWhen(event)}</dd>
              {eventLevel(event) && (
                <>
                  <dt>Level</dt>
                  <dd>{levelLabel(eventLevel(event))}</dd>
                </>
              )}
              {event.location && (
                <>
                  <dt>Where</dt>
                  <dd>{event.location}</dd>
                </>
              )}
              {event.price && (
                <>
                  <dt>Price</dt>
                  <dd>{event.price}</dd>
                </>
              )}
              {Number(event.capacity) > 0 && (
                <>
                  <dt>Spots</dt>
                  <dd>{event.capacity}</dd>
                </>
              )}
            </dl>
            <hr className="r01-service__rule" />
            <div className="r01-evdetail__description">
              {eventParagraphs(event).map((paragraph, i) => (
                <p key={i}>{paragraph}</p>
              ))}
            </div>
            <div className="r01-evcard__actions">
              <TicketBox event={event} />
              <EditEventButton event={event} onEdit={openEdit} />
              <RosterLink event={event} />
            </div>
          </div>
        </article>
      )}
    </section>
  );
}
