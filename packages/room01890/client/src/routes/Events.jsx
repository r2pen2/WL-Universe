import { useContext, useEffect } from "react";
import { Link } from "react-router-dom";
import { AnalyticsManager } from "../libraries/Web-Legos/api/analytics.ts";
import { Header, Text } from "../components/Wl.jsx";
import { EventCard, NewEventButton, StorefrontSettingsLink, useEventEditor, useEvents } from "../components/events/Events.jsx";
import { ReactComponent as BreadcrumbChevron } from "../assets/icons/breadcrumb-chevron.svg";

/** /events: every upcoming event (soonest first), with past events folded away below. */
export default function Events() {
  const { analyticsManager } = useContext(AnalyticsManager.Context);
  const { upcoming, past, loaded } = useEvents();
  const { modal, openNew, openEdit } = useEventEditor();

  useEffect(() => {
    document.title = "Events | Room 01890";
    analyticsManager?.logPageView("events");
  }, [analyticsManager]);

  return (
    <section className="r01-evpage">
      {modal}
      <nav aria-label="Breadcrumbs" className="r01-breadcrumb">
        <Link to="/">Home</Link>
        <BreadcrumbChevron className="r01-breadcrumb__chevron" aria-hidden="true" />
        <span aria-current="page">Events</span>
      </nav>

      <Header id="events-page-header" level={1} className="r01-evpage__title" />
      <Text id="events-page-text" className="r01-evpage__intro" />

      <div className="r01-evpage__new">
        <NewEventButton onNew={openNew} />
        <StorefrontSettingsLink />
      </div>

      {loaded && !upcoming.length && <Text id="events-empty-text" className="r01-evempty" />}
      <div className="r01-evlist">
        {upcoming.map((event) => (
          <EventCard key={event.id} event={event} onEdit={openEdit} />
        ))}
      </div>

      {past.length > 0 && (
        <details className="r01-evpast">
          <summary>Past events ({past.length})</summary>
          <div className="r01-evlist">
            {past.map((event) => (
              <EventCard key={event.id} event={event} onEdit={openEdit} past />
            ))}
          </div>
        </details>
      )}
    </section>
  );
}
