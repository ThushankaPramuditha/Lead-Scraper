"use client";

/** The running jobs in the overview, each with its own Stop button. */
export default function ActiveJobs({ jobs, emptyText, stoppingJobId, onStop, nameOf, detailOf, logoOf }) {
  if (!jobs.length) {
    return (
      <div className="active-panel">
        <div className="active-panel__top">
          <span className="active-panel__label">Active Jobs</span>
          <span className="status-badge status-badge--idle">Idle</span>
        </div>
        <strong>Nothing running</strong>
        <p>{emptyText}</p>
      </div>
    );
  }

  return jobs.map((job) => {
    const name = nameOf(job) || "Unnamed job";
    const logo = logoOf?.(job);

    return (
      <div className="active-panel" key={job.id}>
        <div className="active-panel__top">
          <span className="active-panel__label">Active Job</span>
          <div className="active-panel__actions">
            <span className="status-badge status-badge--running">Running</span>
            <button
              aria-label={`Stop ${name}`}
              className="ui-button ui-button--secondary ui-button--danger"
              disabled={stoppingJobId === job.id}
              onClick={() => onStop(job.id)}
              type="button"
            >
              {stoppingJobId === job.id ? "Stopping..." : "Stop"}
            </button>
          </div>
        </div>
        <div className="active-panel__company">
          {logo ? (
            <img alt="" className="company-card__logo company-card__logo--xs" src={logo} />
          ) : null}
          <strong>{name}</strong>
        </div>
        <p>{detailOf(job)}</p>
        {job.listId ? <span className="detail-text">Heyreach list ID: {job.listId}</span> : null}
      </div>
    );
  });
}
