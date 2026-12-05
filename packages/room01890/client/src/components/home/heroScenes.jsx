import { useEffect, useRef, useState } from "react";
import logoIcon from "../../assets/images/logo-icon.svg";

/*
 * Hero scenes (WL-43 / WL-45): isometric SVG, all of it constant data drawn by one renderer
 * (<HeroScene>). Original artwork; the only image is Heidi's logo icon on the logo table's top. All
 * the motion is CSS keyframes in room01890.css.
 *
 * - A scene is a table and its surroundings: { id, label, floor, pieces }. `floor` parts fade in
 *   (`.r01-scene__floor`); `pieces` = { delay, parts, fade?, top? } in painter's order (back to
 *   front), each dropping in after `delay` ms (`.r01-drop`) or fading in (`fade`). The piece marked
 *   `top` is the table top: the play mat and the table's contents are drawn right after it.
 * - Contents (a game, the coffee cups) = { id, label, pieces }, dropped onto the table top.
 *   GAMES go on the logo table (on a play mat), COFFEE_TABLE_CONTENTS on the coffee table.
 * - TIMELINE strings them together; Hero.jsx steps through it.
 * Parts are plain objects (see <Part>): box, poly, disc, cyl, handle, steam, and art (2D artwork
 * mapped onto a plane).
 */

/** World units → SVG units. */
const S = 60;
const COS30 = Math.cos(Math.PI / 6);
/** A circle of radius 1 lying flat projects to an ellipse with these semi-axes. */
const RX = Math.SQRT2 * COS30 * S;
const RY = Math.SQRT2 * 0.5 * S;

/** Isometric projection: +x runs right-down, +y left-down, +z up. Larger x + y is nearer the viewer. */
function iso(x, y, z) {
  return [(x - y) * COS30 * S, (x + y) * 0.5 * S - z * S];
}

function points(list) {
  return list
    .map(([x, y, z]) => iso(x, y, z).map((n) => n.toFixed(1)).join(","))
    .join(" ");
}

/* ---------- Part constructors (used to build the scene constants) ---------- */

/** A box; only the faces toward the viewer are drawn. `fill` = [top, +x face (right), +y face (left)]. */
const box = (x0, x1, y0, y1, z0, z1, fill) => ({ t: "box", b: [x0, x1, y0, y1, z0, z1], fill });
/** A flat rectangle on the plane z, centred at (dx, dx) with half-sizes hx, hy. */
const flatRect = (hx, hy, z, style, dx = 0) => ({
  t: "poly",
  p: [
    [-hx + dx, -hy + dx, z],
    [hx + dx, -hy + dx, z],
    [hx + dx, hy + dx, z],
    [-hx + dx, hy + dx, z],
  ],
  style,
});
const SHADOW = { fill: "rgba(0, 0, 0, 0.16)" };

const BLACK = ["var(--r01-black)", "var(--r01-black-deep)", "var(--r01-black-mid)"];
const RED = ["var(--r01-red)", "var(--r01-red-deep)", "var(--r01-red-mid)"];
const GREY = ["var(--r01-grey-200)", "var(--r01-grey-300)", "var(--r01-grey-100)"];
const DEEP = ["var(--r01-black-deep)", "var(--r01-black-deep)", "var(--r01-black-deep)"];

/**
 * A chair at (cx, cy) with its backrest on side `back` ("+x", "-x", "+y", "-y"), i.e. facing the
 * other way. `h` is half the seat width. Returns parts in painter's order.
 */
function chair({ at: [cx, cy], back, h = 0.5, seat = [1.2, 1.4], top = 2.75, seatFill = RED, legFill = BLACK }) {
  const leg = 0.07;
  const legs = [
    [cx - h + 0.1, cy - h + 0.1],
    [cx + h - 0.1, cy - h + 0.1],
    [cx - h + 0.1, cy + h - 0.1],
    [cx + h - 0.1, cy + h - 0.1],
  ].map(([x, y]) => box(x - leg, x + leg, y - leg, y + leg, 0, seat[0], legFill));
  const seatBox = box(cx - h, cx + h, cy - h, cy + h, seat[0], seat[1], seatFill);
  const axis = back[1];
  const sign = back[0] === "+" ? 1 : -1;
  const t = 0.28 * h;
  const outer = (axis === "x" ? cx : cy) + sign * h;
  const [a0, a1] = sign > 0 ? [outer - t, outer] : [outer, outer + t];
  const backBox =
    axis === "x"
      ? box(a0, a1, cy - h, cy + h, seat[1], top, seatFill)
      : box(cx - h, cx + h, a0, a1, seat[1], top, seatFill);
  // Behind the table the backrest is drawn first; in front of it, last.
  return sign < 0 ? [backBox, ...legs, seatBox] : [...legs, seatBox, backBox];
}

/** A square mat with a dashed border, plus the table top's shadow. */
function mat(fill, stroke, shadow = [2, 1.5]) {
  const m = 3.6;
  const edge = 0.06;
  return [
    box(-m, m, -m, m, 0, edge, fill),
    flatRect(m - 0.3, m - 0.3, edge, { fill: "none", stroke, strokeWidth: 2, strokeDasharray: "10 8" }),
    ...(shadow ? [flatRect(shadow[0], shadow[1], edge, SHADOW, 0.4)] : []),
  ];
}

/* ---------- The logo table (games are played on it) ---------- */

const TABLE = { x: 2, y: 1.5, legZ: 2.4, backZ: 2.7, topZ: 3 };
const TABLE_LEGS = [
  [-1.7, -1.2],
  [1.7, -1.2],
  [-1.7, 1.2],
  [1.7, 1.2],
]; // back → front
const tableLeg = ([x, y], fill) => [box(x - 0.13, x + 0.13, y - 0.13, y + 0.13, 0, TABLE.legZ, fill)];
/** The table's top-face artwork: 300 face units wide (along -y) × 400 tall (along +x). */
const tableArt = (art, filter) => ({ t: "art", plane: "top", origin: [-TABLE.x, TABLE.y, TABLE.topZ], art, filter });

/* ---------- The logo table: Heidi's logo icon on the table top ---------- */

const TEXT_STYLE = { fontFamily: "var(--r01-display)", fontWeight: 600 };

/**
 * Heidi's logo icon (chair, desk, diamond, 百 tile, person; assets/images/logo-icon.svg, 460 × 234),
 * centred on the 300 × 400 table top and 260 face units wide.
 */
function LogoFace() {
  const w = 260;
  const h = (w * 234) / 460;
  return <image href={logoIcon} x={(300 - w) / 2} y={(400 - h) / 2} width={w} height={h} />;
}

const TABLE_SCENE = {
  id: "table",
  label: "A table with the room01890 logo on its top, and four red chairs around it",
  floor: mat(GREY, "var(--r01-white)"),
  pieces: [
    { delay: 260, inward: [0, 1], parts: chair({ at: [0, -2.5], back: "-y" }) },
    { delay: 320, inward: [1, 0], parts: chair({ at: [-3, 0], back: "-x" }) },
    ...TABLE_LEGS.map((p, i) => ({ delay: i * 60, parts: tableLeg(p, BLACK) })),
    {
      delay: 520,
      top: true, // the play mat and the game are drawn right after this piece
      parts: [
        box(-TABLE.x, TABLE.x, -TABLE.y, TABLE.y, TABLE.legZ, TABLE.backZ, BLACK),
        box(-TABLE.x, TABLE.x, -TABLE.y, TABLE.y, TABLE.backZ, TABLE.topZ, [
          "var(--r01-white)",
          "var(--r01-grey-300)",
          "var(--r01-grey-100)",
        ]),
        tableArt(LogoFace),
      ],
    },
    { delay: 380, inward: [-1, 0], parts: chair({ at: [3, 0], back: "+x" }) },
    { delay: 440, inward: [0, -1], parts: chair({ at: [0, 2.5], back: "+y" }) },
  ],
};

/* ---------- Meeting: red carpet, rows of chairs facing a projector screen ---------- */

/** What's on the screen: 320 face units wide (along -y) × 180 tall (down). Heidi's logo icon, centred. */
function ScreenSlide() {
  const w = 260;
  const h = (w * 234) / 460;
  return <image href={logoIcon} x={(320 - w) / 2} y={(180 - h) / 2} width={w} height={h} />;
}

const SCREEN = { x: -2.4, y: 1.6, z0: 0.95, z1: 2.75 };
const LENS = [2.8, 0, 1.15];

/* ---------- The room: one red carpet whose contents change (meeting, then a circle) ---------- */

/**
 * A chair at c = [x, y] turned by `a` (radians): `a` points from the seat to its backrest, so the
 * chair faces the other way. Built from rotated boxes ("rbox"). Returns parts in painter's order.
 */
function rotChair(c, a, { h = 0.36, seat = [0.9, 1.04], top = 1.95, seatFill = GREY, legFill = BLACK } = {}) {
  const u = [Math.cos(a), Math.sin(a)]; // toward the backrest
  const v = [-u[1], u[0]];
  const at = (du, dv) => [c[0] + du * u[0] + dv * v[0], c[1] + du * u[1] + dv * v[1]];
  const rbox = (centre, hu, hv, z, fill) => ({ t: "rbox", c: centre, h: [hu, hv], a, z, fill });
  const legs = [
    [-1, -1],
    [-1, 1],
    [1, -1],
    [1, 1],
  ]
    .map(([su, sv]) => at(su * (h - 0.08), sv * (h - 0.08)))
    .sort((p, q) => p[0] + p[1] - (q[0] + q[1]))
    .map((p) => rbox(p, 0.05, 0.05, [0, seat[0]], legFill));
  const t = 0.1;
  const seatBox = rbox(c, h, h, seat, seatFill);
  const backBox = rbox(at(h - t / 2, 0), t / 2, h, [seat[1], top], seatFill);
  // A backrest nearer the viewer than the seat (it points toward +x+y) is drawn last.
  return u[0] + u[1] > 0 ? [...legs, seatBox, backBox] : [backBox, ...legs, seatBox];
}
const ROOM_CHAIR = { legFill: ["var(--r01-grey-600)", "var(--r01-black-mid)", "var(--r01-grey-600)"] };

/*
 * The same nine chairs in both arrangements, index-matched: rows of three facing the screen
 * (backrests toward +x), then a circle of nine facing in. Both lists are ordered by angle around
 * the room's centre, and each chair's circle seat is three places (~120°) further round, so the
 * chairs spiral the same way into the circle (see GlideChair).
 */
const byAngle = (p, q) => Math.atan2(p.c[1], p.c[0]) - Math.atan2(q.c[1], q.c[0]);
const ROW_SEATS = [-0.9, 0.5, 1.9].flatMap((x) => [-1.3, 0, 1.3].map((y) => ({ c: [x, y], a: 0 }))).sort(byAngle);
const RING = Array.from({ length: 9 }, (_, i) => {
  const a = -Math.PI + (i * 2 * Math.PI) / 9 + 0.2;
  return { c: [2.1 * Math.cos(a), 2.1 * Math.sin(a)], a };
}).sort(byAngle);
const CIRCLE_SEATS = [...RING.slice(3), ...RING.slice(0, 3)];

const ROOM = {
  id: "room",
  label: "Illustration: a room with a red carpet",
  floor: mat(RED, "var(--r01-white)", null),
  // Contents' pieces go in three layers: "back" (behind the chairs), "mid" (sorted in among the
  // chairs at depth `midDepth`) and "front". The chairs come from the contents' `chairs`.
  pieces: [{ contents: "back" }, { chairs: true }, { contents: "front" }],
};

const MEETING_SET = {
  id: "meeting",
  label: "Illustration: rows of chairs on a red carpet, facing a projector screen showing the room01890 logo",
  chairs: ROW_SEATS,
  pieces: [
    {
      layer: "back",
      delay: 0,
      parts: [
        box(-2.5, -2.42, -1.54, -1.46, 0, SCREEN.z0, DEEP),
        box(-2.5, -2.42, 1.46, 1.54, 0, SCREEN.z0, DEEP),
        box(-2.5, SCREEN.x, -SCREEN.y, SCREEN.y, SCREEN.z0, SCREEN.z1, [
          "var(--r01-black-deep)",
          "var(--r01-white)",
          "var(--r01-black-deep)",
        ]),
        { t: "art", plane: "x", origin: [SCREEN.x, SCREEN.y, SCREEN.z1], art: ScreenSlide },
        box(-2.55, -2.35, -1.7, 1.7, SCREEN.z1, 2.85, BLACK),
      ],
    },
    { delay: 560, parts: [box(2.75, 3.25, -0.25, 0.25, 0, 1.0, DEEP)] },
    {
      delay: 640,
      parts: [box(2.8, 3.2, -0.22, 0.22, 1.0, 1.28, ["var(--r01-white)", "var(--r01-grey-300)", "var(--r01-grey-100)"])],
    },
    {
      delay: 1000,
      fade: true,
      parts: [
        {
          t: "poly",
          p: [LENS, [SCREEN.x, -SCREEN.y, SCREEN.z1], [SCREEN.x, SCREEN.y, SCREEN.z1], [SCREEN.x, SCREEN.y, SCREEN.z0]],
          style: { fill: "rgba(255, 255, 255, 0.35)" },
        },
      ],
    },
  ],
};

/* ---------- Games played on the logo table ---------- */

/** How far (world units) the chairs slide in toward the table while a game is on. */
const CHAIRS_IN = 0.3;

/** The play mat that drops onto the table top (covering the logo face) before the first game. */
const MAT = { x: 1.85, y: 1.35, z0: TABLE.topZ, z1: TABLE.topZ + 0.06 };
const MZ = MAT.z1;
const PLAY_MAT = {
  delay: 0,
  parts: [
    box(-MAT.x, MAT.x, -MAT.y, MAT.y, MAT.z0, MAT.z1, RED),
    flatRect(MAT.x - 0.12, MAT.y - 0.12, MZ, { fill: "none", stroke: "var(--r01-white)", strokeWidth: 1.5, strokeDasharray: "6 5" }),
  ],
};
/** Flat artwork on the mat: 270 face units wide (along -y) × 370 tall (along +x). */
const matArt = (art) => ({ t: "art", plane: "top", origin: [-MAT.x, MAT.y, MZ], art });

/* Mahjong, mid-game: four walls (two tiles high, some drawn), four hands, a few discards. */
/* Tiles are solid ivory blocks: ivory faces and sides, a darker cream on the top of each tile
   lying face-down (no separate back layer). Suit marks are purple, black, red and olive. */
const MJ = { face: "#f6f0e1", side: "#ece2cb", shade: "#d9c7a0", top: "#d9c7a0" };
const TILE_FACE = [MJ.side, MJ.shade, MJ.face];
const TILE_DOWN = [MJ.top, MJ.shade, MJ.side];
const MARKS = ["#5b2a86", "#1a1a1a", "#c62828", "#5e6b2e"];
const STEP = 0.22;
const along = (n) => Array.from({ length: n }, (_, k) => (k - (n - 1) / 2) * STEP);

/** A wall of face-down tiles along x (at y) or along y (at x); `missing` lists [index, layer]. */
function wall(axis, at, n, missing = []) {
  const parts = [];
  along(n).forEach((c, k) => {
    [0, 1].forEach((layer) => {
      if (missing.some(([i, l]) => i === k && l === layer)) return;
      const z0 = MZ + layer * 0.1;
      parts.push(
        axis === "x"
          ? box(c - 0.1, c + 0.1, at - 0.15, at + 0.15, z0, z0 + 0.094, TILE_DOWN)
          : box(at - 0.15, at + 0.15, c - 0.1, c + 0.1, z0, z0 + 0.094, TILE_DOWN),
      );
    });
  });
  return parts;
}

/** A hand of standing tiles; `facing` is the side the faces point to (we see "+x"/"+y" faces). */
function hand(axis, at, n, facing) {
  const parts = [];
  along(n).forEach((c, k) => {
    const shown = facing[0] === "+";
    const fill = shown ? TILE_FACE : [MJ.top, MJ.shade, MJ.side];
    const z1 = MZ + 0.28;
    if (axis === "x") {
      parts.push(box(c - 0.1, c + 0.1, at - 0.05, at + 0.05, MZ, z1, shown ? fill : [fill[0], fill[1], fill[2]]));
      if (shown) {
        const y = at + 0.051;
        parts.push({ t: "poly", p: [[c - 0.05, y, MZ + 0.08], [c + 0.05, y, MZ + 0.08], [c + 0.05, y, MZ + 0.2], [c - 0.05, y, MZ + 0.2]], style: { fill: MARKS[k % MARKS.length] } });
      }
    } else {
      parts.push(box(at - 0.05, at + 0.05, c - 0.1, c + 0.1, MZ, z1, shown ? [fill[0], fill[2], fill[1]] : [fill[0], fill[2], fill[1]]));
      if (shown) {
        const x = at + 0.051;
        parts.push({ t: "poly", p: [[x, c - 0.05, MZ + 0.08], [x, c + 0.05, MZ + 0.08], [x, c + 0.05, MZ + 0.2], [x, c - 0.05, MZ + 0.2]], style: { fill: MARKS[(k + 1) % MARKS.length] } });
      }
    }
  });
  return parts;
}

const DISCARDS = [
  [-0.45, -0.3],
  [-0.23, -0.3],
  [-0.01, -0.3],
  [-0.45, 0.02],
  [-0.23, 0.02],
  [0.32, -0.12],
];

const MAHJONG_GAME = {
  id: "mahjong",
  chairsIn: CHAIRS_IN, // chairs scoot in to play
  label: "Illustration: a mahjong game in progress on a mat on the room01890 table",
  pieces: [
    { delay: 0, parts: hand("x", -1.15, 7, "-y") },
    { delay: 60, parts: hand("y", -1.6, 6, "-x") },
    { delay: 140, parts: wall("x", -0.78, 9, [[7, 1], [8, 1], [8, 0]]) },
    { delay: 200, parts: wall("y", -1.3, 5, [[0, 1]]) },
    {
      delay: 300,
      parts: DISCARDS.flatMap(([x, y], k) => [
        box(x - 0.1, x + 0.1, y - 0.14, y + 0.14, MZ, MZ + 0.08, TILE_FACE.map((c, i) => (i === 0 ? MJ.face : c))),
        { t: "disc", c: [x, y, MZ + 0.08], r: 0.055, style: { fill: MARKS[k % MARKS.length] } },
      ]),
    },
    { delay: 260, parts: wall("y", 1.3, 5, [[4, 1], [3, 1]]) },
    { delay: 340, parts: wall("x", 0.78, 9, [[0, 1]]) },
    { delay: 420, parts: hand("y", 1.6, 6, "+x") },
    { delay: 480, parts: hand("x", 1.15, 7, "+y") },
  ],
};

/* Cards: red, white and black. Three hands face-down, one face-up, a trick in the middle. */
const INK = "var(--r01-black)";
const SUITS = {
  heart: "M0 7 C-11 -1 -8 -11 -2 -9 Q0 -8 0 -5 Q0 -8 2 -9 C8 -11 11 -1 0 7 Z",
  diamond: "M0 -10 L7 0 L0 10 L-7 0 Z",
  spade: "M0 -9 C11 0 8 9 2 6 Q1 5 0.8 4 L3 10 H-3 L-0.8 4 Q-1 5 -2 6 C-8 9 -11 0 0 -9 Z",
  club: "M0 -9 a4.6 4.6 0 1 1 0.1 0 Z M-5 -1 a4.6 4.6 0 1 1 0.1 0 Z M5 -1 a4.6 4.6 0 1 1 0.1 0 Z M-0.9 2 L-3 10 H3 L0.9 2 Z",
};
const isRed = (suit) => suit === "heart" || suit === "diamond";

/** One card, centred on (0, 0), 40 × 56 face units. `card` = [rank, suit] or null for its back. */
function Card({ card, transform }) {
  if (!card) {
    return (
      <g transform={transform}>
        <rect x="-20" y="-28" width="40" height="56" rx="4" style={{ fill: INK, stroke: "#ffffff", strokeWidth: 2 }} />
        <rect x="-14" y="-22" width="28" height="44" rx="2" style={{ fill: "none", stroke: "var(--r01-red)", strokeWidth: 2 }} />
      </g>
    );
  }
  const [rank, suit] = card;
  const color = isRed(suit) ? "var(--r01-red)" : INK;
  return (
    <g transform={transform}>
      <rect x="-20" y="-28" width="40" height="56" rx="4" style={{ fill: "#ffffff", stroke: INK, strokeWidth: 1.5 }} />
      <text x="-16" y="-13" style={{ ...TEXT_STYLE, fontSize: 12, fill: color }}>
        {rank}
      </text>
      <path d={SUITS[suit]} transform="translate(0 4) scale(1.1)" style={{ fill: color }} />
    </g>
  );
}

/** A fanned hand at (x, y), rotated `rot` degrees (0 = the player sits below it). */
const fan = (x, y, rot, cards) =>
  function Fan() {
    const spread = 14;
    return (
      <g transform={`translate(${x} ${y}) rotate(${rot})`}>
        {cards.map((card, i) => (
          <Card key={i} card={card} transform={`rotate(${(i - (cards.length - 1) / 2) * spread} 0 60)`} />
        ))}
      </g>
    );
  };
const BACKS = [null, null, null, null, null];

/*
 * The deck sits in the back-left corner and the trick is kept tight around the centre (135, 185),
 * so neither touches a hand; the hands sit right at the mat's edges (each fan reaches ~35 units in
 * from its edge and ~61 to each side).
 */
function Trick() {
  return (
    <>
      {[0, 1, 2].map((i) => (
        <Card key={i} card={null} transform={`translate(${34 - i * 1.5} ${44 - i * 1.5})`} />
      ))}
      <Card card={["7", "heart"]} transform="translate(124 172) rotate(-12)" />
      <Card card={["9", "spade"]} transform="translate(147 188) rotate(8)" />
      <Card card={["Q", "heart"]} transform="translate(130 202) rotate(20)" />
    </>
  );
}

const CARD_GAME = {
  id: "cards",
  chairsIn: CHAIRS_IN, // chairs scoot in to play
  label: "Illustration: a card game in progress on the room01890 table",
  pieces: [
    { delay: 0, parts: [matArt(fan(135, 52, 180, BACKS))] },
    { delay: 90, parts: [matArt(fan(239, 185, -90, BACKS))] },
    { delay: 180, parts: [matArt(fan(31, 185, 90, BACKS))] },
    {
      delay: 270,
      parts: [
        matArt(
          fan(135, 320, 0, [
            ["A", "spade"],
            ["K", "heart"],
            ["10", "club"],
            ["J", "diamond"],
            ["5", "heart"],
          ]),
        ),
      ],
    },
    { delay: 400, parts: [matArt(Trick)] },
  ],
};

/*
 * Boards (checkers on the logo table, chess on the coffee table): 8 × 8 squares centred on
 * (cx, cy), half-size h, lying on the surface at z. `cell(i, j)` = centre of row i (along x),
 * column j (along y).
 */
function makeBoard({ cx = 0, cy = 0, h, z }) {
  const sq = (2 * h) / 8;
  const z1 = z + 0.08;
  return {
    sq,
    z1,
    cell: (i, j) => [cx - h + sq * (i + 0.5), cy - h + sq * (j + 0.5)],
    piece: (light, dark, edge) => ({
      delay: 0,
      parts: [
        box(cx - h, cx + h, cy - h, cy + h, z, z1, edge),
        {
          t: "art",
          plane: "top",
          origin: [cx - h, cy + h, z1],
          scale: (2 * h) / 2.4, // the artwork is 240 face units square
          art: function Squares() {
            return (
              <>
                <rect width="240" height="240" style={{ fill: light }} />
                {Array.from({ length: 64 }, (_, n) => [n % 8, Math.floor(n / 8)])
                  .filter(([c, r]) => (c + r) % 2 === 1)
                  .map(([c, r]) => (
                    <rect key={`${c}-${r}`} x={c * 30} y={r * 30} width="30" height="30" style={{ fill: dark }} />
                  ))}
              </>
            );
          },
        },
      ],
    }),
  };
}

/** Sorts placed pieces back to front and staggers their drops after the board. */
const placePieces = (list, build, start = 200, gap = 35) =>
  [...list]
    .map((spec) => ({ spec, at: build.at(spec) }))
    .sort((a, b) => a.at[0] + a.at[1] - (b.at[0] + b.at[1]))
    .map(({ spec }, k) => ({ delay: start + k * gap, parts: build(spec) }));

/* Checkers, mid-game, on the logo table: discs on the dark squares; `true` = crowned (stacked). */
const CHECKERS_BOARD = makeBoard({ h: 1.2, z: MZ });
// Softer than red / black / white: rose and slate pieces on a warm stone board.
const CHECKER_FILL = { r: ["#d9645a", "#a8473f"], w: ["#5f6b76", "#424b54"] };
const checker = ([i, j, side, king]) => {
  const [x, y] = CHECKERS_BOARD.cell(i, j);
  const z = CHECKERS_BOARD.z1;
  const fill = CHECKER_FILL[side];
  const parts = [{ t: "cyl", c: [x, y], r: 0.12, z: [z, z + 0.06], fill }];
  if (king) parts.push({ t: "cyl", c: [x, y], r: 0.12, z: [z + 0.06, z + 0.12], fill });
  parts.push({ t: "disc", c: [x, y, z + (king ? 0.12 : 0.06)], r: 0.07, style: { fill: "none", stroke: fill[1], strokeWidth: 2 } });
  return parts;
};
checker.at = ([i, j]) => CHECKERS_BOARD.cell(i, j);
const CHECKERS_POSITION = [
  [0, 1, "w"], [0, 5, "w"], [1, 2, "w"], [1, 6, "w"], [2, 1, "w"], [2, 3, "w"], [3, 6, "w"], [4, 3, "r", true],
  [4, 5, "r"], [5, 0, "r"], [5, 4, "r"], [6, 1, "r"], [6, 5, "r"], [7, 2, "r"], [3, 4, "w", true],
];

const CHECKERS_GAME = {
  id: "checkers",
  chairsIn: CHAIRS_IN, // chairs scoot in to play
  label: "Illustration: a checkers game in progress on the room01890 table",
  pieces: [
    CHECKERS_BOARD.piece("#f1ebe2", "#b5aa9b", ["var(--r01-grey-600)", "var(--r01-black-mid)", "var(--r01-grey-300)"]),
    ...placePieces(CHECKERS_POSITION, checker),
  ],
};

/** The games played on the logo table, in order. Add one by appending a { id, label, pieces }. */
export const GAMES = [MAHJONG_GAME, CARD_GAME, CHECKERS_GAME];

/* ---------- The coffee table: round, wood grain, two chairs; its contents swap like the games ---------- */

const WOOD = { top: "#2b2b2b", side: "#1a1a1a", grain: "#444444", dark: "#0f0f0f" }; // black lacquer, grey grain
const COFFEE_Z = 2.38;
const CUPS = [
  [0.5, -0.45],
  [-0.55, 0.35],
]; // back → front
const cup = ([x, y]) => [
  { t: "disc", c: [x, y, COFFEE_Z], r: 0.34, style: { fill: "var(--r01-white)", stroke: "var(--r01-grey-300)", strokeWidth: 2 } },
  { t: "cyl", c: [x, y], r: 0.2, z: [COFFEE_Z, COFFEE_Z + 0.3], fill: ["var(--r01-white)", "var(--r01-grey-100)"] },
  { t: "handle", c: [x + 0.17, y - 0.17, COFFEE_Z + 0.15] },
  { t: "disc", c: [x, y, COFFEE_Z + 0.3], r: 0.15, style: { fill: "#6b4226" } },
  { t: "steam", c: [x, y, COFFEE_Z + 0.35] },
];

/** Wood grain on the round top, drawn flat (face units = world units × 100, centred). */
function Grain() {
  return (
    <g style={{ fill: "none", stroke: WOOD.grain, strokeWidth: 2.5, strokeLinecap: "round" }}>
      <ellipse cx="-10" cy="6" rx="128" ry="112" />
      <ellipse cx="-14" cy="8" rx="92" ry="80" />
      <ellipse cx="-18" cy="10" rx="54" ry="46" />
      <ellipse cx="-20" cy="12" rx="18" ry="14" />
      <path d="M-150 -40 Q-60 -70 40 -150 M60 140 Q100 60 150 30" />
    </g>
  );
}

const COFFEE_TABLE = {
  id: "coffee-table",
  label: "Illustration: a round wooden coffee table with two chairs",
  // Movable chairs: a piece with `seat` is a chair placed here, unless the contents on the table
  // declare their own `seats` (chess moves this one across so the players face each other).
  seats: { guest: { at: [0, -2.5], back: "-y" } },
  floor: [
    { t: "disc", c: [0, 0, 0], r: 3.3, style: { fill: "var(--r01-grey-200)" } },
    { t: "disc", c: [0, 0, 0.01], r: 3.0, style: { fill: "none", stroke: "var(--r01-white)", strokeWidth: 2, strokeDasharray: "10 8" } },
    { t: "disc", c: [0.4, 0.4, 0.02], r: 1.6, style: SHADOW },
  ],
  pieces: [
    { delay: 200, seat: "guest" }, // behind the table wherever it goes, so it's drawn first
    {
      delay: 0,
      parts: [
        { t: "cyl", c: [0, 0], r: 0.75, z: [0, 0.12], fill: [WOOD.side, WOOD.dark] },
        { t: "cyl", c: [0, 0], r: 0.16, z: [0.12, 2.2], fill: [WOOD.side, WOOD.dark] },
      ],
    },
    {
      delay: 380,
      top: true, // the table's contents are drawn right after this piece
      parts: [
        { t: "cyl", c: [0, 0], r: 1.6, z: [2.2, COFFEE_Z], fill: [WOOD.top, WOOD.side] },
        { t: "art", plane: "top", origin: [0, 0, COFFEE_Z], art: Grain },
      ],
    },
    { delay: 300, inward: [-1, 0], parts: chair({ at: [3, 0], back: "+x" }) },
  ],
};

const COFFEE_CHAT = {
  id: "coffee",
  label: "Illustration: a round wooden coffee table with two cups of coffee",
  pieces: CUPS.map((c, i) => ({ delay: i * 90, parts: cup(c) })),
};

/* Chess, mid-game, on the coffee table. Pieces are stacks of cylinders; [i, j, kind, side]. */
const CHESS_BOARD = makeBoard({ h: 0.95, z: COFFEE_Z });
const CHESS_LIGHT = ["var(--r01-white)", "var(--r01-grey-300)"];
const CHESS_DARK = ["var(--r01-red-deep)", "#6e1414"]; // deep red
/** [radius, z0, z1] layers, sized for 0.3 squares; scaled to the board. */
const CHESS_SHAPES = {
  pawn: [[0.1, 0, 0.04], [0.055, 0.04, 0.18], [0.075, 0.18, 0.25]],
  rook: [[0.11, 0, 0.05], [0.08, 0.05, 0.28], [0.1, 0.28, 0.35]],
  bishop: [[0.11, 0, 0.05], [0.065, 0.05, 0.3], [0.08, 0.3, 0.38], [0.03, 0.38, 0.42]],
  knight: [[0.11, 0, 0.05], [0.08, 0.05, 0.22], [0.07, 0.22, 0.34], [0.05, 0.34, 0.38]],
  queen: [[0.12, 0, 0.05], [0.075, 0.05, 0.36], [0.1, 0.36, 0.42], [0.04, 0.42, 0.47]],
  king: [[0.12, 0, 0.05], [0.08, 0.05, 0.4], [0.1, 0.4, 0.45]],
};
const chessPiece = ([i, j, kind, side]) => {
  const [x, y] = CHESS_BOARD.cell(i, j);
  const k = CHESS_BOARD.sq / 0.3;
  const z = CHESS_BOARD.z1;
  const fill = side === "w" ? CHESS_LIGHT : CHESS_DARK;
  const parts = CHESS_SHAPES[kind].map(([r, z0, z1]) => ({ t: "cyl", c: [x, y], r: r * k, z: [z + z0 * k, z + z1 * k], fill }));
  if (kind === "king") {
    const c = [fill[1], fill[1], fill[1]];
    const t = 0.02 * k;
    const zc = z + 0.45 * k;
    parts.push(box(x - t, x + t, y - t, y + t, zc, zc + 0.14 * k, c), box(x - t, x + t, y - 3 * t, y + 3 * t, zc + 0.07 * k, zc + 0.11 * k, c));
  }
  return parts;
};
chessPiece.at = ([i, j]) => CHESS_BOARD.cell(i, j);
const CHESS_POSITION = [
  [0, 0, "rook", "b"], [0, 4, "king", "b"], [0, 7, "rook", "b"], [1, 1, "pawn", "b"], [1, 2, "pawn", "b"],
  [2, 5, "knight", "b"], [3, 3, "pawn", "b"], [2, 2, "bishop", "b"],
  [4, 4, "pawn", "w"], [5, 2, "knight", "w"], [4, 6, "queen", "w"], [6, 0, "pawn", "w"], [6, 6, "pawn", "w"],
  [7, 0, "rook", "w"], [7, 3, "king", "w"], [6, 4, "bishop", "w"],
];

const CHESS_GAME = {
  id: "chess",
  chairsIn: CHAIRS_IN, // chairs scoot in to play
  label: "Illustration: a chess game in progress on a round wooden coffee table",
  // Across the board from the other chair (+x): black's side is -x, white's +x.
  seats: { guest: { at: [-3, 0], back: "-x" } },
  pieces: [
    CHESS_BOARD.piece("var(--r01-white)", "var(--r01-black)", ["var(--r01-grey-600)", "var(--r01-black-mid)", "var(--r01-grey-300)"]),
    ...placePieces(CHESS_POSITION, chessPiece),
  ],
};

/** What goes on the coffee table, in order. Add to it like GAMES. */
export const COFFEE_TABLE_CONTENTS = [COFFEE_CHAT, CHESS_GAME];

/* The circle: after the projector lifts out and the chairs glide round, a small round coffee
   table (the coffee table's, scaled down) drops into the middle. */
const SMALL_TABLE_Z = 1.15;
const CIRCLE_SET = {
  id: "circle",
  label: "Illustration: nine chairs in a circle on a red carpet around a small round coffee table",
  chairs: CIRCLE_SEATS,
  midDepth: 0,
  pieces: [
    {
      layer: "mid",
      delay: 1700, // after the chairs have spiralled into the circle (8 × GLIDE_STAGGER + GLIDE_MS)
      parts: [
        { t: "cyl", c: [0, 0], r: 0.4, z: [0, 0.07], fill: [WOOD.side, WOOD.dark] },
        { t: "cyl", c: [0, 0], r: 0.09, z: [0.07, SMALL_TABLE_Z - 0.1], fill: [WOOD.side, WOOD.dark] },
        { t: "cyl", c: [0, 0], r: 0.75, z: [SMALL_TABLE_Z - 0.1, SMALL_TABLE_Z], fill: [WOOD.top, WOOD.side] },
        { t: "art", plane: "top", origin: [0, 0, SMALL_TABLE_Z], scale: 0.47, art: Grain },
      ],
    },
  ],
};

/** What happens in the room, in order. Add to it like GAMES. */
export const ROOM_CONTENTS = [MEETING_SET, CIRCLE_SET];

/**
 * What the hero shows, in order; it loops. Each step is a scene (a table), optionally with the
 * play mat and some contents on it (`game`: a game, or the coffee cups), and `ms` = how long it
 * stays up (assembling + hold). The first step, the logo table on its own, is what every visitor
 * sees first and the static reduced-motion view. `gameDelay` holds contents back until the table
 * (or the mat) has landed. Same table → only the contents swap; new table → the scene swaps.
 */
export const TIMELINE = [
  { scene: TABLE_SCENE, ms: 5000 },
  ...GAMES.map((game, i) => ({ scene: TABLE_SCENE, mat: true, game, gameDelay: i === 0 ? 550 : 0, ms: i === 0 ? 5600 : 4800 })),
  ...ROOM_CONTENTS.map((game, i) => ({ scene: ROOM, game, ms: i === 0 ? 5400 : 6400 })),
  ...COFFEE_TABLE_CONTENTS.map((game, i) => ({ scene: COFFEE_TABLE, game, gameDelay: i === 0 ? 800 : 0, ms: i === 0 ? 5800 : 5000 })),
];

/* ---------- Renderer ---------- */

/** Maps 2D artwork (face units, 0.01 world units each) onto a plane: "top" (z = const) or "x". */
function artMatrix(plane, [x, y, z], scale = 1) {
  const [e, f] = iso(x, y, z);
  const k = 0.01 * S * scale;
  // Face-right runs along -y on both planes; face-down runs along +x on the top, -z on an x face.
  return plane === "top"
    ? `matrix(${COS30 * k} ${-0.5 * k} ${COS30 * k} ${0.5 * k} ${e.toFixed(2)} ${f.toFixed(2)})`
    : `matrix(${COS30 * k} ${-0.5 * k} 0 ${k} ${e.toFixed(2)} ${f.toFixed(2)})`;
}

function Part({ part }) {
  switch (part.t) {
    case "rbox": {
      // A box turned by `a` about its centre: draw the sides facing the viewer, then the top.
      const [cx, cy] = part.c;
      const [hu, hv] = part.h;
      const [z0, z1] = part.z;
      const cos = Math.cos(part.a);
      const sin = Math.sin(part.a);
      const corners = [
        [hu, -hv],
        [hu, hv],
        [-hu, hv],
        [-hu, -hv],
      ].map(([u, v]) => [cx + u * cos - v * sin, cy + u * sin + v * cos]);
      const sides = corners.map((p, i) => {
        const q = corners[(i + 1) % 4];
        const n = [q[1] - p[1], p[0] - q[0]]; // outward normal (corners run counter-clockwise)
        return { p, q, n };
      });
      return (
        <>
          {sides
            .filter(({ n }) => n[0] + n[1] > 1e-9)
            .map(({ p, q, n }, i) => (
              <polygon
                key={i}
                points={points([[...p, z0], [...q, z0], [...q, z1], [...p, z1]])}
                style={{ fill: n[0] - n[1] > 0 ? part.fill[1] : part.fill[2] }}
              />
            ))}
          <polygon points={points(corners.map((p) => [...p, z1]))} style={{ fill: part.fill[0] }} />
        </>
      );
    }
    case "box": {
      const [x0, x1, y0, y1, z0, z1] = part.b;
      const f = part.fill;
      return (
        <>
          <polygon points={points([[x1, y0, z0], [x1, y1, z0], [x1, y1, z1], [x1, y0, z1]])} style={{ fill: f[1] }} />
          <polygon points={points([[x0, y1, z0], [x1, y1, z0], [x1, y1, z1], [x0, y1, z1]])} style={{ fill: f[2] }} />
          <polygon points={points([[x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1]])} style={{ fill: f[0] }} />
        </>
      );
    }
    case "poly":
      return <polygon points={points(part.p)} style={part.style} />;
    case "disc": {
      const [cx, cy] = iso(...part.c);
      return <ellipse cx={cx} cy={cy} rx={part.r * RX} ry={part.r * RY} style={part.style} />;
    }
    case "cyl": {
      // Side: down the left edge, round the near half of the bottom, up the right edge; then the top.
      const [x, y] = part.c;
      const rx = part.r * RX;
      const ry = part.r * RY;
      const [cx, bottom] = iso(x, y, part.z[0]);
      const [, top] = iso(x, y, part.z[1]);
      const d = `M${cx - rx} ${top} L${cx - rx} ${bottom} A${rx} ${ry} 0 0 0 ${cx + rx} ${bottom} L${cx + rx} ${top} Z`;
      return (
        <>
          <path d={d} style={{ fill: part.fill[1] }} />
          <ellipse cx={cx} cy={top} rx={rx} ry={ry} style={{ fill: part.fill[0] }} />
        </>
      );
    }
    case "handle": {
      const [cx, cy] = iso(...part.c);
      return <ellipse cx={cx + 4} cy={cy} rx="6" ry="7" style={{ fill: "none", stroke: "var(--r01-grey-100)", strokeWidth: 3.5 }} />;
    }
    case "steam": {
      const [cx, cy] = iso(...part.c);
      return (
        <g className="r01-steam">
          <path d={`M${cx - 4} ${cy} q-6 -8 0 -16 t0 -16`} />
          <path d={`M${cx + 5} ${cy - 4} q-6 -8 0 -16 t0 -16`} />
        </g>
      );
    }
    case "art": {
      const Art = part.art;
      return (
        <g transform={artMatrix(part.plane, part.origin, part.scale)} filter={part.filter}>
          <Art />
        </g>
      );
    }
    default:
      return null;
  }
}

const Parts = ({ parts }) => parts.map((part, i) => <Part key={i} part={part} />);

/** A list of pieces: each drops in (or fades in) after its delay, plus `offset`. */
const Pieces = ({ pieces, offset = 0 }) =>
  pieces.map((piece, i) => (
    <g key={i} className={piece.fade ? "r01-scene__fade" : "r01-drop"} style={{ animationDelay: `${piece.delay + offset}ms` }}>
      <Parts parts={piece.parts} />
    </g>
  ));

/**
 * One scene layer: a table and its surroundings, plus the mat and contents of `step`. Keyed by the
 * scene id, so it stays mounted while only its contents change; `out` fades the whole layer out
 * (while the next scene's layer drops in on top), `leaving === "game"` lifts the contents off.
 */
/** Where a movable chair sits in `step`: the contents' seat if they declare one, else the scene's. */
const seatOf = (step, seat) => step.game?.seats?.[seat] ?? step.scene.seats[seat];

/**
 * Chairs sit out for conversation and slide in toward the table while a game is on: a piece with
 * `inward` (or a seat) is wrapped in a group shifted by the contents' `chairsIn`, with a CSS
 * transition (`.r01-slide`), so the chairs scoot when the contents change.
 */
function Slide({ inward, by, children }) {
  const [dx, dy] = [inward[0] * by, inward[1] * by];
  const x = (dx - dy) * COS30 * S;
  const y = (dx + dy) * 0.5 * S;
  return (
    <g className="r01-slide" style={{ transform: `translate(${x.toFixed(2)}px, ${y.toFixed(2)}px)` }}>
      {children}
    </g>
  );
}
const INWARD = { "-x": [1, 0], "+x": [-1, 0], "-y": [0, 1], "+y": [0, -1] };

/** Room chairs spiral to new seats: each takes GLIDE_MS, starting GLIDE_STAGGER ms after the last. */
const GLIDE_MS = 1000;
const GLIDE_STAGGER = 70;
const ease = (k) => (k < 0.5 ? 2 * k * k : 1 - (-2 * k + 2) ** 2 / 2);
const TAU = 2 * Math.PI;
const polar = ([x, y]) => [Math.hypot(x, y), Math.atan2(y, x)];

/**
 * A room chair that drops in once, then, whenever its seat changes, spirals there: in world space
 * about the room's centre, the angle sweeps forward (counter-clockwise) and the radius eases to the
 * seat's, while the chair turns to its new facing. requestAnimationFrame re-projects just this
 * chair each frame. The seats are constants, so a new `seat` object means a new place to go.
 */
function GlideChair({ seat, index }) {
  const [pose, setPose] = useState(seat);
  const current = useRef(seat);
  useEffect(() => {
    const from = current.current;
    if (from === seat) return undefined;
    const [r0, t0] = polar(from.c);
    const [r1, t1] = polar(seat.c);
    const sweep = (((t1 - t0) % TAU) + TAU) % TAU; // forward, 0..360°
    const turn = Math.atan2(Math.sin(seat.a - from.a), Math.cos(seat.a - from.a));
    const start = performance.now() + index * GLIDE_STAGGER;
    let frame;
    const tick = (now) => {
      const k = ease(Math.min(1, Math.max(0, (now - start) / GLIDE_MS)));
      const r = r0 + (r1 - r0) * k;
      const t = t0 + sweep * k;
      const next = k === 1 ? seat : { c: [r * Math.cos(t), r * Math.sin(t)], a: from.a + turn * k };
      current.current = next;
      setPose(next);
      if (k < 1) frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [seat, index]);
  return (
    <g className="r01-drop" style={{ animationDelay: `${220 + index * 50}ms` }}>
      <Parts parts={rotChair(pose.c, pose.a, ROOM_CHAIR)} />
    </g>
  );
}

function SceneLayer({ step, next = null, out = false, leaving = null }) {
  const { scene, mat, game, gameDelay = 0 } = step;
  const by = game?.chairsIn ?? 0;
  const lift = leaving === "game" ? "r01-lift" : undefined;
  /** The contents' pieces in one layer ("back" | "mid" | "front"; unmarked pieces are "front"). */
  const layer = (name) => {
    const pieces = game ? game.pieces.filter((p) => (p.layer ?? "front") === name) : [];
    return pieces.length ? (
      <g key={`${game.id}-${name}`} className={lift}>
        <Pieces pieces={pieces} offset={gameDelay} />
      </g>
    ) : null;
  };
  return (
    <g className={out ? "r01-scene--out" : undefined}>
      <g className="r01-scene__floor">
        <Parts parts={scene.floor} />
      </g>
      {scene.pieces.map((piece, i) => {
        if (piece.contents) return <g key={i}>{layer(piece.contents)}</g>;
        if (piece.chairs) {
          // The room's chairs and the contents' "mid" pieces, sorted back to front by where the
          // chairs are headed. Keys stay put, so the chairs glide instead of remounting.
          const seats = game?.chairs ?? [];
          const items = seats.map((seat, k) => ({
            depth: seat.c[0] + seat.c[1],
            el: <GlideChair key={`chair-${k}`} seat={seat} index={k} />,
          }));
          const mid = layer("mid");
          if (mid) items.push({ depth: game.midDepth ?? 0, el: mid });
          return <g key={i}>{items.sort((p, q) => p.depth - q.depth).map((item) => item.el)}</g>;
        }
        if (piece.seat) {
          // A movable chair: keyed by where it sits, so moving it drops a new one in; it lifts off
          // with the contents when the next contents seat it elsewhere.
          const at = seatOf(step, piece.seat);
          const moving = leaving === "game" && next && seatOf(next, piece.seat) !== at;
          return (
            <g key={`${piece.seat}@${at.at}`} className={moving ? "r01-lift" : undefined}>
              <Slide inward={INWARD[at.back]} by={by}>
                <Pieces pieces={[{ delay: piece.delay, parts: chair(at) }]} />
              </Slide>
            </g>
          );
        }
        if (piece.inward) {
          return (
            <Slide key={i} inward={piece.inward} by={by}>
              <Pieces pieces={[piece]} />
            </Slide>
          );
        }
        return (
          <g key={i}>
            <Pieces pieces={[piece]} />
            {piece.top && mat && <Pieces key="mat" pieces={[PLAY_MAT]} />}
            {piece.top && game && (
              <g key={game.id} className={leaving === "game" ? "r01-lift" : undefined}>
                <Pieces pieces={game.pieces} offset={gameDelay} />
              </g>
            )}
          </g>
        );
      })}
    </g>
  );
}

/**
 * The hero's one SVG. It is never remounted (same box the whole time, no layout shift); scene
 * layers come and go inside it. During a change of table, `prev` (the outgoing step) fades out
 * while `step`'s scene drops in over it. While contents lift off, `next` is the step after.
 */
export function HeroScene({ step, next = null, prev = null, leaving = null }) {
  return (
    <svg className="r01-scene" viewBox="-390 -300 780 540" role="img" aria-label={step.game ? step.game.label : step.scene.label}>
      {prev && <SceneLayer key={prev.scene.id} step={prev} out />}
      <SceneLayer key={step.scene.id} step={step} next={next} leaving={leaving} />
    </svg>
  );
}
