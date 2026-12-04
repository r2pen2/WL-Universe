import { Link, useSearchParams } from "react-router-dom";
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

const WOOD = ["var(--r01-purple)", "var(--r01-purple-deep)", "var(--r01-purple-mid)"];
const SEAT = ["var(--r01-red)", "var(--r01-red-deep)", "var(--r01-red-mid)"];

/*
 * Table: a 4 × 3 tile (ivory face over a purple back, like a real tile) on four legs. Its long axis
 * runs along x, so the face's "up" points back-left and its lines of text rise to the right.
 */
const TILE = { x: 2, y: 1.5 };
const LEG_Z = 2.4;
const BACK_Z = 2.7;
const TOP_Z = 3;
const LEGS = [
  [-1.7, -1.2],
  [1.7, -1.2],
  [-1.7, 1.2],
  [1.7, 1.2],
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
  const dist = axis === "x" ? 3 : 2.5;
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

/*
 * Tile faces. Each is drawn flat in face units (300 wide × 400 tall, origin top-left) and mapped
 * onto the isometric top by one matrix: face-right runs along -y, face-down along +x, so the artwork reads like
 * paint on the tile. `?tile=` picks the face: 01890 (default), dragon, dot, winchester.
 */
const TILE_FACES = ["01890", "dragon", "dot", "winchester"];

const FACE_UNIT = 0.01; // world units per face unit (300 × 400 → 3 × 4)
const FACE_MATRIX = (() => {
  const [e, f] = iso(-TILE.x, TILE.y, TOP_Z);
  const k = FACE_UNIT * S;
  return `matrix(${COS30 * k} ${-0.5 * k} ${COS30 * k} ${0.5 * k} ${e.toFixed(2)} ${f.toFixed(2)})`;
})();

const TEXT_STYLE = { fontFamily: "var(--r01-display)", fontWeight: 600 };

/** The small Western-set index in the tile's top-left corner. */
function CornerIndex() {
  return (
    <text x="20" y="40" style={{ ...TEXT_STYLE, fontSize: 26, fill: "var(--r01-purple)" }}>
      01890
    </text>
  );
}

/** "room" over "01890", like a character tile's numeral over its red character. */
function Face01890() {
  return (
    <>
      <rect x="22" y="22" width="256" height="356" rx="18" style={{ fill: "none", stroke: "var(--r01-olive)", strokeWidth: 4 }} />
      <text x="150" y="150" textAnchor="middle" style={{ ...TEXT_STYLE, fontSize: 46, letterSpacing: "0.12em", fill: "var(--r01-purple)" }}>
        room
      </text>
      <text x="150" y="250" textAnchor="middle" style={{ ...TEXT_STYLE, fontSize: 80, letterSpacing: "-0.02em", fill: "var(--r01-red)" }}>
        01890
      </text>
      <path d="M80 292 H130 M170 292 H220" style={{ stroke: "var(--r01-olive)", strokeWidth: 5, strokeLinecap: "round" }} />
      <path d="M150 280 L162 292 L150 304 L138 292 Z" style={{ fill: "var(--r01-olive)" }} />
    </>
  );
}

/** Red Dragon: 中 drawn as brush strokes (box + long vertical), in red. */
function FaceDragon() {
  return (
    <>
      <CornerIndex />
      <g style={{ fill: "var(--r01-red)" }}>
        {/* 口: left, top, right and bottom strokes; the left stroke runs a little long, brush-style. */}
        <rect x="62" y="148" width="26" height="128" rx="8" />
        <rect x="62" y="148" width="176" height="24" rx="8" />
        <rect x="212" y="148" width="26" height="118" rx="8" />
        <rect x="70" y="244" width="168" height="24" rx="8" />
        {/* 丨 through the middle, tapering at the foot. */}
        <path d="M137 84 Q150 76 163 84 L163 330 Q150 372 137 330 Z" />
      </g>
    </>
  );
}

/** 1 of Dots: one large ornate circle. */
function FaceDot() {
  const petals = Array.from({ length: 16 }, (_, i) => i * 22.5);
  const studs = Array.from({ length: 8 }, (_, i) => (i * Math.PI) / 4);
  return (
    <>
      <CornerIndex />
      <g transform="translate(150 212)">
        <circle r="112" style={{ fill: "none", stroke: "var(--r01-olive)", strokeWidth: 8 }} />
        {petals.map((a) => (
          <ellipse key={a} cx="0" cy="-94" rx="9" ry="14" transform={`rotate(${a})`} style={{ fill: "var(--r01-red)" }} />
        ))}
        <circle r="76" style={{ fill: "var(--r01-purple)" }} />
        <circle r="60" style={{ fill: "var(--r01-ivory)" }} />
        <circle r="46" style={{ fill: "var(--r01-red)" }} />
        {studs.map((a) => (
          <circle key={a} cx={30 * Math.cos(a)} cy={30 * Math.sin(a)} r="5" style={{ fill: "var(--r01-ivory)" }} />
        ))}
        <circle r="12" style={{ fill: "var(--r01-olive)" }} />
      </g>
    </>
  );
}

/** Winchester, MA: a generic town-hall clock tower above the Mystic Lakes as waves. Not the seal. */
function FaceWinchester() {
  const wave = (y) => `M45 ${y} q17.5 -12 35 0 t35 0 t35 0 t35 0 t35 0 t35 0`;
  return (
    <>
      <CornerIndex />
      {/* Wings and gables */}
      <rect x="78" y="236" width="52" height="64" style={{ fill: "var(--r01-olive)" }} />
      <rect x="170" y="236" width="52" height="64" style={{ fill: "var(--r01-olive)" }} />
      <path d="M72 238 L104 212 L136 238 Z M164 238 L196 212 L228 238 Z" style={{ fill: "var(--r01-olive-deep)" }} />
      {/* Tower, belfry, spire */}
      <rect x="124" y="170" width="52" height="130" style={{ fill: "var(--r01-red)" }} />
      <rect x="130" y="128" width="40" height="44" style={{ fill: "var(--r01-red)" }} />
      <path d="M140 168 v-18 a10 10 0 0 1 20 0 v18 Z" style={{ fill: "var(--r01-ivory)" }} />
      <path d="M124 130 L150 52 L176 130 Z" style={{ fill: "var(--r01-purple)" }} />
      <path d="M150 52 V36" style={{ stroke: "var(--r01-purple)", strokeWidth: 4, strokeLinecap: "round" }} />
      <circle cx="150" cy="208" r="17" style={{ fill: "var(--r01-ivory)" }} />
      <path d="M150 208 V196 M150 208 H159" style={{ stroke: "var(--r01-purple)", strokeWidth: 3, strokeLinecap: "round" }} />
      <rect x="142" y="262" width="16" height="38" rx="8" style={{ fill: "var(--r01-red-deep)" }} />
      {/* Mystic Lakes */}
      <path d={wave(318)} style={{ fill: "none", stroke: "var(--r01-purple)", strokeWidth: 7, strokeLinecap: "round" }} />
      <path d={wave(342)} style={{ fill: "none", stroke: "var(--r01-olive)", strokeWidth: 7, strokeLinecap: "round" }} />
      <path d={wave(366)} style={{ fill: "none", stroke: "var(--r01-purple)", strokeWidth: 7, strokeLinecap: "round" }} />
    </>
  );
}

const FACES = { "01890": Face01890, dragon: FaceDragon, dot: FaceDot, winchester: FaceWinchester };

/** The table top: the tile's purple back, its ivory face, and the chosen face artwork. */
function TileTop({ face }) {
  const { x, y } = TILE;
  const Face = FACES[face] || Face01890;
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
      {/* Engraved: a dark lip on the far edge of each stroke, a light one on the near edge. */}
      <g transform={FACE_MATRIX} filter="url(#r01-engrave)">
        <Face />
      </g>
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

function TableScene({ face }) {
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
      aria-label="Illustration: a table whose top is a mahjong tile, with four red chairs around it"
    >
      <defs>
        <filter id="r01-engrave" x="-5%" y="-5%" width="110%" height="110%" colorInterpolationFilters="sRGB">
          <feDropShadow dx="-1.6" dy="-1.6" stdDeviation="0.4" floodColor="#2e1a45" floodOpacity="0.55" result="lip" />
          <feDropShadow in="lip" dx="1.6" dy="1.6" stdDeviation="0.3" floodColor="#ffffff" floodOpacity="0.9" />
        </filter>
      </defs>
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
        <TileTop face={face} />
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
  const [params] = useSearchParams();
  const tile = params.get("tile");
  const face = TILE_FACES.includes(tile) ? tile : "01890";
  return (
    <section id="home" className="r01-hero">
      <div className="r01-hero__inner">
        <div className="r01-hero__scene">
          <TableScene face={face} />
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
