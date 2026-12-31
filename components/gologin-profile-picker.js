"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { filterGoLoginProfiles } from "../lib/gologin-profile-search.js";

const VISIBLE_LIMIT = 50;

function profileInitial(profile) {
  return (
    String(profile?.name || "G")
      .replace(/^\[[^\]]*\]\s*/, "")
      .charAt(0)
      .toUpperCase() || "G"
  );
}

function profileDetails(profile) {
  return [profile.osLabel, profile.notes].filter(Boolean).join(" · ") || "No notes";
}

export default function GoLoginProfilePicker({
  disabled = false,
  hint,
  onChange,
  placeholder = "Select a GoLogin profile",
  profiles,
  value,
}) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const rootRef = useRef(null);
  const triggerRef = useRef(null);
  const selected = useMemo(
    () => profiles.find((profile) => profile.id === value) || null,
    [profiles, value],
  );
  const matches = useMemo(() => filterGoLoginProfiles(profiles, search), [profiles, search]);

  useEffect(() => {
    if (!open) return undefined;

    function handlePointerDown(event) {
      if (!rootRef.current?.contains(event.target)) setOpen(false);
    }

    document.addEventListener("pointerdown", handlePointerDown);
    return () => document.removeEventListener("pointerdown", handlePointerDown);
  }, [open]);

  function choose(profile) {
    onChange(profile.id);
    setOpen(false);
    triggerRef.current?.focus();
  }

  function handleKeyDown(event) {
    if (event.key === "Escape" && open) {
      event.preventDefault();
      setOpen(false);
      triggerRef.current?.focus();
    }
  }

  function handleSearchKeyDown(event) {
    if (event.key !== "Enter") return;
    // The picker sits inside the job form, so Enter must not queue the job.
    event.preventDefault();
    if (matches.length === 1) choose(matches[0]);
  }

  return (
    <div className="sender-picker" onKeyDown={handleKeyDown} ref={rootRef}>
      <button
        aria-expanded={open}
        aria-label={selected ? `GoLogin profile: ${selected.name}` : "Select GoLogin profile"}
        className={`sender-picker__trigger${open ? " is-open" : ""}`}
        disabled={disabled}
        onClick={() => {
          setSearch("");
          setOpen(!open);
        }}
        ref={triggerRef}
        type="button"
      >
        <span className="sender-picker__value">
          <span className="sender-avatar sender-avatar--gologin">{profileInitial(selected)}</span>
          <span className="sender-picker__copy">
            <strong>{selected?.name || placeholder}</strong>
            <small>{selected ? profileDetails(selected) : hint}</small>
          </span>
        </span>
        <span aria-hidden="true" className="sender-picker__chevron">
          {open ? "▲" : "▼"}
        </span>
      </button>

      {open ? (
        <div className="sender-picker__menu sender-picker__menu--searchable">
          <div className="sender-picker__search">
            <input
              aria-label="Search GoLogin profiles"
              autoFocus
              onChange={(event) => setSearch(event.target.value)}
              onKeyDown={handleSearchKeyDown}
              placeholder="Search profiles..."
              type="text"
              value={search}
            />
          </div>
          <div className="sender-picker__scroll">
            {matches.slice(0, VISIBLE_LIMIT).map((profile) => (
              <button
                className={`sender-option${profile.id === value ? " is-selected" : ""}`}
                key={profile.id}
                onClick={() => choose(profile)}
                type="button"
              >
                <span className="sender-avatar sender-avatar--gologin">
                  {profileInitial(profile)}
                </span>
                <span className="sender-picker__copy">
                  <strong>{profile.name}</strong>
                  <small>{profileDetails(profile)}</small>
                </span>
              </button>
            ))}
            {!matches.length ? (
              <div className="sender-option sender-option--empty">
                <span className="sender-picker__copy">
                  <strong>No matching profiles</strong>
                  <small>Try a different search term.</small>
                </span>
              </div>
            ) : null}
          </div>
          {matches.length > VISIBLE_LIMIT ? (
            <div className="sender-picker__footnote">
              Showing {VISIBLE_LIMIT} of {matches.length} matches. Type to narrow the list.
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
