import { mkdir, readFile, appendFile } from "node:fs/promises";
import path from "node:path";

const LOGS_DIR = path.join(process.cwd(), "logs", "jobs");

function asText(value) {
  if (value === null || value === undefined) {
    return null;
  }

  const normalized = String(value).trim();
  return normalized || null;
}

function normalizeLogEntry(jobId, entry = {}) {
  return {
    id: crypto.randomUUID(),
    jobId: String(jobId),
    createdAt: new Date().toISOString(),
    level: asText(entry.level) || "info",
    source: asText(entry.source) || "app",
    event: asText(entry.event) || "event",
    message: asText(entry.message) || "Log event",
    context: entry.context ?? {},
  };
}

// A log context can carry an object with circular references (SDK error events,
// for example). Drop the cycles rather than letting JSON.stringify throw and
// take the job down with it.
function safeStringify(row) {
  try {
    return JSON.stringify(row);
  } catch {
    const seen = new WeakSet();

    return JSON.stringify(row, (_key, value) => {
      if (value && typeof value === "object") {
        if (seen.has(value)) {
          return "[Circular]";
        }

        seen.add(value);
      }

      return value;
    });
  }
}

function logFilePath(jobId) {
  return path.join(LOGS_DIR, `${String(jobId)}.ndjson`);
}

async function ensureLogsDir() {
  await mkdir(LOGS_DIR, { recursive: true });
}

export async function appendJobLogs(jobId, entries) {
  if (!Array.isArray(entries) || !entries.length) {
    return [];
  }

  await ensureLogsDir();
  const rows = entries.map((entry) => normalizeLogEntry(jobId, entry));
  const serialized = rows.map((row) => safeStringify(row)).join("\n") + "\n";
  await appendFile(logFilePath(jobId), serialized, "utf8");
  return rows;
}

export async function appendJobLog(jobId, entry) {
  const inserted = await appendJobLogs(jobId, [entry]);
  return inserted[0] || null;
}

export async function listJobLogs(jobId, { limit = 1000 } = {}) {
  try {
    const raw = await readFile(logFilePath(jobId), "utf8");
    const rows = raw
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => JSON.parse(line));

    return rows.slice(-Math.max(1, Math.min(limit, 5000)));
  } catch (error) {
    if (error?.code === "ENOENT") {
      return [];
    }

    throw error;
  }
}

export function errorContext(error) {
  if (!(error instanceof Error)) {
    return {
      value: error,
    };
  }

  return {
    name: error.name,
    message: error.message,
    stack: error.stack || null,
    status: error.status ?? null,
    retryable: error.retryable ?? null,
    rawPayload: error.rawPayload ?? null,
  };
}
