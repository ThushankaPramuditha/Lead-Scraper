import { spawn } from "node:child_process";
import { closeSync, openSync, statSync } from "node:fs";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";

import { optionalEnv } from "./env.js";
import { withLock } from "./job-slots.js";
import { readJson, writeJson } from "./json-file.js";
import { PAGE_SIZE } from "./salesnav-limits.js";
import { openAccounts } from "./salesnav-accounts.js";
import { salesNavSearchQueryFromUrl } from "./salesnav-chunker.js";
import { isRunning, openSearchStore, openUsage, searchKey } from "./salesnav-direct-store.js";
import { accountsToday, estimate } from "./salesnav-plan.js";

const START_TIMEOUT_MS = 60_000;
const LOG_LINES = 8;

/** A problem the person can fix; the routes show its message. */
export class RunRequestError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.name = "RunRequestError";
    this.status = status;
  }
}

export function dataDirectory() {
  return path.resolve(
    /* turbopackIgnore: true */ optionalEnv("SALESNAV_DATA_DIR", path.join("output", "salesnav-direct")),
  );
}

export function isSearchKey(value) {
  return /^[0-9a-f]{12}$/.test(String(value));
}

/** One record per search: its name, link and last run. */
export function openRuns(directory) {
  const fileOf = (key) => path.join(directory, `${key}.search.json`);
  const stopFileOf = (key) => path.join(directory, `${key}.stop`);
  const logFileOf = (key) => path.join(directory, `${key}.log`);

  return {
    logFileOf,
    get: (key) => readJson(fileOf(key), null),
    async save(key, record) {
      await mkdir(directory, { recursive: true });
      await writeJson(fileOf(key), record);
    },
    async list() {
      const files = await readdir(directory).catch((error) => {
        if (error.code === "ENOENT") {
          return [];
        }
        throw error;
      });
      const records = await Promise.all(
        files
          .filter((file) => file.endsWith(".search.json"))
          .map((file) => readJson(path.join(directory, file), null)),
      );
      return records
        .filter(Boolean)
        .sort((first, second) => second.createdAt.localeCompare(first.createdAt));
    },
    requestStop: (key) => writeFile(stopFileOf(key), "", "utf8"),
    /** Only a stop that was asked for after this run started counts. */
    stopRequested(key, startedAt) {
      try {
        return statSync(stopFileOf(key)).mtimeMs >= new Date(startedAt).getTime();
      } catch {
        return false;
      }
    },
    async lastLogLines(key) {
      const text = await readFile(logFileOf(key), "utf8").catch(() => "");
      return text.split(/\r?\n/).filter(Boolean).slice(-LOG_LINES);
    },
  };
}

/** The state of the last run. A process that is gone did not finish its own record. */
export function runState(record, { now = Date.now(), alive = isRunning } = {}) {
  const run = record?.run;
  if (!run) {
    return "new";
  }
  if (run.status === "starting") {
    return now - new Date(run.startedAt).getTime() < START_TIMEOUT_MS ? "starting" : "interrupted";
  }
  if (run.status === "running") {
    return alive(run.pid) ? "running" : "interrupted";
  }
  return run.status;
}

const isActive = (record) => ["starting", "running"].includes(runState(record));

export async function activeSearch(directory = dataDirectory()) {
  return (await openRuns(directory).list()).find(isActive) || null;
}

/** Everything the page shows. */
export async function overview(directory = dataDirectory()) {
  const runs = openRuns(directory);
  const team = await accountsToday(await openAccounts(directory).list(), (account) =>
    openUsage(directory, account.id),
  );
  const searches = await Promise.all(
    (await runs.list()).map(async (record) => {
      const store = await openSearchStore(directory, salesNavSearchQueryFromUrl(record.searchUrl));
      const plan = await store.plan();
      const state = runState(record);
      const size = plan?.chunks.reduce((sum, chunk) => sum + chunk.total, 0) || 0;
      const remaining = plan ? estimate(plan, team) : null;

      return {
        key: record.key,
        name: record.name,
        searchUrl: record.searchUrl,
        createdAt: record.createdAt,
        state,
        stopping:
          ["starting", "running"].includes(state) &&
          runs.stopRequested(record.key, record.run.startedAt),
        message: record.run?.message || null,
        startedAt: record.run?.startedAt || null,
        finishedAt: record.run?.finishedAt || null,
        uniqueLeads: record.uniqueLeads ?? null,
        log: await runs.lastLogLines(record.key),
        plan: plan && {
          people: plan.total,
          parts: plan.chunks.length,
          partsDone: plan.chunks.filter((chunk) => chunk.done).length,
          results: size,
          read: size - remaining.left,
          minimumDays: remaining.minimumDays,
          accountsForOneDay: remaining.accountsForOneDay,
        },
      };
    }),
  );

  return {
    accounts: team.map(({ account, left, restUntil }) => ({
      id: account.id,
      name: account.name,
      dailyLimit: account.dailyLimit,
      left,
      restUntil,
    })),
    searches,
  };
}

function launch({ record, maxLeads, parallel, logFile }) {
  const script = path.join(process.cwd(), "scripts", "scrape-salesnav-direct.mjs");
  const args = [script, "run", `--url=${record.searchUrl}`, `--parallel=${parallel}`];
  if (maxLeads) {
    args.push(`--max=${maxLeads}`);
  }
  const log = openSync(logFile, "w");
  try {
    // A process of its own, so a run goes on when the page or the request ends.
    const child = spawn(/* turbopackIgnore: true */ process.execPath, args, {
      cwd: process.cwd(),
      detached: true,
      stdio: ["ignore", log, log],
      windowsHide: true,
    });
    child.unref();
    return child;
  } finally {
    closeSync(log);
  }
}

function wholeNumber(value, name, min, max) {
  const number = Number(value);
  if (!Number.isInteger(number) || number < min || number > max) {
    throw new RunRequestError(`${name} must be a whole number from ${min} to ${max}`);
  }
  return number;
}

/** Starts a new search, or continues one that was started before (by `key`). */
export function startSearch(
  { key = null, searchUrl = "", name = "", maxLeads = null, parallel = 3, userEmail = null },
  { directory = dataDirectory(), start = launch } = {},
) {
  return withLock("salesnav-start", async () => {
    const runs = openRuns(directory);
    let record;

    if (key) {
      record = await runs.get(key);
      if (!record) {
        throw new RunRequestError("Search not found", 404);
      }
    } else {
      let query;
      try {
        query = salesNavSearchQueryFromUrl(searchUrl);
      } catch (error) {
        throw new RunRequestError(error.message);
      }
      // The same search again continues; it is not read twice.
      const existing = await runs.get(searchKey(query));
      record = {
        key: searchKey(query),
        createdAt: new Date().toISOString(),
        ...existing,
        searchUrl,
        name: name.trim().slice(0, 120) || existing?.name || "Untitled search",
      };
    }

    const max = maxLeads ? wholeNumber(maxLeads, "Maximum leads", PAGE_SIZE, 1_000_000) : null;
    const browsers = wholeNumber(parallel, "Browsers at once", 1, 50);

    if (await activeSearch(directory)) {
      throw new RunRequestError("Another search is running. Stop it or wait until it is done.", 409);
    }
    const plan = await (
      await openSearchStore(directory, salesNavSearchQueryFromUrl(record.searchUrl))
    ).plan();
    if (plan?.chunks.every((chunk) => chunk.done)) {
      throw new RunRequestError("This search is already finished. Download its leads below.", 409);
    }
    const team = await accountsToday(await openAccounts(directory).list(), (account) =>
      openUsage(directory, account.id),
    );
    if (!team.length) {
      throw new RunRequestError("Add an account first.");
    }
    if (!team.some(({ left }) => left >= PAGE_SIZE)) {
      throw new RunRequestError("No account can read more today. Try again tomorrow.", 409);
    }

    const startedAt = new Date().toISOString();
    await runs.save(record.key, {
      ...record,
      run: { status: "starting", startedAt, startedBy: userEmail },
    });
    const child = start({
      record,
      maxLeads: max,
      parallel: browsers,
      logFile: runs.logFileOf(record.key),
    });
    child?.on?.("error", (error) => {
      runs
        .save(record.key, {
          ...record,
          run: { status: "failed", startedAt, message: `Could not start: ${error.message}` },
        })
        .catch(() => {});
    });
    return record.key;
  });
}

export async function stopSearch(key, directory = dataDirectory()) {
  const runs = openRuns(directory);
  const record = await runs.get(key);
  if (!record) {
    throw new RunRequestError("Search not found", 404);
  }
  if (!isActive(record)) {
    throw new RunRequestError("This search is not running.", 409);
  }
  await runs.requestStop(key);
}
