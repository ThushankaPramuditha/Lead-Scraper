import { rm } from "node:fs/promises";

import { captureGoLoginSalesNavSession } from "./gologin-salesnav.js";
import { salesNavSearchQueryFromUrl } from "./salesnav-chunker.js";
import { holdRun, openSearchStore, openUsage, searchKey } from "./salesnav-direct-store.js";
import { browserFetch, createPageReader } from "./salesnav-direct.js";
import { openRuns, runState } from "./salesnav-runs.js";
import { runTeam } from "./salesnav-team.js";

function outcome(result, stopped) {
  if (result.plan?.chunks.every((chunk) => chunk.done)) {
    return { status: "finished", message: null };
  }
  if (result.stoppedAll) {
    return { status: "failed", message: "LinkedIn warned two accounts, so the run stopped." };
  }
  if (stopped) {
    return { status: "stopped", message: null };
  }
  if (result.failures.length) {
    const [{ account, message }] = result.failures;
    return { status: "failed", message: `${account.name || account.id}: ${message}` };
  }
  return { status: "paused", message: "The daily limits or the maximum for this run were reached." };
}

/** Runs one search with all accounts and keeps its record up to date for the page. */
export async function runSearch({
  directory,
  searchUrl,
  accounts,
  parallel,
  maxLeads,
  delayMs,
  log,
  capture = captureGoLoginSalesNavSession,
}) {
  const query = salesNavSearchQueryFromUrl(searchUrl);
  const key = searchKey(query);
  const runs = openRuns(directory);
  // Before the record is touched: it may belong to a run that is still going.
  const endRun = await holdRun(directory);

  try {
    const saved = await runs.get(key);
    const fromPage = runState(saved) === "starting";
    if (!fromPage) {
      await rm(runs.logFileOf(key), { force: true });
    }
    const record = {
      key,
      name: "Untitled search",
      createdAt: new Date().toISOString(),
      ...saved,
      searchUrl,
      run: {
        ...(fromPage ? saved.run : { startedAt: new Date().toISOString() }),
        status: "running",
        pid: process.pid,
      },
    };
    await runs.save(key, record);
    const finish = (end, uniqueLeads = record.uniqueLeads) =>
      runs.save(key, {
        ...record,
        uniqueLeads,
        run: { ...record.run, ...end, pid: null, finishedAt: new Date().toISOString() },
      });
    const shouldStop = () => runs.stopRequested(key, record.run.startedAt);
    const startedAt = Date.now();

    try {
      const store = await openSearchStore(directory, query);
      const usageOf = (account) => openUsage(directory, account.id);
      const result = await runTeam({
        accounts,
        usageOf,
        store,
        searchUrl,
        parallel,
        maxLeads,
        shouldStop,
        log,
        openSession: async (account, use) => {
          const usage = await usageOf(account);
          await capture({
            goLoginProfileId: account.id,
            searchUrl,
            onProgress: ({ event }) => log(`${account.name}: ${event.replaceAll("_", " ")}`),
            whileOpen: ({ session, page }) =>
              use({
                session,
                readPage: createPageReader({
                  session,
                  searchUrl,
                  delayMs,
                  fetchImpl: browserFetch(page),
                  onRequest: () => usage.add({ requests: 1 }),
                }),
              }),
          });
        },
      });
      const { file, leads } = await store.exportCsv();
      await finish(outcome(result, shouldStop()), leads.length);
      return { result, file, leads, seconds: Math.round((Date.now() - startedAt) / 1000) };
    } catch (error) {
      await finish({ status: "failed", message: error.message });
      throw error;
    }
  } finally {
    await endRun();
  }
}
