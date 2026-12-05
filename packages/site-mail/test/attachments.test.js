const test = require("node:test");
const assert = require("node:assert/strict");
const { validateAttachments, MAX_TOTAL_BYTES } = require("../lib/attachments");

const ics = { filename: "booking.ics", contentType: "text/calendar; charset=utf-8; method=REQUEST", content: Buffer.from("BEGIN:VCALENDAR").toString("base64") };

test("no attachments is fine", () => {
  assert.deepEqual(validateAttachments(undefined), { attachments: [] });
  assert.deepEqual(validateAttachments(null), { attachments: [] });
});

test("a calendar invite and a PDF are decoded", () => {
  const pdf = { filename: "a.pdf", contentType: "application/pdf", content: Buffer.from("%PDF").toString("base64") };
  const { attachments, error } = validateAttachments([ics, pdf]);
  assert.equal(error, undefined);
  assert.equal(attachments.length, 2);
  assert.equal(attachments[0].content.toString(), "BEGIN:VCALENDAR");
  assert.equal(attachments[0].contentType, ics.contentType);
});

test("refuses more than 2, other types, bad names and bad base64", () => {
  assert.match(validateAttachments([ics, ics, ics]).error, /At most 2/);
  assert.match(validateAttachments({}).error, /list/);
  assert.match(validateAttachments([{ ...ics, contentType: "text/html" }]).error, /type/);
  assert.match(validateAttachments([{ ...ics, contentType: "application/x-msdownload" }]).error, /type/);
  assert.match(validateAttachments([{ ...ics, filename: "../etc/passwd" }]).error, /filename/);
  assert.match(validateAttachments([{ ...ics, filename: "" }]).error, /filename/);
  assert.match(validateAttachments([{ ...ics, content: "not base64!" }]).error, /base64/);
  assert.match(validateAttachments([{ ...ics, content: "" }]).error, /base64/);
  assert.match(validateAttachments([null]).error, /needs/);
});

test("refuses more than 256 KB in total", () => {
  const half = Buffer.alloc(MAX_TOTAL_BYTES / 2 + 1).toString("base64");
  assert.match(validateAttachments([{ ...ics, content: half }, { ...ics, content: half }]).error, /256 KB/);
  const exact = Buffer.alloc(MAX_TOTAL_BYTES).toString("base64");
  assert.equal(validateAttachments([{ ...ics, content: exact }]).error, undefined);
});
