import { optionalEnv } from "./env.js";

// Developers share the live database, so a job queued from a developer's PC is
// normally run by the live worker. In local test mode product jobs get a status
// the live worker does not look for, and the local worker takes only those.
export const LOCAL_PENDING_STATUS = "local_pending";
const SHARED_PENDING_STATUSES = ["pending", "queued", "chunk_pending"];

export function isLocalTestMode() {
  return optionalEnv("LOCAL_TEST_MODE", "").toLowerCase() === "true";
}

/** Statuses this process may claim. */
export function claimableStatuses() {
  return isLocalTestMode() ? [LOCAL_PENDING_STATUS] : SHARED_PENDING_STATUSES;
}

export function initialJobStatus({ chunkSalesNav = false } = {}) {
  if (isLocalTestMode()) {
    return LOCAL_PENDING_STATUS;
  }

  return chunkSalesNav === true ? "chunk_pending" : "pending";
}

export function isWaitingJobStatus(status) {
  return status === LOCAL_PENDING_STATUS || SHARED_PENDING_STATUSES.includes(status);
}
