import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import "../assets/style/card-carousel.css";

/** Pixels the mouse must move before a press becomes a drag (so plain clicks still work). */
const DRAG_THRESHOLD = 6;
/** A drag this long moves at least one card, even if it didn't reach the next card's center. */
const FLICK_DISTANCE = 40;
/** How long scrolling must be quiet before a looping carousel silently re-centers on its middle copy. */
const SETTLE_DELAY = 140;
/** Cards past this many positions from center stop rotating further. */
const MAX_OFFSET = 3;

/**
 * The standard WL carousel: a row of cards that scrolls sideways, the centered card
 * in front and its neighbours turned slightly away and pushed back (a "coverflow").
 *
 * It works the same everywhere: swipe on a phone, drag with a mouse or scroll with a
 * trackpad on desktop, use the round arrow buttons (hidden on phones), or the
 * left/right arrow keys once it has focus. Clicking a card that isn't centered
 * brings it to the center instead of opening it. It loops by default.
 *
 * Every card gets the same rounded corners, shadow and width. A slide's content
 * should fill its card edge to edge: leave out outer padding and outer Cards.
 *
 * @param {React.ReactNode[]} items - the slides (or pass them as children)
 * @param {string} cardWidth - CSS width of each card. Default: 72vw on phones, clamp(240px, 30vw, 360px) above 576px
 * @param {string} cardAspect - CSS aspect-ratio to force on every card, e.g. "5 / 7" for playing-card shaped. Default: none (cards are as tall as the tallest slide)
 * @param {string} cardBackground - background behind each slide's content. Default: white
 * @param {boolean} loop - whether the ends wrap around. Default: true
 * @param {boolean} arrows - whether to show the round prev/next buttons (never shown on phones). Default: true
 * @param {string} arrowColor - color of the arrow icons. Default: white
 * @param {number} rotate - degrees each step away from center turns a card. Default: 15
 * @param {number} depth - pixels each step away from center pushes a card back. Default: 200
 * @param {string} ariaLabel - accessible name for the carousel. Default: "Carousel"
 * @example
 * <WLCardCarousel
 *   ariaLabel="Testimonials"
 *   items={testimonials.map((t, i) => <TestimonialCard testimonial={t} key={i} />)}
 * />
 */
export function WLCardCarousel({
  items,
  children,
  cardWidth,
  cardAspect,
  cardBackground,
  loop = true,
  arrows = true,
  arrowColor,
  rotate = 15,
  depth = 200,
  ariaLabel = "Carousel",
  className = "",
  style,
}) {
  const slides = useMemo(
    () => (items ?? React.Children.toArray(children)).filter(Boolean),
    [items, children]
  );
  const count = slides.length;
  const looping = loop && count > 1;
  // A looping carousel renders three copies and keeps the centered card in the middle copy.
  const copies = looping ? 3 : 1;
  const total = count * copies;
  const homeIndex = looping ? count : 0;

  const trackRef = useRef(null);
  const frameRef = useRef(0);
  const settleRef = useRef(0);
  const dragRef = useRef(null);
  const suppressClickRef = useRef(false);
  const activeRef = useRef(homeIndex);
  const [active, setActive] = useState(homeIndex);

  /** Index of the card nearest the track's center. */
  const nearestIndex = useCallback(() => {
    const track = trackRef.current;
    if (!track) { return 0; }
    const center = track.scrollLeft + track.clientWidth / 2;
    let best = 0;
    let bestDistance = Infinity;
    Array.from(track.children).forEach((slide, index) => {
      const distance = Math.abs(center - (slide.offsetLeft + slide.offsetWidth / 2));
      if (distance < bestDistance) {
        bestDistance = distance;
        best = index;
      }
    });
    return best;
  }, []);

  /** Turn and push back every card by its distance from center, and mark the centered one. */
  const layout = useCallback(() => {
    const track = trackRef.current;
    if (!track) { return; }
    const center = track.scrollLeft + track.clientWidth / 2;
    Array.from(track.children).forEach((slide) => {
      const size = slide.offsetWidth || 1;
      const offset = (center - (slide.offsetLeft + size / 2)) / size;
      const clamped = Math.max(-MAX_OFFSET, Math.min(MAX_OFFSET, offset));
      slide.style.transform = `perspective(1200px) translateZ(${-depth * Math.abs(clamped)}px) rotateY(${rotate * clamped}deg)`;
      slide.style.zIndex = String(MAX_OFFSET + 1 - Math.min(MAX_OFFSET, Math.round(Math.abs(offset))));
    });
    const best = nearestIndex();
    if (best !== activeRef.current) {
      activeRef.current = best;
      setActive(best);
    }
  }, [depth, rotate, nearestIndex]);

  /** Scroll so card `index` is centered. */
  const scrollToIndex = useCallback((index, smooth = true) => {
    const track = trackRef.current;
    const slide = track?.children[Math.max(0, Math.min(index, track.children.length - 1))];
    if (!slide) { return; }
    const left = slide.offsetLeft + slide.offsetWidth / 2 - track.clientWidth / 2;
    if (track.scrollTo) {
      track.scrollTo({ left, behavior: smooth ? "smooth" : "auto" });
    } else {
      track.scrollLeft = left;
    }
  }, []);

  /** When a looping carousel comes to rest outside its middle copy, jump to the same card in the middle copy. */
  const settle = useCallback(() => {
    const track = trackRef.current;
    if (!looping || !track || dragRef.current) { return; }
    const index = nearestIndex();
    if (index >= count && index < count * 2) { return; }
    const copyWidth = track.children[count].offsetLeft - track.children[0].offsetLeft;
    track.scrollLeft += index < count ? copyWidth : -copyWidth;
    layout();
  }, [looping, count, nearestIndex, layout]);

  const handleScroll = useCallback(() => {
    cancelAnimationFrame(frameRef.current);
    frameRef.current = requestAnimationFrame(layout);
    clearTimeout(settleRef.current);
    settleRef.current = setTimeout(settle, SETTLE_DELAY);
  }, [layout, settle]);

  // Start centered on the first card, and keep the centered card centered when the size changes.
  useLayoutEffect(() => {
    activeRef.current = homeIndex;
    setActive(homeIndex);
    scrollToIndex(homeIndex, false);
    layout();
  }, [count, homeIndex, scrollToIndex, layout]);

  useEffect(() => {
    const track = trackRef.current;
    if (!track || typeof ResizeObserver === "undefined") { return undefined; }
    const observer = new ResizeObserver(() => {
      scrollToIndex(activeRef.current, false);
      layout();
    });
    observer.observe(track);
    return () => observer.disconnect();
  }, [scrollToIndex, layout]);

  useEffect(() => () => {
    cancelAnimationFrame(frameRef.current);
    clearTimeout(settleRef.current);
  }, []);

  const step = (direction) => scrollToIndex(activeRef.current + direction);

  function handleKeyDown(e) {
    if (e.key === "ArrowLeft") { e.preventDefault(); step(-1); }
    if (e.key === "ArrowRight") { e.preventDefault(); step(1); }
  }

  // Mouse drag (touch and trackpads scroll natively).
  function handlePointerDown(e) {
    if (e.pointerType !== "mouse" || e.button !== 0) { return; }
    dragRef.current = { x: e.clientX, left: trackRef.current.scrollLeft, start: activeRef.current, moved: false };
  }

  function handlePointerMove(e) {
    const drag = dragRef.current;
    const track = trackRef.current;
    if (!drag) { return; }
    const dx = e.clientX - drag.x;
    if (!drag.moved) {
      if (Math.abs(dx) < DRAG_THRESHOLD) { return; }
      drag.moved = true;
      track.classList.add("is-dragging");
      track.setPointerCapture?.(e.pointerId);
    }
    track.scrollLeft = drag.left - dx;
  }

  function handlePointerUp(e) {
    const drag = dragRef.current;
    const track = trackRef.current;
    dragRef.current = null;
    if (!drag?.moved) { return; }
    track.classList.remove("is-dragging");
    track.releasePointerCapture?.(e.pointerId);
    // The click that follows this pointerup belongs to the drag, not to whatever is under the mouse.
    suppressClickRef.current = true;
    setTimeout(() => { suppressClickRef.current = false; }, 0);
    const dx = e.clientX - drag.x;
    let target = nearestIndex();
    if (target === drag.start && Math.abs(dx) > FLICK_DISTANCE) {
      target = drag.start + (dx < 0 ? 1 : -1);
    }
    scrollToIndex(target);
  }

  function handleClickCapture(e) {
    if (suppressClickRef.current) {
      e.preventDefault();
      e.stopPropagation();
    }
  }

  if (count === 0) { return null; }

  const cssVars = {
    ...(cardWidth ? { "--wl-card-width": cardWidth } : {}),
    ...(cardAspect ? { "--wl-card-aspect": cardAspect } : {}),
    ...(cardBackground ? { "--wl-card-bg": cardBackground } : {}),
    ...(arrowColor ? { "--wl-card-arrow-color": arrowColor } : {}),
    ...style,
  };

  return (
    <div
      className={`wl-card-carousel ${cardAspect ? "wl-card-carousel--aspect" : ""} ${className}`}
      style={cssVars}
      role="region"
      aria-roledescription="carousel"
      aria-label={ariaLabel}
      data-testid="wl-card-carousel"
    >
      <div
        className="wl-card-carousel__track"
        ref={trackRef}
        tabIndex={0}
        onScroll={handleScroll}
        onKeyDown={handleKeyDown}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerUp}
        onClickCapture={handleClickCapture}
        onDragStart={(e) => e.preventDefault()}
      >
        {Array.from({ length: total }, (_, index) => {
          const isClone = looping && (index < count || index >= count * 2);
          const isActive = index === active;
          return (
            <div
              key={index}
              className={`wl-card-carousel__slide ${isActive ? "is-active" : ""}`}
              aria-hidden={isClone || undefined}
              aria-roledescription="slide"
              aria-label={isClone ? undefined : `${(index % count) + 1} of ${count}`}
            >
              <div className="wl-card-carousel__card">
                {slides[index % count]}
              </div>
              {/* An off-center card only comes to the center when clicked: its own buttons and links wait. */}
              {!isActive && (
                <div
                  className="wl-card-carousel__shield"
                  data-testid="wl-card-carousel-shield"
                  onClick={() => scrollToIndex(index)}
                />
              )}
            </div>
          );
        })}
      </div>
      {arrows && count > 1 && (
        <>
          <button
            type="button"
            className="wl-card-carousel__arrow wl-card-carousel__arrow--prev"
            aria-label="Previous"
            disabled={!looping && active === 0}
            onClick={() => step(-1)}
          >
            <Chevron flip />
          </button>
          <button
            type="button"
            className="wl-card-carousel__arrow wl-card-carousel__arrow--next"
            aria-label="Next"
            disabled={!looping && active === total - 1}
            onClick={() => step(1)}
          >
            <Chevron />
          </button>
        </>
      )}
    </div>
  );
}

function Chevron({ flip }) {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" style={flip ? { transform: "scaleX(-1)" } : undefined}>
      <path d="M8.6 3.6 7.2 5l7 7-7 7 1.4 1.4 8.4-8.4z" fill="currentColor" />
    </svg>
  );
}
