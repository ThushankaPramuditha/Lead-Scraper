import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { parseEnv } from "node:util";

/**
 * Next.js replaces "$name" in .env values, even inside single quotes, which breaks
 * passwords with a dollar sign. The worker reads the same file with Node, which does
 * not. This gives the web app the values exactly as written, so one .env fits both.
 * Values that use Next.js's own "\$" are left to Next.js.
 */
export function keepDollarSigns(directory = process.cwd(), env = process.env) {
  const mode = env.NODE_ENV || "development";
  const seen = new Set();

  // The first file that has a name wins, as in Next.js.
  for (const file of [`.env.${mode}.local`, ".env.local", `.env.${mode}`, ".env"]) {
    const filePath = path.join(directory, file);

    if (!existsSync(filePath)) {
      continue;
    }

    for (const [name, value] of Object.entries(parseEnv(readFileSync(filePath, "utf8")))) {
      if (!seen.has(name) && value.includes("$") && !value.includes("\\$")) {
        env[name] = value;
      }
      seen.add(name);
    }
  }
}
