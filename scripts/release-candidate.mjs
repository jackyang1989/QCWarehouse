// No fallback to CI/user-provided branch names, SHA overrides, or archives
// without a revision. A non-release build still works with commerce closed.
import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";

const git = (...args) => execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
let candidate = "";
try {
  const revision = git("rev-parse", "--verify", "HEAD^{commit}");
  const clean = !git("status", "--porcelain=v1", "--untracked-files=normal");
  if (realpathSync(git("rev-parse", "--show-toplevel")) === realpathSync(process.cwd()) &&
      clean && /^[0-9a-f]{40}$/.test(revision) &&
      (!process.env.GITHUB_ACTIONS || revision === process.env.GITHUB_SHA)) {
    candidate = revision;
  }
} catch {
  // Offline snapshots and an unavailable Git binary are not eligible.
}
if (process.argv.includes("--require-ci") && (!candidate || candidate !== process.env.GITHUB_SHA)) {
  throw new Error("Release checkout must be clean and match the CI candidate.");
}
process.stdout.write(candidate);
