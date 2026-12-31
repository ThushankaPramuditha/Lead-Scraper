import { execFileSync } from "node:child_process";
import { redirect } from "next/navigation";
import ChunkAnalyzer from "../../components/chunk-analyzer";
import { getAuthenticatedUser } from "../../lib/supabase-auth";

export const dynamic = "force-dynamic";

export const metadata = {
  title: "Sales Nav Chunk Analyzer",
  description: "Analyze and copy verified Sales Navigator search chunks.",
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

export default async function ChunkPage() {
  const user = await getAuthenticatedUser();

  if (!user) {
    redirect("/login");
  }

  return (
    <ChunkAnalyzer
      commitInfo={getLatestCommitInfo()}
      userEmail={user.email || ""}
    />
  );
}
