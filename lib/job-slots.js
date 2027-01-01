import { optionalEnv } from "./env.js";

const DEFAULT_PARALLEL_JOBS = 3;
const MAX_PARALLEL_JOBS = 10;
const LOCK_CHECK_MS = 5000;

/** How many jobs one worker runs at the same time. 1 runs them one by one. */
export function parallelJobLimit() {
  const limit = Math.floor(Number(optionalEnv("MAX_PARALLEL_JOBS", DEFAULT_PARALLEL_JOBS)));
  return limit >= 1 ? Math.min(limit, MAX_PARALLEL_JOBS) : DEFAULT_PARALLEL_JOBS;
}

// LinkedIn accounts in use. Two jobs on one account would double its activity, and a
// follower job changes the profile while it runs, so an account serves one job at a time.
const heldByJob = new Map(); // job id -> keys, for the jobs of this worker
const heldElsewhere = new Map(); // queue -> keys, for running jobs of another worker

export function senderKey(accountId) {
  return `sender:${accountId}`;
}

/** The accounts a job is known to need. A random sender is only known once it is chosen. */
export function accountKeys(job, { includeSelected = false } = {}) {
  const keys = [];

  if (job.senderChoice && job.senderChoice !== "random") {
    keys.push(senderKey(job.senderChoice));
  }
  if (includeSelected && job.selectedAccountId) {
    keys.push(senderKey(job.selectedAccountId));
  }
  if (job.goLoginProfile?.id) {
    keys.push(`gologin:${job.goLoginProfile.id}`);
  }

  return keys;
}

export function isHeldHere(jobId) {
  return heldByJob.has(jobId);
}

export function areFree(keys, jobId = null) {
  const others = [...heldByJob].filter(([id]) => id !== jobId).map(([, held]) => held);
  return ![...others, ...heldElsewhere.values()].some((held) => keys.some((key) => held.has(key)));
}

/** Holds the accounts for a job, next to the ones it already has. */
export function hold(jobId, keys) {
  heldByJob.set(jobId, new Set([...(heldByJob.get(jobId) || []), ...keys]));
}

export function release(jobId) {
  heldByJob.delete(jobId);
}

/** Records the accounts of running jobs that this worker did not start. */
export function setHeldElsewhere(queue, jobs) {
  heldElsewhere.set(
    queue,
    new Set(jobs.flatMap((job) => accountKeys(job, { includeSelected: true }))),
  );
}

let warnedAboutIndex = false;

/** Says once why jobs still run one by one, when the database has the old rule. */
export function warnSingleJobRule() {
  if (!warnedAboutIndex) {
    warnedAboutIndex = true;
    console.warn(
      "[worker] The database still allows only one running job per queue. Run supabase/migrations/20270103000000_parallel_jobs.sql to run several at once.",
    );
  }
}

const lockTails = new Map();

/**
 * Waits for its turn and returns a function that ends it. onWait runs now and then
 * while waiting; when it throws, the turn is given up.
 */
export async function acquireLock(name, { onWait = null, checkMs = LOCK_CHECK_MS } = {}) {
  let unlock;
  const turn = new Promise((resolve) => {
    unlock = resolve;
  });
  const previous = lockTails.get(name) || Promise.resolve();
  const tail = previous.then(() => turn);
  lockTails.set(name, tail);
  tail.then(() => {
    if (lockTails.get(name) === tail) {
      lockTails.delete(name);
    }
  });

  let ready = false;
  const isReady = previous.then(() => {
    ready = true;
  });

  try {
    await Promise.race([isReady, Promise.resolve().then(() => {})]);
    while (!ready) {
      await onWait?.();
      let timer;
      await Promise.race([
        isReady,
        new Promise((resolve) => {
          timer = setTimeout(resolve, checkMs);
        }),
      ]);
      clearTimeout(timer);
    }
  } catch (error) {
    unlock();
    throw error;
  }

  return unlock;
}

export async function withLock(name, action, options) {
  const unlock = await acquireLock(name, options);

  try {
    return await action();
  } finally {
    unlock();
  }
}

/** GoLogin plans limit how many cloud browsers may be open, so jobs open one at a time. */
export function withGoLoginBrowser(action, options) {
  return withLock("gologin-browser", action, options);
}
