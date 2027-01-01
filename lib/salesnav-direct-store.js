import { createHash } from "node:crypto";
import { appendFile, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import { withLock } from "./job-slots.js";

const COOLDOWN_MS = 24 * 60 * 60 * 1000;

async function readJson(file, fallback) {
  try {
    return JSON.parse(await readFile(file, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") {
      return fallback;
    }
    // Starting over on a damaged file would forget the daily limit.
    throw new Error(`Could not read ${file}: ${error.message}`, { cause: error });
  }
}

async function writeJson(file, value) {
  await writeFile(`${file}.tmp`, JSON.stringify(value, null, 2), "utf8");
  await rename(`${file}.tmp`, file);
}

function localDay(now) {
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
}

/** How much each GoLogin profile has read today, and whether it has to rest. */
export async function openUsage(directory, profileId, { now = () => new Date() } = {}) {
  await mkdir(directory, { recursive: true });
  const file = path.join(directory, "usage.json");

  async function read() {
    const all = await readJson(file, {});
    const saved = all[profileId] || {};
    const today = localDay(now());
    const entry = {
      day: today,
      leads: saved.day === today ? saved.leads : 0,
      requests: saved.day === today ? saved.requests || 0 : 0,
      restUntil: saved.restUntil || null,
      reason: saved.reason || null,
    };
    return { all, entry };
  }

  return {
    async today() {
      const { entry } = await read();
      const resting = entry.restUntil && new Date(entry.restUntil) > now();
      return { leads: entry.leads, requests: entry.requests, restUntil: resting ? entry.restUntil : null, reason: entry.reason };
    },
    // Accounts share this file, so changes wait for each other.
    add({ leads = 0, requests = 0 }) {
      return withLock(file, async () => {
        const { all, entry } = await read();
        await writeJson(file, {
          ...all,
          [profileId]: {
            ...entry,
            leads: entry.leads + leads,
            requests: entry.requests + requests,
          },
        });
      });
    },
    rest(reason) {
      return withLock(file, async () => {
        const { all, entry } = await read();
        const restUntil = new Date(now().getTime() + COOLDOWN_MS).toISOString();
        await writeJson(file, { ...all, [profileId]: { ...entry, restUntil, reason } });
        return restUntil;
      });
    },
  };
}

/**
 * Removes what people add to their name: emojis, "(he/him)" or a nickname in brackets,
 * and titles after a comma. A name that would end up empty stays as it was.
 */
export function cleanName(name) {
  if (!name) {
    return name;
  }
  const cleaned = name
    .normalize("NFC")
    .replace(/[`´]/g, "'")
    .replace(/\([^)]*\)?|\[[^\]]*\]?/g, " ")
    .replace(/,.*$/s, "")
    .replace(/[\p{S}\p{Extended_Pictographic}\uFE0F]/gu, (character) =>
      /\d/.test(character) ? character : " ",
    )
    // The joiner inside emojis is left over now; inside words some languages need it.
    .replace(/(?<![\p{L}\p{M}])\u200D|\u200D(?![\p{L}\p{M}])/gu, "")
    .replace(/\s+/g, " ")
    .trim();
  return /\p{L}/u.test(cleaned) ? cleaned : name;
}

function withCleanNames(lead) {
  const firstName = cleanName(lead.firstName);
  const lastName = cleanName(lead.lastName);
  return {
    ...lead,
    fullName: [firstName, lastName].filter(Boolean).join(" ") || cleanName(lead.fullName),
    firstName,
    lastName,
  };
}

function csvCell(value) {
  let text = value === null || value === undefined ? "" : String(value);
  // Names and bios come from strangers; a spreadsheet must not run them as formulas.
  if (/^[=+\-@\t\r]/.test(text)) {
    text = `'${text}`;
  }
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

export function toCsv(leads) {
  if (!leads.length) {
    return "";
  }
  const columns = Object.keys(leads[0]);
  const rows = leads.map((lead) => columns.map((column) => csvCell(lead[column])).join(","));
  return `\uFEFF${[columns.join(","), ...rows].join("\r\n")}\r\n`;
}

/** The saved leads and position of one search, so a later run can continue it. */
export async function openSearchStore(directory, query, { writeCsv = writeFile } = {}) {
  await mkdir(directory, { recursive: true });
  const name = createHash("sha256").update(query).digest("hex").slice(0, 12);
  const leadsFile = path.join(directory, `${name}.ndjson`);
  const progressFile = path.join(directory, `${name}.progress.json`);
  const csvFile = path.join(directory, `${name}.csv`);

  async function leads() {
    let text = "";
    try {
      text = await readFile(leadsFile, "utf8");
    } catch (error) {
      if (error.code !== "ENOENT") {
        throw error;
      }
    }
    const unique = new Map();
    for (const line of text.split("\n").filter(Boolean)) {
      const lead = JSON.parse(line);
      unique.set(lead.profileId || line, lead);
    }
    return [...unique.values()];
  }

  return {
    csvFile,
    leads,
    /** The parts of the search and how far each was read, or null before planning. */
    async plan() {
      const saved = await readJson(progressFile, null);
      return Array.isArray(saved?.chunks) ? saved : null;
    },
    savePlan: (plan) => writeJson(progressFile, plan),
    savePage(plan, chunk, page) {
      return withLock(progressFile, async () => {
        // Leads first: a crash in between repeats a page, which is de-duplicated.
        if (page.leads.length) {
          const lines = page.leads.map((lead) => `${JSON.stringify(lead)}\n`).join("");
          await appendFile(leadsFile, lines, "utf8");
        }
        Object.assign(chunk, { nextStart: page.nextStart, total: page.total, done: page.done });
        await writeJson(progressFile, plan);
      });
    },
    /** The CSV has clean names; the .ndjson file keeps them as LinkedIn sent them. */
    async exportCsv() {
      const all = (await leads()).map(withCleanNames);
      let file = csvFile;
      try {
        await writeCsv(file, toCsv(all), "utf8");
      } catch (error) {
        if (!["EBUSY", "EPERM", "EACCES"].includes(error.code)) {
          throw error;
        }
        // Excel locks a file that is open, so write a second one next to it.
        file = path.join(directory, `${name}-new.csv`);
        await writeCsv(file, toCsv(all), "utf8");
      }
      return { file, leads: all };
    },
  };
}

function isRunning(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

/** Two runs at once would overwrite each other's progress and double the daily use. */
export async function holdRun(directory) {
  await mkdir(directory, { recursive: true });
  const file = path.join(directory, "run.lock");

  for (let attempt = 1; ; attempt += 1) {
    try {
      await writeFile(file, String(process.pid), { flag: "wx" });
      return () => rm(file, { force: true });
    } catch (error) {
      if (error.code !== "EEXIST") {
        throw error;
      }
      const pid = Number(await readFile(file, "utf8").catch(() => ""));
      if (attempt > 1 || (pid && isRunning(pid))) {
        throw new Error(`Another scrape is already running (process ${pid || "unknown"}).`);
      }
      // Left over from a run that crashed.
      await rm(file, { force: true });
    }
  }
}
