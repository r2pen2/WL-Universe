import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { Header, Text } from "../Wl.jsx";
import { HeroScene, TIMELINE } from "./heroScenes.jsx";

/*
 * Home hero (WL-43 / WL-44 / WL-45). The left side steps through TIMELINE (heroScenes.jsx): the
 * logo table drops in first; a play mat lands on it and games are played on it one after another
 * (each lifts off before the next drops in); then the meeting room; then the coffee table with its
 * own contents (coffee, then chess); then back to the logo. The wordmark and the copy fade in once.
 *
 * prefers-reduced-motion: the logo table, static, no cycling. Cycling pauses while the tab is
 * hidden. Every scene uses the same SVG viewBox, so the reserved box never changes (no layout shift).
 */

/** The lift-off / fade-out between steps (matches .r01-lift and .r01-scene--out). */
const OUT_MS = 450;

/** What leaves when going from step a to step b: the whole scene, the table's contents, or nothing. */
function leavingKind(a, b) {
  if (a.scene !== b.scene) return "scene";
  if (a.game && a.game !== b.game) return "game";
  return null;
}

function useMediaQuery(query) {
  const [matches, setMatches] = useState(() => typeof window !== "undefined" && !!window.matchMedia?.(query).matches);
  useEffect(() => {
    const list = window.matchMedia?.(query);
    if (!list) return undefined;
    const onChange = () => setMatches(list.matches);
    list.addEventListener("change", onChange);
    return () => list.removeEventListener("change", onChange);
  }, [query]);
  return matches;
}

function usePageVisible() {
  const [visible, setVisible] = useState(() => typeof document === "undefined" || !document.hidden);
  useEffect(() => {
    const onChange = () => setVisible(!document.hidden);
    document.addEventListener("visibilitychange", onChange);
    return () => document.removeEventListener("visibilitychange", onChange);
  }, []);
  return visible;
}

/** The TIMELINE step to show, and what (if anything) is on its way out. */
function useTimeline() {
  const reduced = useMediaQuery("(prefers-reduced-motion: reduce)");
  const visible = usePageVisible();
  // `?hero-step=N` starts at step N, for reviewing one step without waiting for the loop.
  const [index, setIndex] = useState(() => {
    const n = Number(new URLSearchParams(window.location.search).get("hero-step"));
    return Number.isInteger(n) && n > 0 && n < TIMELINE.length ? n : 0;
  });
  const [leaving, setLeaving] = useState(null);

  useEffect(() => {
    if (reduced || !visible) return undefined; // paused; the current phase restarts when visible
    const step = TIMELINE[index];
    const nextIndex = (index + 1) % TIMELINE.length;
    const advance = () => {
      setIndex(nextIndex);
      setLeaving(null);
    };
    const id = leaving
      ? setTimeout(advance, OUT_MS)
      : setTimeout(() => {
          const kind = leavingKind(step, TIMELINE[nextIndex]);
          if (kind) setLeaving(kind);
          else advance(); // e.g. logo → mat + first game: nothing leaves, the mat just lands
        }, step.ms);
    return () => clearTimeout(id);
  }, [index, leaving, reduced, visible]);

  return reduced ? { index: 0, leaving: null } : { index, leaving };
}

/** Hero: the scene on the left third line, the wordmark and "Book the room" on the right one. */
export function Hero() {
  const { index, leaving } = useTimeline();
  const step = TIMELINE[index];
  return (
    <section id="home" className="r01-hero">
      <div className="r01-hero__inner">
        <div className="r01-hero__scene">
          <HeroScene key={step.scene.id} step={step} leaving={leaving} />
        </div>
        <div className="r01-hero__copy">
          <Text id="hero-eyebrow" className="r01-eyebrow r01-hero__reveal" />
          <h1 className="r01-wordmark r01-hero__reveal" aria-label="room01890">
            <span className="r01-wordmark__room">room</span>
            <span className="r01-wordmark__zip">01890</span>
          </h1>
          <div className="r01-hero__reveal r01-hero__reveal--late">
            <Header id="hero-header" level={2} className="r01-hero__title" />
            <Text id="hero-text" className="r01-hero__text" />
            <div className="r01-hero__actions">
              <Link to="/book-online" className="r01-button r01-button--red r01-hero__button">
                Book the room
              </Link>
              <Link to="/events" className="r01-hero__link">
                See upcoming events
              </Link>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
