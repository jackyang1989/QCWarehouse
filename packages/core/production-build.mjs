import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";

// Next writes exactly the generateBuildId return value, without a newline.
// CI and the serving process use this same check. Never infer identity from
// an environment variable, or keep a positive result across a release swap.
/** @param {string} candidate */
export async function matchesProductionBuild(candidate) {
  if (!/^[0-9a-f]{40}$/.test(candidate)) return false;
  try {
    const file = await open(join(process.cwd(), ".next", "BUILD_ID"),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size !== candidate.length) return false;
      const bytes = Buffer.alloc(candidate.length + 1);
      const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
      return bytesRead === candidate.length && bytes.toString("utf8", 0, bytesRead) === candidate;
    } finally {
      await file.close();
    }
  } catch {
    return false;
  }
}
