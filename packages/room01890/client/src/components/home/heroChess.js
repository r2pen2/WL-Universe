/*
 * The chess game on the hero's coffee table: Donald Byrne vs Bobby Fischer, Rosenwald Memorial,
 * New York 1956 ("The Game of the Century"), from the position after 17.Kf1 through Fischer's
 * 17...Be6!! queen sacrifice and the "windmill" of knight checks, to 23...axb6.
 * Source: https://en.wikipedia.org/wiki/The_Game_of_the_Century_(chess)
 *
 * Plain data (no JSX) so packages/room01890/scripts/verify-hero-chess.mjs can check it with chess.js:
 * START_FEN must equal the position after PGN_TO_START, and every move must be legal with the
 * from/to squares given here. The scene builds its pieces from START_FEN, so they can't drift.
 */

export const PGN_TO_START =
  "1. Nf3 Nf6 2. c4 g6 3. Nc3 Bg7 4. d4 O-O 5. Bf4 d5 6. Qb3 dxc4 7. Qxc4 c6 8. e4 Nbd7 9. Rd1 Nb6 " +
  "10. Qc5 Bg4 11. Bg5 Na4 12. Qa3 Nxc3 13. bxc3 Nxe4 14. Bxe7 Qb6 15. Bc4 Nxc3 16. Bc5 Rfe8+ 17. Kf1";

export const START_FEN = "r3r1k1/pp3pbp/1qp3p1/2B5/2BP2b1/Q1n2N2/P4PPP/3R1K1R b - - 3 17";

/** [SAN, from, to]: black moves first (17...Be6). */
export const CHESS_MOVES = [
  ["Be6", "g4", "e6"],
  ["Bxb6", "c5", "b6"],
  ["Bxc4+", "e6", "c4"],
  ["Kg1", "f1", "g1"],
  ["Ne2+", "c3", "e2"],
  ["Kf1", "g1", "f1"],
  ["Nxd4+", "e2", "d4"],
  ["Kg1", "f1", "g1"],
  ["Ne2+", "d4", "e2"],
  ["Kf1", "g1", "f1"],
  ["Nc3+", "e2", "c3"],
  ["Kg1", "f1", "g1"],
  ["axb6", "a7", "b6"],
];

const KINDS = { p: "pawn", n: "knight", b: "bishop", r: "rook", q: "queen", k: "king" };

/** The pieces on a FEN board: [{ square: "e4", kind: "pawn", side: "w" | "b" }]. */
export function fenPieces(fen) {
  const pieces = [];
  fen
    .split(" ")[0]
    .split("/")
    .forEach((row, r) => {
      let file = 0;
      for (const ch of row) {
        if (/\d/.test(ch)) file += Number(ch);
        else {
          pieces.push({
            square: `${"abcdefgh"[file]}${8 - r}`,
            kind: KINDS[ch.toLowerCase()],
            side: ch === ch.toUpperCase() ? "w" : "b",
          });
          file += 1;
        }
      }
    });
  return pieces;
}
