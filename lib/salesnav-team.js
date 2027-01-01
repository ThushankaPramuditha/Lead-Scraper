import { MAX_DAILY_LIMIT } from "./salesnav-accounts.js";
import {
  PAGE_SIZE,
  SalesNavStopError,
  planSearch,
  scrapeSalesNavPages,
} from "./salesnav-direct.js";

// One warning can be bad luck. Two in one run mean LinkedIn is noticing.
const WARNINGS_BEFORE_ALL_STOP = 2;

/** LinkedIn pushed back, either on a request or while the browser was opening. */
function isWarning(error) {
  return error instanceof SalesNavStopError
    ? error.cooldown
    : /\/checkpoint|\/authwall/.test(String(error?.message));
}

/** Each account with what it may still read today. */
export async function accountsToday(accounts, usageOf) {
  return Promise.all(
    accounts.map(async (account) => {
      const usage = await usageOf(account);
      const today = await usage.today();
      return {
        account,
        usage,
        restUntil: today.restUntil,
        left: today.restUntil ? 0 : Math.max(0, account.dailyLimit - today.leads),
      };
    }),
  );
}

/**
 * The next part for an account: first the one it already started, then the largest free
 * part it can finish today, then the largest free part. One account reads a whole part,
 * because LinkedIn can order the same search differently for another account.
 */
export function choosePart(plan, accountId, left, knownIds) {
  const open = plan.chunks.filter((chunk) => !chunk.done);
  const own = open.find((chunk) => chunk.account === accountId);
  if (own) {
    return own;
  }
  const free = open
    .filter((chunk) => !chunk.account || !knownIds.has(chunk.account))
    .sort((first, second) => second.total - first.total);
  return free.find((chunk) => chunk.total <= left) || free[0] || null;
}

/**
 * Shares one search between all accounts that can read today.
 *
 * `openSession(account, use)` opens the account's browser and calls
 * use({ readPage, session }). At most `parallel` browsers are open at once.
 */
export async function runTeam({
  accounts,
  usageOf,
  store,
  searchUrl,
  openSession,
  parallel = 3,
  maxLeads = Infinity,
  log = () => {},
}) {
  const knownIds = new Set(accounts.map((account) => account.id));
  const ready = (await accountsToday(accounts, usageOf))
    .filter(({ left }) => left >= PAGE_SIZE)
    .sort((first, second) => second.left - first.left);
  const failures = [];
  let plan = await store.plan();
  let reserved = 0;
  let read = 0;
  let warnings = 0;

  const allStopped = () => warnings >= WARNINGS_BEFORE_ALL_STOP;

  async function runAccount(member) {
    const { account, usage } = member;
    const name = account.name || account.id;
    let part = null;

    // Runs without a pause in between, so two accounts cannot take the same part.
    const takePart = () => {
      if (allStopped() || member.left < PAGE_SIZE || maxLeads - reserved < PAGE_SIZE) {
        return null;
      }
      const next = choosePart(plan, account.id, member.left, knownIds);
      if (next && next.account !== account.id) {
        // Another account's order does not fit this one; duplicates are removed later.
        Object.assign(next, { account: account.id, nextStart: 0 });
      }
      return next;
    };

    try {
      if (plan) {
        part = takePart();
        if (!part) {
          return;
        }
      }

      await openSession(account, async ({ readPage, session }) => {
        if (!plan) {
          log(`${name}: checking the size of the search, and splitting it if it is too big`);
          const made = await planSearch({
            session,
            searchUrl,
            readPage: async (query, start) => {
              // These pages show people too, so they count towards the daily limit.
              member.left -= PAGE_SIZE;
              await usage.add({ leads: PAGE_SIZE });
              return readPage(query, start);
            },
          });
          await store.savePlan(made);
          plan = made;
          log(`${plan.total} people in ${plan.chunks.length} part(s), ${plan.requests} requests`);
          planned();
          part = takePart();
        }

        for (; part; part = takePart()) {
          const current = part;
          const number = plan.chunks.indexOf(current) + 1;
          log(`${name}: part ${number} from result ${current.nextStart} of ${current.total}`);
          await scrapeSalesNavPages({
            readPage,
            searchUrl: current.url,
            start: current.nextStart,
            maxLeads: Infinity,
            mayReadPage: () => {
              if (allStopped() || member.left < PAGE_SIZE || maxLeads - reserved < PAGE_SIZE) {
                return false;
              }
              member.left -= PAGE_SIZE;
              reserved += PAGE_SIZE;
              return true;
            },
            onPage: async (page) => {
              await usage.add({ leads: page.leads.length });
              await store.savePage(plan, current, page);
              read += page.leads.length;
              log(`${name}: part ${number}, ${Math.min(page.nextStart, page.total)} of ${page.total}`);
            },
          });
        }
      });
    } catch (error) {
      failures.push({ account, message: error.message });
      log(`${name}: stopped. ${error.message}`);
      if (isWarning(error)) {
        warnings += 1;
        log(`${name}: rests until ${await usage.rest(error.message)}`);
        if (allStopped()) {
          log("LinkedIn warned more than one account, so all accounts stop.");
        }
      }
    } finally {
      if (part && !part.done && part.nextStart === 0) {
        // Nothing was read, so another account may take it.
        delete part.account;
      }
    }
  }

  let planned;
  const planReady = new Promise((resolve) => {
    planned = resolve;
  });
  const queue = [...ready];
  const drain = async () => {
    while (queue.length && !allStopped()) {
      await runAccount(queue.shift());
    }
  };
  const slots = [];

  if (!plan && queue.length) {
    const first = runAccount(queue.shift());
    await Promise.race([planReady, first]);
    // Without a plan the others have nothing to share. They must not all retry it either.
    slots.push(plan ? first.then(drain) : first);
  }
  if (plan) {
    while (slots.length < parallel) {
      slots.push(drain());
    }
  }
  await Promise.all(slots);

  return { plan, read, failures, stoppedAll: allStopped(), accountsReady: ready.length };
}

/**
 * How long a search still takes with these accounts. Two accounts cannot share a part,
 * so the largest part also sets a minimum.
 */
export function estimate(plan, team, fullLimit = MAX_DAILY_LIMIT) {
  const parts = plan.chunks
    .filter((chunk) => !chunk.done)
    .map((chunk) => Math.max(0, chunk.total - chunk.nextStart))
    .sort((first, second) => second - first);
  const left = parts.reduce((sum, size) => sum + size, 0);
  const limits = team.map(({ account }) => account.dailyLimit);
  const perDay = limits.reduce((sum, limit) => sum + limit, 0);

  // Puts each part with the first account that still has room for it.
  const rooms = [];
  for (const size of parts) {
    const index = rooms.findIndex((room) => room >= size);
    if (index >= 0) {
      rooms[index] -= size;
    } else {
      rooms.push(fullLimit - size);
    }
  }

  return {
    left,
    perDay,
    minimumDays: perDay
      ? Math.max(Math.ceil(left / perDay), Math.ceil((parts[0] || 0) / Math.max(...limits)))
      : null,
    accountsForOneDay: rooms.length,
  };
}
