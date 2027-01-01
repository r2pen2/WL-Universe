#!/usr/bin/env node
/**
 * Operator CLI for a site's connected Stripe account (WL-31). Runs in the container, where the keys are:
 *
 *   sudo docker exec wl-events node scripts/connect.mjs room01890 status
 *   sudo docker exec wl-events node scripts/connect.mjs room01890 check
 *   sudo docker exec wl-events node scripts/connect.mjs room01890 link [--create-account]
 *
 * Runbook: docs/runbooks/room01890-go-live.md. Keys are never printed. Only `link` changes anything in
 * Stripe. An onboarding link opens the owner's personal details: never run `link` in a GitHub workflow.
 */
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

const require = createRequire(import.meta.url);
const { keyMode, getStripe: realStripe } = require("../lib/stripe-client.js");
const { onboardingLink, accountsForSite, accountStatus } = require("../lib/connect.js");
const { getSite, listSites, accountMap } = require("../lib/sites.js");
const { getDbForSite } = require("../lib/firebase.js");
const { readiness, checkKey, accountProblem, hideSecrets } = require("../lib/readiness.js");

const USAGE = `Usage: node scripts/connect.mjs <site> <command> [options]

  status                  key mode, mapped account, what Stripe says about it
  check                   is the site ready to sell for real? exit 1 if not
  link                    a one-time onboarding link for the site's account
  link --create-account   create the account first (only when the site has none)

  --account acct_...      use this account instead of the mapped one
  --test                  check, link: expect a test key instead of a live one

Sites: ${listSites().join(", ")}`;

class UsageError extends Error {}

function parse(argv) {
  const args = { site: null, command: null, account: null, create: false, test: false };
  const words = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--create-account") args.create = true;
    else if (a === "--test") args.test = true;
    else if (a === "--account") {
      args.account = argv[++i] || "";
      if (!/^acct_[A-Za-z0-9]+$/.test(args.account)) throw new UsageError("--account needs an account id (acct_...)");
    } else if (a.startsWith("-")) throw new UsageError(`Unknown option ${a}`);
    else words.push(a);
  }
  if (words.length !== 2) throw new UsageError("Give a site and a command.");
  [args.site, args.command] = words;
  if (!["status", "check", "link"].includes(args.command)) throw new UsageError(`Unknown command '${args.command}'`);
  if (args.create && args.command !== "link") throw new UsageError("--create-account only goes with link");
  if (args.create && args.account) throw new UsageError("Use --create-account or --account, not both");
  return args;
}

/** Runs one command; returns the exit code. Everything is injectable for tests. */
export async function run(argv, { env = process.env, getStripe = realStripe, dbFor = getDbForSite, print = console.log } = {}) {
  const say = (line = "") => print(hideSecrets(line));
  const failed = (result) => {
    say(`FAIL  ${result.name}: ${result.detail}`);
    if (result.fix) say(`      ${result.fix}`);
    return 1;
  };

  let args;
  try {
    args = parse(argv);
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    say(`${error.message}\n\n${USAGE}`);
    return 2;
  }
  const mapped = getSite(args.site, env);
  if (!mapped) {
    say(`Unknown site '${args.site}'\n\n${USAGE}`);
    return 2;
  }
  const site = args.account ? { ...mapped, stripeAccount: args.account } : mapped;
  const mode = keyMode(env);

  const mapping = () => {
    if (mapped.stripeAccount) return mapped.stripeAccount;
    const raw = String(env.WL_EVENTS_ACCOUNTS_JSON || "").trim();
    return raw && raw !== "{}" ? "none (WL_EVENTS_ACCOUNTS_JSON is set but has no valid entry for it)" : "none, so sales are off";
  };
  say(`Site            ${site.slug} (${site.displayName})`);
  say(`Stripe key      ${{ live: "LIVE (real money)", test: "TEST (no real money)", missing: "not set", unknown: "set, but not a Stripe secret key" }[mode]}`);
  say(`Mapped account  ${mapping()}`);
  if (args.account && args.account !== mapped.stripeAccount) say(`Looking at      ${args.account} (--account; not the mapped one)`);
  say();

  if (args.command === "check") {
    const results = await readiness(site, { getStripe, dbFor, env, expect: args.test ? "test" : "live" });
    for (const r of results) {
      say(`${{ ok: "ok  ", fail: "FAIL", warn: "look" }[r.level]}  ${r.name}: ${r.detail}`);
      if (r.fix) say(`      ${r.fix}`);
    }
    const bad = results.filter((r) => r.level === "fail").length;
    say();
    if (bad) say(`NOT READY: ${bad} problem(s) above.`);
    else if (args.test) say("Test mode is set up. This says nothing about live mode.");
    else if (site.stripeAccount !== mapped.stripeAccount) say(`The account is ready, but sales are NOT on: ${site.stripeAccount} isn't mapped yet.\n${mappingHelp(site, env)}`);
    else say("READY: real sales are on. Look at the 'look' lines by hand.");
    return bad ? 1 : 0;
  }

  if (args.command === "status") {
    if (mode !== "live" && mode !== "test") return failed(checkKey({ env }));
    const stripe = getStripe();
    if (!site.stripeAccount) {
      const existing = await accountsForSite(site, { stripe });
      say(existing.length ? `Created for this site in ${mode} mode but not mapped: ${existing.join(", ")}` : `No ${mode}-mode account has been created for this site.`);
      return 0;
    }
    let s;
    try {
      s = await accountStatus(site, { stripe });
    } catch (error) {
      return failed(accountProblem(error, site.stripeAccount, mode));
    }
    const yes = (v) => (v ? "yes" : "no");
    say(`Account             ${s.account}`);
    say(`Onboarding done     ${yes(s.detailsSubmitted)}`);
    say(`Can take charges    ${yes(s.chargesEnabled)}${s.disabledReason ? ` (${s.disabledReason})` : ""}`);
    say(`Can be paid out     ${yes(s.payoutsEnabled)}`);
    say(`Stripe still needs  ${[...new Set([...s.pastDue, ...s.currentlyDue])].join(", ") || "nothing"}`);
    return 0;
  }

  // link
  const key = checkKey({ env, expect: args.test ? "test" : "live" });
  if (key.level === "fail") return failed(key); // a link made in the wrong mode onboards the wrong account
  const stripe = getStripe();
  if (args.create) {
    if (mapped.stripeAccount) {
      return failed({
        name: "Create account",
        detail: `refused: ${mapped.stripeAccount} is already mapped for ${site.slug}`,
        fix: "For a new link to it, leave out --create-account. If it's the old test account, set WL_EVENTS_ACCOUNTS_JSON to {} and redeploy wl-events first.",
      });
    }
    const existing = await accountsForSite(site, { stripe });
    if (existing.length) {
      return failed({
        name: "Create account",
        detail: `refused: ${existing.join(", ")} already exists for ${site.slug}, it just isn't mapped`,
        fix: `Use it: link --account ${existing[0]}${args.test ? " --test" : ""}`,
      });
    }
  } else if (site.stripeAccount) {
    try {
      const s = await accountStatus(site, { stripe });
      if (s.wlSite && s.wlSite !== site.slug) return failed({ name: "Connected account", detail: `${s.account} was created for '${s.wlSite}'`, fix: "Check the account id." });
    } catch (error) {
      return failed(accountProblem(error, site.stripeAccount, mode));
    }
  } else {
    return failed({ name: "Connected account", detail: "none is mapped", fix: "Add --create-account to create one, or --account acct_... for one that isn't mapped yet (status lists it)." });
  }

  let out;
  try {
    out = await onboardingLink(site, { createAccount: args.create, stripe, env });
  } catch (error) {
    if (error.createdAccount) say(`Created account ${error.createdAccount}, but Stripe didn't make a link for it. Don't create another: fix the problem, then run link --account ${error.createdAccount}`);
    return failed({ name: "Onboarding link", detail: error.message, fix: "Stripe needs the platform's Connect settings (name, icon, colour) filled in before it makes links." });
  }
  if (out.created) say(`Created ${mode} account ${out.account}. Write this id down.\n`);
  say(`Onboarding link (${mode} mode), for the site's owner only:\n\n  ${out.url}\n`);
  say(`Works once, until ${out.expiresAt || "a few minutes from now"}. Open it on the owner's own device; message previews use it up.`);
  if (site.stripeAccount !== mapped.stripeAccount || out.created) say(`\nDon't turn sales on yet. First: check --account ${out.account}\n${mappingHelp({ ...site, stripeAccount: out.account }, env)}`);
  return 0;
}

/** The exact variable value that maps this account, keeping the other sites' entries. */
function mappingHelp(site, env) {
  const value = JSON.stringify({ ...accountMap(env), [site.slug]: site.stripeAccount });
  return `When check passes, set the GitHub variable WL_EVENTS_ACCOUNTS_JSON to exactly:\n\n  ${value}\n\nand redeploy wl-events. That turns sales on.`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.exitCode = await run(process.argv.slice(2));
  } catch (error) {
    console.error(hideSecrets(`FAIL  ${error.message}`));
    process.exitCode = 1;
  }
  process.exit(); // Firestore's connection would keep the process open
}
