import { withLock } from "./job-slots.js";
import { supabaseGet, supabaseInsertRows } from "./supabase-rest.js";

const MAX_ATTEMPTS = 6;

async function getNextId(table) {
  const rows = await supabaseGet(table, "select=id&order=id.desc&limit=1");
  return rows?.length ? Number(rows[0].id) + 1 : Math.floor(Date.now() / 1000);
}

/**
 * Saves new leads and returns them with their ids. The lead tables do not number
 * rows themselves, so jobs in this process take turns. If another process took the
 * same ids, nothing is saved or overwritten and the next free ids are tried.
 */
export async function insertWithNewIds(table, rows) {
  if (!rows.length) {
    return [];
  }

  return withLock(`lead-ids:${table}`, async () => {
    for (let attempt = 1; ; attempt += 1) {
      const firstId = await getNextId(table);
      const numbered = rows.map((row, index) => ({ ...row, id: firstId + index }));

      try {
        await supabaseInsertRows(table, numbered);
        return numbered;
      } catch (error) {
        if (attempt === MAX_ATTEMPTS || !String(error?.message).includes("duplicate key value")) {
          throw error;
        }
        await new Promise((resolve) => setTimeout(resolve, 50 + Math.random() * 200 * attempt));
      }
    }
  });
}
