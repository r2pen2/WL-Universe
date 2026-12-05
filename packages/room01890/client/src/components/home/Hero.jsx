import { memo, useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { Header, Text } from "../Wl.jsx";
import { HeroScene, TIMELINE } from "./heroScenes.jsx";

/*
 * Home hero (WL-43 / WL-44 / WL-45). The left side steps through TIMELINE (heroScenes.jsx): the
 * logo table drops in first; a play mat lands on it and games are played on it one after another
 * (each lifts off before the next drops in); then the meeting room; then chairs in a circle; then
 * the coffee table with its own contents (coffee, then chess); then back to the logo. The wordmark
 * and the copy fade in once.
 *
 * prefers-reduced-motion: the logo table, static, no cycling. Cycling pauses while the tab is
 * hidden. Every scene uses the same SVG viewBox, so the reserved box never changes (no layout shift).
 */

/**
 * The lift-off / crossfade between steps (matches .r01-lift and .r01-scene--out). Same table: the
 * contents lift off, then the next contents drop in. New table: the old scene fades out while the
 * new one drops in over it, inside the same SVG. Only that SVG re-renders; the copy is memoised.
 */
const OUT_MS = 450;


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

/** The TIMELINE step to show, the outgoing step during a change of table, and whether contents are lifting off. */
function useTimeline() {
  const reduced = useMediaQuery("(prefers-reduced-motion: reduce)");
  const visible = usePageVisible();
  // `?hero-step=N` starts at step N, for reviewing one step without waiting for the loop.
  const [index, setIndex] = useState(() => {
    const n = Number(new URLSearchParams(window.location.search).get("hero-step"));
    return Number.isInteger(n) && n > 0 && n < TIMELINE.length ? n : 0;
  });
  const [prev, setPrev] = useState(null); // index of the outgoing step while tables crossfade
  const [leaving, setLeaving] = useState(null); // "game" while the contents lift off

  useEffect(() => {
    if (reduced || !visible) return undefined; // paused; the current phase restarts when visible
    const step = TIMELINE[index];
    const nextIndex = (index + 1) % TIMELINE.length;
    const next = TIMELINE[nextIndex];
    let id;
    if (prev !== null) {
      id = setTimeout(() => setPrev(null), OUT_MS); // crossfade done
    } else if (leaving) {
      id = setTimeout(() => {
        setIndex(nextIndex);
        setLeaving(null);
      }, OUT_MS);
    } else {
      id = setTimeout(() => {
        if (next.scene !== step.scene) {
          setPrev(index); // new table: crossfade
          setIndex(nextIndex);
        } else if (step.game && step.game !== next.game) {
          setLeaving("game"); // same table: lift the contents off first
        } else {
          setIndex(nextIndex); // e.g. logo → mat + first game: the mat just lands
        }
      }, step.ms);
    }
    return () => clearTimeout(id);
  }, [index, prev, leaving, reduced, visible]);

  if (reduced) return { step: TIMELINE[0], next: null, prev: null, leaving: null };
  return {
    step: TIMELINE[index],
    next: TIMELINE[(index + 1) % TIMELINE.length],
    prev: prev === null ? null : TIMELINE[prev],
    leaving,
  };
}

/** The wordmark, copy and buttons. Memoised: the scene changing never re-renders or re-animates it. */
const HeroCopy = memo(function HeroCopy() {
  return (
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
  );
});

/** The scene, with its own timeline state, so stepping it re-renders nothing else. */
function HeroSceneCycle() {
  const { step, next, prev, leaving } = useTimeline();
  return <HeroScene step={step} next={next} prev={prev} leaving={leaving} />;
}

/** Hero: the scene on the left third line, the wordmark and "Book the room" on the right one. */
export function Hero() {
  return (
    <section id="home" className="r01-hero">
      <div className="r01-hero__inner">
        <div className="r01-hero__scene">
          <HeroSceneCycle />
        </div>
        <HeroCopy />
      </div>
    </section>
  );
}
