// No server code here: the follower screen uses these checks too.

/**
 * True when this job added a position that may still be on the LinkedIn profile.
 * A company changed by hand is meant to stay, so it never counts.
 */
export function positionNeedsRevert(stepCounts) {
  return (
    stepCounts?.position?.status === "completed" &&
    stepCounts.position.manual !== true &&
    stepCounts.cleanup?.status !== "completed"
  );
}

/** Asks the worker to take the position off the profile of a job that has ended. */
export function requestPositionRevert(stepCounts) {
  return positionNeedsRevert(stepCounts)
    ? { ...stepCounts, cleanup: { ...stepCounts.cleanup, status: "requested" } }
    : stepCounts;
}

/**
 * True when a run can skip profile setup: the position is still on the profile, or
 * it was removed but every Heyreach list is finished, so nothing needs it anymore.
 */
export function canSkipPositionSetup(stepCounts) {
  if (stepCounts?.position?.status !== "completed") {
    return false;
  }

  return (
    stepCounts.cleanup?.status !== "completed" ||
    (stepCounts.chunking?.status === "completed" && stepCounts.settle?.status === "completed")
  );
}
