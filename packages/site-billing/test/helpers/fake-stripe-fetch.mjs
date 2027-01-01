// Preloaded (node --import) into scripts/billing/bootstrap-stripe.mjs by test/bootstrap.test.mjs: answers
// api.stripe.com from the JSON file in FAKE_STRIPE_DB, which keeps its state and a log of writes between runs.
import fs from "node:fs";

const file = process.env.FAKE_STRIPE_DB;
const reply = (body, status = 200) => new Response(JSON.stringify(body), { status });

globalThis.fetch = async (input, init = {}) => {
  const url = new URL(input);
  if (url.host !== "api.stripe.com") throw new Error(`unexpected request to ${url.host}`);
  const db = JSON.parse(fs.readFileSync(file, "utf8"));
  const [, , kind, id] = url.pathname.split("/");
  const rows = (db[kind] ||= []);
  const found = rows.find((r) => r.id === id);

  if ((init.method || "GET") === "GET") {
    if (id) return found ? reply(found) : reply({ error: { message: "missing" } }, 404);
    const { product, customer } = Object.fromEntries(url.searchParams);
    return reply({ data: rows.filter((r) => (!product || r.product === product) && (!customer || r.customer === customer)), has_more: false });
  }

  const form = Object.fromEntries(new URLSearchParams(init.body));
  db.writes.push({ path: url.pathname, form });
  let out = found;
  if (kind === "subscriptions" && found) {
    found.items.data[0].price = { id: form["items[0][price]"] };
  } else if (!found) {
    out = { id: `${kind}_new${rows.length}`, ...form };
    if (kind === "prices") Object.assign(out, { unit_amount: Number(form.unit_amount), recurring: { interval: form["recurring[interval]"] } });
    rows.push(out);
  }
  fs.writeFileSync(file, JSON.stringify(db));
  return reply(out);
};
