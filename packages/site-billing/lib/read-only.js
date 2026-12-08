// SITE_BILLING_READ_ONLY=true: the service only reads Stripe. The PR preview runs this way on a restricted,
// read-only live key (scripts/qa/site-billing-qa-env.mjs) so the admin page shows real customers without
// being able to change anything: admin writes and /join refuse, the tax email doesn't send, and
// enforcement doesn't write Traefik blocks.

const MESSAGE = "This is a read-only preview (SITE_BILLING_READ_ONLY): it can't change anything in Stripe.";

function isReadOnly(env = process.env) {
  return String(env.SITE_BILLING_READ_ONLY || "").toLowerCase() === "true";
}

/** Throws a 409 in read-only mode. */
function assertWritable(env = process.env) {
  if (!isReadOnly(env)) return;
  const err = new Error(MESSAGE);
  err.statusCode = 409;
  throw err;
}

module.exports = { MESSAGE, isReadOnly, assertWritable };
