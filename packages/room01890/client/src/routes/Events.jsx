import { useContext, useEffect } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { filterByLevel, levelsIn } from "../libraries/Web-Legos/api/events.js";
import { AnalyticsManager } from "../libraries/Web-Legos/api/analytics.ts";
import { Header, Text } from "../components/Wl.jsx";
import { EventCard, LevelFilter, NewEventButton, StorefrontSettingsLink, useEventEditor, useEvents } from "../components/events/Events.jsx";
import { ReactComponent as BreadcrumbChevron } from "../assets/icons/breadcrumb-chevron.svg";

/**
 * /events: every upcoming event (soonest first), with past events folded away below. Lessons can be
 * filtered by level (WL-38); the choice is kept in ?level= so a link can point at one level.
 */
export default function Events() {
  const { analyticsManager } = useContext(AnalyticsManager.Context);
  const { upcoming, past, loaded } = useEvents();
  const { modal, openNew, openEdit } = useEventEditor();
  const [searchParams, setSearchParams] = useSearchParams();
  const levels = levelsIn(upcoming);
  const level = levels.includes(searchParams.get("level")) ? searchParams.get("level") : "";
  const shown = filterByLevel(upcoming, level);
  const chooseLevel = (next) => setSearchParams(next ? { level: next } : {}, { replace: true });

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

      <LevelFilter levels={levels} value={level} onChange={chooseLevel} />
      {loaded && !upcoming.length && <Text id="events-empty-text" className="r01-evempty" />}
      <div className="r01-evlist">
        {shown.map((event) => (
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
