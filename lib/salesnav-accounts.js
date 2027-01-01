import { mkdir } from "node:fs/promises";
import path from "node:path";

import { withLock } from "./job-slots.js";
import { readJson, writeJson } from "./json-file.js";
import { MAX_DAILY_LIMIT, MIN_DAILY_LIMIT } from "./salesnav-limits.js";

/** The LinkedIn accounts that share the work. Every run reads the list again. */
export function openAccounts(directory) {
  const file = path.join(directory, "accounts.json");

  const list = () => readJson(file, []);

  async function change(edit) {
    await mkdir(directory, { recursive: true });
    return withLock(file, async () => {
      const accounts = await list();
      const result = edit(accounts);
      await writeJson(file, accounts);
      return result;
    });
  }

  return {
    list,
    /** Adds an account, or changes the limit of one that is already there. */
    async add({ id, name, dailyLimit = MAX_DAILY_LIMIT, ownerAgreed }) {
      if (ownerAgreed !== true) {
        throw new Error(
          "The owner of the LinkedIn account must agree first, because LinkedIn can restrict it.",
        );
      }
      if (!Number.isInteger(dailyLimit) || dailyLimit < MIN_DAILY_LIMIT || dailyLimit > MAX_DAILY_LIMIT) {
        throw new Error(`The daily limit must be from ${MIN_DAILY_LIMIT} to ${MAX_DAILY_LIMIT}`);
      }
      const account = { id, name, dailyLimit, ownerAgreedAt: new Date().toISOString() };
      return change((accounts) => {
        const index = accounts.findIndex((item) => item.id === id);
        accounts.splice(index < 0 ? accounts.length : index, index < 0 ? 0 : 1, account);
        return account;
      });
    },
    remove: (id) =>
      change((accounts) => {
        const index = accounts.findIndex((account) => account.id === id);
        return index >= 0 && accounts.splice(index, 1).length === 1;
      }),
  };
}
