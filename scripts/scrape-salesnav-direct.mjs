// Reads a Sales Navigator people search directly, without HeyReach, and shares it
// between all accounts that were added. Use only accounts whose owner agreed to this.
//
//   npm run scrape:salesnav -- profiles                 GoLogin profiles to choose from
//   npm run scrape:salesnav -- add --profile=<id> --owner-agreed [--daily-limit=2500]
//   npm run scrape:salesnav -- remove --profile=<id>
//   npm run scrape:salesnav -- accounts                 accounts and what is left today
//   npm run scrape:salesnav -- preview --url="<url>"    how long it takes; opens nothing
//   npm run scrape:salesnav -- run --url="<url>" [--max=200] [--parallel=3]
//
// Running the same search again continues it. Results go to output/salesnav-direct.
import path from "node:path";
import { parseArgs } from "node:util";

import { captureGoLoginSalesNavSession } from "../lib/gologin-salesnav.js";
import { loadGoLoginProfiles } from "../lib/gologin.js";
import { MAX_DAILY_LIMIT, MIN_DAILY_LIMIT, openAccounts } from "../lib/salesnav-accounts.js";
import { salesNavSearchQueryFromUrl } from "../lib/salesnav-chunker.js";
import { holdRun, openSearchStore, openUsage } from "../lib/salesnav-direct-store.js";
import { PAGE_SIZE, browserFetch, createPageReader } from "../lib/salesnav-direct.js";
import { accountsToday, estimate, runTeam } from "../lib/salesnav-team.js";

const OUTPUT_DIRECTORY = path.join(process.cwd(), "output", "salesnav-direct");
const registry = openAccounts(OUTPUT_DIRECTORY);
const usageOf = (account) => openUsage(OUTPUT_DIRECTORY, account.id);

function numberOption(name, value, min, max) {
  const number = Number(value);
  if (!Number.isInteger(number) || number < min || number > max) {
    throw new Error(`--${name} must be a whole number from ${min} to ${max}`);
  }
  return number;
}

function required(values, name) {
  if (!values[name]) {
    throw new Error(`Give --${name}`);
  }
  return values[name];
}

async function showProfiles() {
  const { items } = await loadGoLoginProfiles();
  items.forEach((profile) => console.log(`${profile.id}  ${profile.name}`));
}

async function addAccount(values) {
  const id = required(values, "profile");
  const profile = (await loadGoLoginProfiles()).items.find((item) => item.id === id);
  if (!profile) {
    throw new Error("GoLogin has no profile with this ID. Use the profiles command to see them.");
  }
  const account = await registry.add({
    id,
    name: profile.name,
    dailyLimit: numberOption("daily-limit", values["daily-limit"], MIN_DAILY_LIMIT, MAX_DAILY_LIMIT),
    ownerAgreed: values["owner-agreed"],
  });
  console.log(`Added ${account.name} with up to ${account.dailyLimit} leads a day.`);
}

async function showAccounts() {
  const team = await accountsToday(await registry.list(), usageOf);
  if (!team.length) {
    console.log("No accounts yet. Add one with the add command.");
  }
  for (const { account, left, restUntil } of team) {
    const state = restUntil ? `rests until ${restUntil}` : `${left} of ${account.dailyLimit} left today`;
    console.log(`${account.id}  ${account.name}: ${state}`);
  }
  return team;
}

function printEstimate(plan, team) {
  const { left, perDay, minimumDays, accountsForOneDay } = estimate(plan, team);
  const finished = plan.chunks.filter((chunk) => chunk.done).length;
  console.log(`${plan.total} people, ${finished} of ${plan.chunks.length} parts finished, ${left} results left.`);
  if (left) {
    console.log(
      minimumDays
        ? `${team.length} account(s) read up to ${perDay} a day, so this takes at least ${minimumDays} day(s).`
        : "There are no accounts to read them.",
    );
    console.log(
      `To read it all in one day you need about ${accountsForOneDay} unused account(s) at ${MAX_DAILY_LIMIT} a day.`,
    );
  }
}

async function preview(values) {
  const store = await openSearchStore(
    OUTPUT_DIRECTORY,
    salesNavSearchQueryFromUrl(required(values, "url")),
  );
  const team = await showAccounts();
  const plan = await store.plan();
  if (plan) {
    printEstimate(plan, team);
  } else {
    console.log("This search was not split yet. The first run checks its size.");
  }
}

async function run(values) {
  const searchUrl = required(values, "url");
  const maxLeads = values.max ? numberOption("max", values.max, PAGE_SIZE, 1_000_000) : Infinity;
  const parallel = numberOption("parallel", values.parallel, 1, 50);
  const delay = numberOption("delay", values.delay, 5, 3600);
  const store = await openSearchStore(OUTPUT_DIRECTORY, salesNavSearchQueryFromUrl(searchUrl));
  const accounts = await registry.list();
  if (!accounts.length) {
    throw new Error("No accounts yet. Add one with the add command.");
  }

  const endRun = await holdRun(OUTPUT_DIRECTORY);
  const startedAt = Date.now();
  try {
    const result = await runTeam({
      accounts,
      usageOf,
      store,
      searchUrl,
      parallel,
      maxLeads,
      log: (message) => console.log(message),
      openSession: async (account, use) => {
        const usage = await usageOf(account);
        await captureGoLoginSalesNavSession({
          goLoginProfileId: account.id,
          searchUrl,
          onProgress: ({ event }) => console.log(`${account.name}: ${event}`),
          whileOpen: ({ session, page }) =>
            use({
              session,
              readPage: createPageReader({
                session,
                searchUrl,
                delayMs: delay * 1000,
                fetchImpl: browserFetch(page),
                onRequest: () => usage.add({ requests: 1 }),
              }),
            }),
        });
      },
    });

    if (!result.accountsReady) {
      console.log("No account can read more today.");
    }
    if (result.plan) {
      printEstimate(result.plan, await accountsToday(accounts, usageOf));
    }
    const { file, leads } = await store.exportCsv();
    const seconds = Math.round((Date.now() - startedAt) / 1000);
    console.log(`Read ${result.read} leads in ${seconds}s. ${leads.length} unique leads in ${file}`);
    if (result.failures.length) {
      process.exitCode = 1;
    }
  } finally {
    await endRun();
  }
}

const COMMANDS = {
  profiles: showProfiles,
  add: addAccount,
  remove: async (values) => {
    const removed = await registry.remove(required(values, "profile"));
    console.log(removed ? "Removed. Its unfinished part goes to another account." : "There is no such account.");
  },
  accounts: showAccounts,
  preview,
  run,
};

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      profile: { type: "string" },
      "owner-agreed": { type: "boolean", default: false },
      "daily-limit": { type: "string", default: String(MAX_DAILY_LIMIT) },
      url: { type: "string" },
      max: { type: "string" },
      parallel: { type: "string", default: "3" },
      delay: { type: "string", default: "10" },
    },
  });
  const command = Object.hasOwn(COMMANDS, positionals[0] || "") ? COMMANDS[positionals[0]] : null;
  if (!command) {
    throw new Error(`Use one of: ${Object.keys(COMMANDS).join(", ")}`);
  }
  await command(values);
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
