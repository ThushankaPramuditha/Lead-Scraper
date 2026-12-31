import { redirect } from "next/navigation";
import { execFileSync } from "node:child_process";
import ScrapeWizard from "../components/scrape-wizard";
import { isLocalTestMode } from "../lib/job-queue-mode.js";
import { getAuthenticatedUser } from "../lib/supabase-auth";

export const dynamic = "force-dynamic";

function getLatestCommitInfo() {
  try {
    const output = execFileSync(
      "git",
      ["log", "-1", "--pretty=format:%h%n%s"],
      {
        cwd: process.cwd(),
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      },
    ).trim();
    const [shortSha = "", ...subjectParts] = output.split("\n");
    const subject = subjectParts.join(" ").trim();

    if (!shortSha && !subject) {
      return null;
    }

    return {
      shortSha,
      subject,
      label: [shortSha, subject].filter(Boolean).join(" "),
    };
  } catch {
    return null;
  }
}

export default async function HomePage() {
  const user = await getAuthenticatedUser();

  if (!user) {
    redirect("/login");
  }

  return (
    <ScrapeWizard
      commitInfo={getLatestCommitInfo()}
      localTestMode={isLocalTestMode()}
      userEmail={user.email || ""}
    />
  );
}
