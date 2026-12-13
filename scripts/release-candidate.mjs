// No fallback to CI/user-provided branch names, SHA overrides, or archives
// without a revision. A non-release build still works with commerce closed.
import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { matchesProductionBuild } from "../packages/core/production-build.mjs";

const git = (...args) => execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
let candidate = "";
let tree = "";
try {
  const revision = git("rev-parse", "--verify", "HEAD^{commit}");
  const sourceTree = git("rev-parse", "--verify", revision + "^{tree}");
  // A sparse/assume-unchanged index can hide changed inputs from git status.
  const clean = !git("status", "--porcelain=v1", "--untracked-files=normal") &&
    !/^[a-zS] /m.test(git("ls-files", "-v"));
  if (realpathSync(git("rev-parse", "--show-toplevel")) === realpathSync(process.cwd()) &&
      clean && /^[0-9a-f]{40}$/.test(revision) && /^[0-9a-f]{40}$/.test(sourceTree) &&
      git("rev-parse", "--verify", "HEAD^{commit}") === revision &&
      (!process.env.GITHUB_ACTIONS || revision === process.env.GITHUB_SHA)) {
    candidate = revision;
    tree = sourceTree;
  }
} catch {
  // Offline snapshots and an unavailable Git binary are not eligible.
}
if (process.argv.includes("--require-ci") && (!candidate || candidate !== process.env.GITHUB_SHA)) {
  throw new Error("Release checkout must be clean and match the CI candidate.");
}
if (process.argv.includes("--require-build") && !await matchesProductionBuild(candidate)) {
  throw new Error("Next build identity must match the checked-out candidate.");
}
process.stdout.write(process.argv.includes("--identity") ? JSON.stringify({ candidate, tree }) : candidate);
