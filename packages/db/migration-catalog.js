// Shared by Next's build-time constant and unbundled worker/CLI processes.
const { createHash } = require("node:crypto");
const { readdirSync, readFileSync } = require("node:fs");
const { join } = require("node:path");

exports.migrationCatalog = function migrationCatalog() {
  const directory = join(process.cwd(), "packages/db/migrations");
  return readdirSync(directory).filter(name => /^\d+_.+\.sql$/.test(name)).sort().map(name => ({
    name, sha256: createHash("sha256").update(readFileSync(join(directory, name))).digest("hex"),
  }));
};
