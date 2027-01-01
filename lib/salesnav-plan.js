import { MAX_DAILY_LIMIT } from "./salesnav-limits.js";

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
