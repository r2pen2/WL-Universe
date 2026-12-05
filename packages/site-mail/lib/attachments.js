// Attachments on /v1/send (WL-39, R3.3): a calendar invite (.ics) or a PDF, base64 in the JSON body.
// Kept small and to safe types so the endpoint can't be used to mail arbitrary files.

const MAX_ATTACHMENTS = 2;
/** Decoded bytes, all attachments together. */
const MAX_TOTAL_BYTES = 256 * 1024;
const ALLOWED_TYPES = ["text/calendar", "application/pdf"];
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;
const FILENAME = /^[^\/\r\n\0]{1,100}$/;

/**
 * Checks `attachments` from the request body.
 * @returns {{ attachments: Array<{filename, contentType, content: Buffer}> } | { error: string }}
 *   An empty list when none were sent.
 */
function validateAttachments(raw) {
  if (raw == null) return { attachments: [] };
  if (!Array.isArray(raw)) return { error: "'attachments' must be a list" };
  if (raw.length > MAX_ATTACHMENTS) return { error: `At most ${MAX_ATTACHMENTS} attachments` };
  const out = [];
  let total = 0;
  for (const a of raw) {
    if (!a || typeof a !== "object") return { error: "Each attachment needs filename, contentType and content" };
    const { filename, contentType, content } = a;
    if (typeof filename !== "string" || !FILENAME.test(filename)) return { error: "Attachment 'filename' is missing or invalid" };
    const type = typeof contentType === "string" ? contentType.split(";")[0].trim().toLowerCase() : "";
    if (!ALLOWED_TYPES.includes(type)) return { error: `Attachment type must be one of ${ALLOWED_TYPES.join(", ")}` };
    if (typeof content !== "string" || !content || !BASE64.test(content.replace(/\s+/g, ""))) {
      return { error: "Attachment 'content' must be base64" };
    }
    const bytes = Buffer.from(content, "base64");
    total += bytes.length;
    if (total > MAX_TOTAL_BYTES) return { error: `Attachments are at most ${MAX_TOTAL_BYTES / 1024} KB in total` };
    out.push({ filename, contentType: contentType.trim(), content: bytes });
  }
  return { attachments: out };
}

module.exports = { MAX_ATTACHMENTS, MAX_TOTAL_BYTES, ALLOWED_TYPES, validateAttachments };
