const fs = require("fs");
const path = require("path");
const logger = require("./logger");

// Which invoices we've emailed (or are emailing) to the client, so the admin's Start subscription and the
// invoice.finalized webhook (lib/autopay.js) never both send one, and webhook retries don't resend.
// Also remembers "paid but no card saved" notes to Joe. <SITE_BILLING_STATE_DIR>/invoice-emails.json.

function file() {
  return path.join(process.env.SITE_BILLING_STATE_DIR || "/opt/services/data/app-assets/site-billing", "invoice-emails.json");
}

function read() {
  try {
    const data = JSON.parse(fs.readFileSync(file(), "utf8"));
    return { invoices: data.invoices || {}, notes: data.notes || {} };
  } catch {
    return { invoices: {}, notes: {} };
  }
}

function write(data) {
  try {
    fs.mkdirSync(path.dirname(file()), { recursive: true });
    fs.writeFileSync(`${file()}.tmp`, `${JSON.stringify(data, null, 2)}\n`);
    fs.renameSync(`${file()}.tmp`, file());
  } catch (error) {
    logger.warn("invoice_emails_unwritable", { error: error.message });
  }
}

/** Claim `key` in `bucket` for `source`. False when it was already claimed (someone else sends it). */
function claimIn(bucket, key, source) {
  const data = read();
  if (data[bucket][key]) return false;
  data[bucket][key] = { source, at: new Date().toISOString() };
  write(data);
  return true;
}

function releaseIn(bucket, key) {
  const data = read();
  delete data[bucket][key];
  write(data);
}

module.exports = {
  claim: (invoiceId, source) => claimIn("invoices", invoiceId, source),
  release: (invoiceId) => releaseIn("invoices", invoiceId),
  claimNote: (invoiceId, source) => claimIn("notes", invoiceId, source),
  releaseNote: (invoiceId) => releaseIn("notes", invoiceId),
  read,
};
