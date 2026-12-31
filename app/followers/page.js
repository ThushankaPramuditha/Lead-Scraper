import { redirect } from "next/navigation";
import { execFileSync } from "node:child_process";
import FollowerWizard from "../../components/follower-wizard";
import { FOLLOWERS_SEARCH_URL } from "../../lib/follower-jobs.js";
import { getAuthenticatedUser } from "../../lib/supabase-auth";

export const dynamic = "force-dynamic";

export const metadata = {
  title: "Company Follower Scraper",
  description: "Queue Sales Navigator scrapes of a profile's company followers.",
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

export default async function FollowersPage() {
  const user = await getAuthenticatedUser();

  if (!user) {
    redirect("/login");
  }

  return (
    <FollowerWizard
      commitInfo={getLatestCommitInfo()}
      followersSearchUrl={FOLLOWERS_SEARCH_URL}
      userEmail={user.email || ""}
    />
  );
}
