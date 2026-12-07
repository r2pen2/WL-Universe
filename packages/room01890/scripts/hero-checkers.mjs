#!/usr/bin/env node
/**
 * Generates and checks the hero's checkers data (client/src/components/home/heroCheckers.js):
 * Marion Tinsley (Black) vs Chinook (White), game 14 of the 1992 Silicon Graphics World Checkers
 * Championship, London, which Chinook won. Moves are from Jonathan Schaeffer's match report
 * "Man Versus Machine: The Silicon Graphics World Checkers Championship" (University of Alberta):
 * https://era.library.ualberta.ca/items/2a0773ba-5917-4fe6-95a4-4f6e7615e570
 *
 * A small English-draughts rules check replays every move: men move forward diagonally, kings
 * both ways; a capture is compulsory when one is available; a jump must be continued while it can
 * be (a man that reaches the far row is crowned and stops). Each "a-b" must match exactly one
 * legal move. Dev-only, no dependencies.
 *
 *   node packages/room01890/scripts/hero-checkers.mjs          # check heroCheckers.js is current
 *   node packages/room01890/scripts/hero-checkers.mjs --write  # regenerate it
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SOURCE = "https://era.library.ualberta.ca/items/2a0773ba-5917-4fe6-95a4-4f6e7615e570";
// Game 14, Tinsley (Black) - Chinook (White); the report's comments are left out.
const MOVES = `
12-16 21-17 09-14 17-13 16-19 24-15 10-19 23-16 11-20 26-23 08-11 22-18 07-10 18-09
05-14 25-22 04-08 22-18 14-17 31-26 10-15 18-14 08-12 28-24 12-16 29-25 17-21 14-09
03-08 09-05 06-10 13-09 01-06 05-01 06-13 01-05 02-07 05-01 08-12 32-28 10-14 01-06
15-18 06-10 11-15 10-03 16-19 23-16 12-19 03-07 14-17 26-22 17-26 30-16 21-30 07-10
18-22 10-19 22-26 16-11 26-31 11-07 30-25 19-23 25-22 07-03 22-17 23-18`
  .trim()
  .split(/\s+/)
  .map((m) => m.split("-").map(Number));

const target = path.join(path.dirname(fileURLToPath(import.meta.url)), "../client/src/components/home/heroCheckers.js");

// Squares 1-32, Black's side first (1-4 is the row nearest Black), numbered left to right as
// White sees the board. rc(n) = [row 0..7 from Black's side, column 0..7 from White's left].
const rc = (n) => {
  const r = Math.floor((n - 1) / 4);
  const k = (n - 1) % 4;
  return [r, r % 2 === 0 ? 2 * k + 1 : 2 * k];
};
const sq = (r, c) => {
  if (r < 0 || r > 7 || c < 0 || c > 7 || (r + c) % 2 === 0) return null;
  return r * 4 + (r % 2 === 0 ? (c - 1) / 2 : c / 2) + 1;
};

// board[n] = null | "b" | "w" | "B" | "W" (capitals are kings)
const board = Array(33).fill(null);
for (let n = 1; n <= 12; n++) board[n] = "b";
for (let n = 21; n <= 32; n++) board[n] = "w";

const sideOf = (p) => p && p.toLowerCase();
const dirsOf = (p) => (p === "b" ? [1] : p === "w" ? [-1] : [1, -1]);

/** All complete jump sequences for the piece on `from`: [{ path, captured, crown }]. */
function jumps(b, from, piece, path = [from], captured = []) {
  const [r, c] = rc(path[path.length - 1]);
  const out = [];
  for (const dr of dirsOf(piece))
    for (const dc of [1, -1]) {
      const over = sq(r + dr, c + dc);
      const land = sq(r + 2 * dr, c + 2 * dc);
      if (!over || !land || captured.includes(over)) continue;
      if (!b[over] || sideOf(b[over]) === sideOf(piece) || (b[land] && land !== from)) continue;
      const crown = piece === "b" ? rc(land)[0] === 7 : piece === "w" ? rc(land)[0] === 0 : false;
      const step = { path: [...path, land], captured: [...captured, over], crown };
      const more = crown ? [] : jumps(b, from, piece, step.path, step.captured);
      out.push(...(more.length ? more : [step]));
    }
  return out;
}

function legalMoves(b, side) {
  const all = [];
  for (let n = 1; n <= 32; n++) if (sideOf(b[n]) === side) all.push(...jumps(b, n, b[n]));
  if (all.length) return all; // capture is compulsory
  for (let n = 1; n <= 32; n++) {
    if (sideOf(b[n]) !== side) continue;
    const [r, c] = rc(n);
    for (const dr of dirsOf(b[n]))
      for (const dc of [1, -1]) {
        const to = sq(r + dr, c + dc);
        if (!to || b[to]) continue;
        const crown = b[n] === "b" ? rc(to)[0] === 7 : b[n] === "w" ? rc(to)[0] === 0 : false;
        all.push({ path: [n, to], captured: [], crown });
      }
  }
  return all;
}

const placement = (b) => b.slice(1).map((p) => p ?? ".").join("");
const placements = [];
const plies = [];
let side = "b";
MOVES.forEach(([from, to], i) => {
  const matches = legalMoves(board, side).filter((m) => m.path[0] === from && m.path[m.path.length - 1] === to);
  if (matches.length !== 1) {
    console.error(`Move ${i + 1} (${from}-${to}, ${side === "b" ? "Black" : "White"}): ${matches.length} legal matches.`);
    process.exit(1);
  }
  const move = matches[0];
  placements.push(placement(board));
  const piece = board[from];
  board[from] = null;
  for (const n of move.captured) board[n] = null;
  board[to] = move.crown ? piece.toUpperCase() : piece;
  plies.push([`${from}-${to}`, move.path, move.captured, move.crown]);
  side = side === "b" ? "w" : "b";
});
placements.push(placement(board));

const text = `/*
 * GENERATED by packages/room01890/scripts/hero-checkers.mjs --write. Don't edit by hand.
 *
 * Marion Tinsley (Black) vs Chinook (White), game 14, Silicon Graphics World Checkers Championship,
 * London 1992 (Chinook won). Every move checked with English-draughts rules (compulsory capture,
 * multi-jumps, crowning). Source: ${SOURCE}
 *
 * Squares are 1-32: 1-4 is Black's back row, numbered left to right as White sees the board.
 * PLACEMENTS[n] is the board before ply n (32 characters, square 1 first: "b"/"w" men, "B"/"W"
 * kings, "." empty); PLACEMENTS[PLIES.length] is the end. Black moves first.
 * PLIES[n] = [notation, squares visited (from, landings...), captured squares, crowned].
 */

export const PLACEMENTS = [
${placements.map((p) => `  ${JSON.stringify(p)},`).join("\n")}
];

export const PLIES = [
${plies.map((p) => `  ${JSON.stringify(p)},`).join("\n")}
];

/** [row 0-7 from Black's side, column 0-7 from White's left] of square n. */
export function squareRowCol(n) {
  const r = Math.floor((n - 1) / 4);
  const k = (n - 1) % 4;
  return [r, r % 2 === 0 ? 2 * k + 1 : 2 * k];
}
`;

if (process.argv.includes("--write")) {
  fs.writeFileSync(target, text);
  console.log(`Wrote heroCheckers.js: ${plies.length} plies, all legal.`);
} else if (!fs.existsSync(target) || fs.readFileSync(target, "utf8").replace(/\r\n/g, "\n") !== text) {
  console.error("heroCheckers.js is out of date. Run with --write.");
  process.exit(1);
} else {
  console.log(`OK: ${plies.length} plies, all legal; heroCheckers.js is current.`);
}
