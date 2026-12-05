#!/usr/bin/env node
/**
 * Checks the hero's chess game (client/src/components/home/heroChess.js) with chess.js: the start
 * position must be the real one after 17.Kf1 in Byrne–Fischer 1956, and every scripted move must
 * be legal, in order, with the from/to squares the animation uses. Dev-only; chess.js isn't a
 * dependency of the site:
 *
 *   npm i --no-save chess.js && node packages/room01890/scripts/verify-hero-chess.mjs
 */
import { CHESS_MOVES, PGN_TO_START, START_FEN } from "../client/src/components/home/heroChess.js";

let Chess;
try {
  ({ Chess } = await import("chess.js"));
} catch {
  console.error("chess.js not found. Run: npm i --no-save chess.js");
  process.exit(1);
}

const game = new Chess();
game.loadPgn(PGN_TO_START);
if (game.fen() !== START_FEN) {
  console.error(`START_FEN is wrong.\n  expected ${game.fen()}\n  got      ${START_FEN}`);
  process.exit(1);
}
for (const [san, from, to] of CHESS_MOVES) {
  const move = game.move(san); // throws on an illegal move
  if (move.from !== from || move.to !== to) {
    console.error(`${san}: chess.js plays ${move.from}-${move.to}, the script says ${from}-${to}`);
    process.exit(1);
  }
}
if (game.isCheckmate()) {
  console.error("The sequence ends in checkmate; it should stop before one.");
  process.exit(1);
}
console.log(`OK: start position and ${CHESS_MOVES.length} moves are legal; ends at ${game.fen()}`);
