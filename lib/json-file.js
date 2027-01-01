import { readFile, rename, writeFile } from "node:fs/promises";

const LOCKED = new Set(["EBUSY", "EPERM", "EACCES"]);

export function isLocked(error) {
  return LOCKED.has(error?.code);
}

export async function readJson(file, fallback) {
  try {
    return JSON.parse(await readFile(file, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") {
      return fallback;
    }
    throw new Error(`Could not read ${file}: ${error.message}`, { cause: error });
  }
}

/** Replaces the file in one step, so a reader never sees half of it. */
export async function writeJson(file, value) {
  const temporary = `${file}.${process.pid}.tmp`;
  await writeFile(temporary, JSON.stringify(value, null, 2), "utf8");

  for (let attempt = 1; ; attempt += 1) {
    try {
      await rename(temporary, file);
      return;
    } catch (error) {
      // Windows refuses while another process, such as the web app, reads the file.
      if (!isLocked(error) || attempt === 10) {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, attempt * 20));
    }
  }
}
