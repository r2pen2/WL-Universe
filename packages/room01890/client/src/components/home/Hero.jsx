import { Link } from "react-router-dom";
import { Header, Text } from "../Wl.jsx";

/*
 * Home hero (WL-43 / WL-44): an isometric table whose top is a mahjong tile, with four chairs, on
 * an olive felt mat. Original artwork: every shape below is computed from a few world-space boxes
 * and projected isometrically, so there are no image assets.
 *
 * On load the legs, then the chairs, then the tile top drop in from above the hero (staggered, with
 * a small bounce), then the wordmark and the copy fade in. All of it is CSS keyframes in
 * room01890.css (`.r01-drop`, `.r01-hero__reveal`); prefers-reduced-motion shows the finished scene.
 * The SVG has a fixed viewBox, so its box is reserved before anything animates (no layout shift).
 */

/** World units → SVG units. */
const S = 60;
const COS30 = Math.cos(Math.PI / 6);

/** Isometric projection: +x runs right-down, +y left-down, +z up. Larger x + y is nearer the viewer. */
function iso(x, y, z) {
  return [(x - y) * COS30 * S, (x + y) * 0.5 * S - z * S];
}

function points(list) {
  return list
    .map(([x, y, z]) => iso(x, y, z).map((n) => n.toFixed(1)).join(","))
    .join(" ");
}

/**
 * A box from (x0,y0,z0) to (x1,y1,z1). Only the three faces that face the viewer are drawn:
 * top, the +x face (right, in shade) and the +y face (left, lit). `fill` = [top, right, left].
 */
function Box({ x0, x1, y0, y1, z0, z1, fill }) {
  return (
    <>
      <polygon points={points([[x1, y0, z0], [x1, y1, z0], [x1, y1, z1], [x1, y0, z1]])} style={{ fill: fill[1] }} />
      <polygon points={points([[x0, y1, z0], [x1, y1, z0], [x1, y1, z1], [x0, y1, z1]])} style={{ fill: fill[2] }} />
      <polygon points={points([[x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1]])} style={{ fill: fill[0] }} />
    </>
  );
}

/** A circle lying on a horizontal plane projects to an axis-aligned ellipse. */
function FlatCircle({ x = 0, y = 0, z, r, style }) {
  const [cx, cy] = iso(x, y, z);
  return <ellipse cx={cx} cy={cy} rx={r * Math.SQRT2 * COS30 * S} ry={r * Math.SQRT2 * 0.5 * S} style={style} />;
}

const WOOD = ["var(--r01-purple)", "var(--r01-purple-deep)", "var(--r01-purple-mid)"];
const SEAT = ["var(--r01-red)", "var(--r01-red-deep)", "var(--r01-red-mid)"];

/* Table: a 3 × 4 tile (ivory face over a purple back, like a real tile) on four legs. */
const TILE = { x: 1.5, y: 2 };
const LEG_Z = 2.4;
const BACK_Z = 2.7;
const TOP_Z = 3;
const LEGS = [
  [-1.2, -1.7],
  [1.2, -1.7],
  [-1.2, 1.7],
  [1.2, 1.7],
]; // back → front (painter's order)

function Leg({ x, y }) {
  const h = 0.13;
  return <Box x0={x - h} x1={x + h} y0={y - h} y1={y + h} z0={0} z1={LEG_Z} fill={WOOD} />;
}

/**
 * A chair pulled out from the table. `side` is where it sits relative to the table:
 * "-y" (back right), "-x" (back left), "+x" (front right), "+y" (front left).
 */
function Chair({ side }) {
  const axis = side[1];
  const sign = side[0] === "+" ? 1 : -1;
  const dist = axis === "x" ? 2.5 : 3;
  const cx = axis === "x" ? sign * dist : 0;
  const cy = axis === "y" ? sign * dist : 0;
  const h = 0.5;
  const seatZ0 = 1.2;
  const seatZ1 = 1.4;
  const legH = 0.07;
  const legs = [
    [cx - h + 0.1, cy - h + 0.1],
    [cx + h - 0.1, cy - h + 0.1],
    [cx - h + 0.1, cy + h - 0.1],
    [cx + h - 0.1, cy + h - 0.1],
  ].map(([x, y]) => (
    <Box key={`${x},${y}`} x0={x - legH} x1={x + legH} y0={y - legH} y1={y + legH} z0={0} z1={seatZ0} fill={WOOD} />
  ));
  const seat = <Box x0={cx - h} x1={cx + h} y0={cy - h} y1={cy + h} z0={seatZ0} z1={seatZ1} fill={SEAT} />;
  // The backrest is on the side away from the table.
  const t = 0.14;
  const outer = (axis === "x" ? cx : cy) + sign * h;
  const [a0, a1] = sign > 0 ? [outer - t, outer] : [outer, outer + t];
  const back =
    axis === "x" ? (
      <Box x0={a0} x1={a1} y0={cy - h} y1={cy + h} z0={seatZ1} z1={2.75} fill={SEAT} />
    ) : (
      <Box x0={cx - h} x1={cx + h} y0={a0} y1={a1} z0={seatZ1} z1={2.75} fill={SEAT} />
    );
  // Painter's order: a chair behind the table shows its backrest first; one in front, last.
  return sign < 0 ? (
    <>
      {back}
      {legs}
      {seat}
    </>
  ) : (
    <>
      {legs}
      {seat}
      {back}
    </>
  );
}

/** The table top: the tile's purple back, its ivory face, and an engraved ring motif. */
function TileTop() {
  const { x, y } = TILE;
  const inset = 0.28;
  return (
    <>
      <Box x0={-x} x1={x} y0={-y} y1={y} z0={LEG_Z} z1={BACK_Z} fill={WOOD} />
      <Box
        x0={-x}
        x1={x}
        y0={-y}
        y1={y}
        z0={BACK_Z}
        z1={TOP_Z}
        fill={["var(--r01-ivory)", "var(--r01-tile-shade)", "var(--r01-tile-side)"]}
      />
      <polygon
        points={points([
          [-x + inset, -y + inset, TOP_Z],
          [x - inset, -y + inset, TOP_Z],
          [x - inset, y - inset, TOP_Z],
          [-x + inset, y - inset, TOP_Z],
        ])}
        style={{ fill: "none", stroke: "var(--r01-olive)", strokeWidth: 3 }}
      />
      <FlatCircle z={TOP_Z} r={1.0} style={{ fill: "none", stroke: "var(--r01-red)", strokeWidth: 7 }} />
      <FlatCircle z={TOP_Z} r={0.74} style={{ fill: "var(--r01-purple)" }} />
      <FlatCircle z={TOP_Z} r={0.5} style={{ fill: "var(--r01-ivory)" }} />
      <FlatCircle z={TOP_Z} r={0.3} style={{ fill: "var(--r01-red)" }} />
    </>
  );
}

/** Wraps one piece of the scene in a group that drops in after `delayMs`. */
function Drop({ delayMs, children }) {
  return (
    <g className="r01-drop" style={{ animationDelay: `${delayMs}ms` }}>
      {children}
    </g>
  );
}

function TableScene() {
  const mat = 3.6;
  const edge = 0.06;
  const flat = (inset, z, dx = 0) => [
    [-inset[0] + dx, -inset[1] + dx, z],
    [inset[0] + dx, -inset[1] + dx, z],
    [inset[0] + dx, inset[1] + dx, z],
    [-inset[0] + dx, inset[1] + dx, z],
  ];
  return (
    <svg
      className="r01-scene"
      viewBox="-390 -300 780 540"
      role="img"
      aria-label="Illustration: a table shaped like a mahjong tile, with four red chairs around it"
    >
      <g className="r01-scene__floor">
        <Box
          x0={-mat}
          x1={mat}
          y0={-mat}
          y1={mat}
          z0={0}
          z1={edge}
          fill={["var(--r01-olive)", "var(--r01-olive-deep)", "var(--r01-olive-mid)"]}
        />
        <polygon
          points={points(flat([mat - 0.3, mat - 0.3], edge))}
          style={{ fill: "none", stroke: "var(--r01-cream)", strokeWidth: 2, strokeDasharray: "10 8" }}
        />
        {/* The table top's shadow on the mat, offset away from the light. */}
        <polygon className="r01-scene__shadow" points={points(flat([TILE.x, TILE.y], edge, 0.4))} />
      </g>
      {/* Painter's order, back to front: back chairs, legs, the top, front chairs. */}
      <Drop delayMs={260}>
        <Chair side="-y" />
      </Drop>
      <Drop delayMs={320}>
        <Chair side="-x" />
      </Drop>
      {LEGS.map(([x, y], i) => (
        <Drop key={`${x},${y}`} delayMs={i * 60}>
          <Leg x={x} y={y} />
        </Drop>
      ))}
      <Drop delayMs={520}>
        <TileTop />
      </Drop>
      <Drop delayMs={380}>
        <Chair side="+x" />
      </Drop>
      <Drop delayMs={440}>
        <Chair side="+y" />
      </Drop>
    </svg>
  );
}

/** Hero: the table scene on the left third line, the wordmark and "Book the room" on the right one. */
export function Hero() {
  return (
    <section id="home" className="r01-hero">
      <div className="r01-hero__inner">
        <div className="r01-hero__scene">
          <TableScene />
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
