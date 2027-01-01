import { execFileSync } from "node:child_process";
import { redirect } from "next/navigation";
import DirectScraper from "../../components/direct-scraper";
import { getAuthenticatedUser } from "../../lib/supabase-auth";

export const dynamic = "force-dynamic";

export const metadata = {
  title: "Direct Sales Nav Scraper",
  description: "Scrape Sales Navigator searches with your own accounts.",
};

function getLatestCommitInfo() {
  try {
    const output = execFileSync("git", ["log", "-1", "--pretty=format:%h%n%s"], {
      cwd: process.cwd(),
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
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

export default async function DirectPage() {
  const user = await getAuthenticatedUser();

  if (!user) {
    redirect("/login");
  }

  return (
    <DirectScraper
      commitInfo={getLatestCommitInfo()}
      userEmail={user.email || ""}
    />
  );
}
