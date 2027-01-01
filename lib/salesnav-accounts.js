import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";

export const MIN_DAILY_LIMIT = 25;
export const MAX_DAILY_LIMIT = 2500;

/** The LinkedIn accounts that share the work. Every run reads the list again. */
export function openAccounts(directory) {
  const file = path.join(directory, "accounts.json");

  async function list() {
    try {
      return JSON.parse(await readFile(file, "utf8"));
    } catch (error) {
      if (error.code === "ENOENT") {
        return [];
      }
      throw new Error(`Could not read ${file}: ${error.message}`, { cause: error });
    }
  }

  async function save(accounts) {
    await mkdir(directory, { recursive: true });
    await writeFile(`${file}.tmp`, JSON.stringify(accounts, null, 2), "utf8");
    await rename(`${file}.tmp`, file);
  }

  return {
    list,
    /** Adds an account, or changes the limit of one that is already there. */
    async add({ id, name, dailyLimit = MAX_DAILY_LIMIT, ownerAgreed }) {
      if (ownerAgreed !== true) {
        throw new Error(
          "The owner of the LinkedIn account must agree first, because LinkedIn can restrict it. Add --owner-agreed once they have.",
        );
      }
      if (!Number.isInteger(dailyLimit) || dailyLimit < MIN_DAILY_LIMIT || dailyLimit > MAX_DAILY_LIMIT) {
        throw new Error(`The daily limit must be from ${MIN_DAILY_LIMIT} to ${MAX_DAILY_LIMIT}`);
      }
      const accounts = await list();
      const account = { id, name, dailyLimit, ownerAgreedAt: new Date().toISOString() };
      const index = accounts.findIndex((item) => item.id === id);
      if (index >= 0) {
        accounts[index] = account;
      } else {
        accounts.push(account);
      }
      await save(accounts);
      return account;
    },
    async remove(id) {
      const accounts = await list();
      const kept = accounts.filter((account) => account.id !== id);
      await save(kept);
      return kept.length < accounts.length;
    },
  };
}
