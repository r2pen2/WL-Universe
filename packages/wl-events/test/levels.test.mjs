// WL-38: lesson kind and level helpers, shared by the site (web-legos api/events.js).
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { eventKind, eventLevel, levelLabel, levelsIn, filterByLevel } = require("../../web-legos/api/events.js");

const lesson = (level, id = level) => ({ id, kind: "lesson", level });

test("kind defaults to event; level counts only on lessons", () => {
  assert.equal(eventKind({}), "event");
  assert.equal(eventKind({ kind: " Lesson " }), "lesson");
  assert.equal(eventKind({ kind: "party" }), "event");
  assert.equal(eventLevel(lesson("Advanced")), "advanced");
  assert.equal(eventLevel({ kind: "tournament", level: "beginner" }), null);
  assert.equal(eventLevel(lesson("expert")), null);
  assert.equal(levelLabel("intermediate"), "Intermediate");
  assert.equal(levelLabel(null), "");
});

test("levelsIn lists the levels present, easiest first; filterByLevel keeps that level's lessons", () => {
  const events = [lesson("advanced"), { id: "t", kind: "tournament" }, lesson("beginner"), lesson("beginner", "b2")];
  assert.deepEqual(levelsIn(events), ["beginner", "advanced"]);
  assert.deepEqual(filterByLevel(events, "beginner").map((e) => e.id), ["beginner", "b2"]);
  assert.equal(filterByLevel(events, "").length, 4);
  assert.equal(filterByLevel(events, "bogus").length, 4);
});
