"use client";

function formatWhen(value) {
  return new Date(value).toLocaleString([], {
    weekday: "short",
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function describeLastRun({ lastJob, lastRunAt, lastError }) {
  if (lastError) {
    return { text: `Could not start: ${lastError}`, failed: true };
  }

  if (!lastRunAt) {
    return { text: "Has not run yet" };
  }

  const when = formatWhen(lastRunAt);

  if (!lastJob) {
    return { text: `Last run ${when}` };
  }

  if (lastJob.status === "completed") {
    const count = lastJob.savedCount;
    return { text: `Last run ${when}: ${count} new ${count === 1 ? "lead" : "leads"}` };
  }

  if (lastJob.status === "failed") {
    return { text: `Last run ${when} failed: ${lastJob.errorMessage || "unknown error"}`, failed: true };
  }

  return {
    text: `Last run ${when}: ${lastJob.status === "cancelled" ? "stopped" : "in progress"}`,
  };
}

export default function WeeklySearches({ items, busyId, onAction }) {
  if (!items.length) {
    return null;
  }

  return (
    <section className="surface surface--weekly">
      <div className="surface__header">
        <div>
          <h2>Weekly Searches</h2>
          <p>Each run saves only people the product does not have yet.</p>
        </div>
        <span className="ghost-pill">{items.filter((item) => item.enabled).length} active</span>
      </div>
      <ul className="weekly-list">
        {items.map((item) => {
          const lastRun = describeLastRun(item);
          const name = item.productName || "Untitled search";
          const button = (action, label, ariaLabel, extra = "") => (
            <button
              aria-label={`${ariaLabel}: ${name}`}
              className={`ui-button ui-button--secondary${extra}`}
              disabled={busyId === item.id}
              onClick={() => onAction(item, action)}
              type="button"
            >
              {label}
            </button>
          );

          return (
            <li key={item.id}>
              <div className="weekly-list__copy">
                <strong>{name}</strong>
                <span>
                  {item.enabled ? `Next run ${formatWhen(item.nextRunAt)}` : "Paused"}
                  {item.doNotFunnel ? " · DO NOT FUNNEL" : ""}
                  {" · "}
                  <a href={item.searchUrl} rel="noreferrer" target="_blank">
                    Open search
                  </a>
                </span>
                <span className={lastRun.failed ? "weekly-list__failed" : undefined}>
                  {lastRun.text}
                </span>
              </div>
              <div className="weekly-list__actions">
                {item.enabled ? button("run-now", "Run now", "Run now") : null}
                {item.enabled
                  ? button("pause", "Pause", "Pause")
                  : button("resume", "Resume", "Resume")}
                {button("delete", "Remove", "Remove", " ui-button--danger")}
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
