import { migrationCatalog } from "./packages/db/migration-catalog.js";
import type { NextConfig } from "next";
import { PHASE_PRODUCTION_BUILD } from "next/constants";
import { execFileSync } from "node:child_process";

const config:NextConfig={
  devIndicators:false,
  // The report API reads these subset sources via fs, not module imports.
  // The catch-all API serves the OpenAPI contract and governed JSON data.
  // Project instructions, audits and policy source Markdown are not runtime
  // files (published policy versions are read from application data).
  outputFileTracingExcludes:{"/api/v1/**":["./docs/**/*.md"]},
  outputFileTracingIncludes: {
    "/api/v1/**": [
      "./node_modules/@reogrid/font-sc/NotoSansSC-Regular.ttf",
      "./node_modules/@reogrid/font-sc/NotoSansSC-Bold.ttf",
      "./node_modules/next/dist/compiled/@vercel/og/Geist-Regular.ttf",
    ],
  },
  logging:{incomingRequests:{ignore:[
    /^\/r\//,
    /^\/pay\//,
    /^\/api\/v1\/public\/pay\//,
    /^\/api\/v1\/public\/report-shares\//,
    /^\/api\/v1\/auth\/(google|microsoft)\/callback(?:\?|$)/,
    /^\/api\/v1\/auth\/recovery\/status(?:\?|$)/,
    /^\/api\/v1\/orders\/[a-f0-9-]+\/report\/versions\/\d+\/file(?:\?|$)/i,
    /^\/api\/v1\/media\/[a-f0-9-]+(?:\/put)?(?:\?|$)/i,
    /[?&](?:sig|token)=/i,
  ]}},
};

export default function nextConfig(phase: string): NextConfig {
  const { candidate, tree }: { candidate: string; tree: string } = phase === PHASE_PRODUCTION_BUILD
    ? JSON.parse(execFileSync(process.execPath, ["scripts/release-candidate.mjs", "--identity"], { encoding: "utf8" }))
    : { candidate: "", tree: "" };
  return {
    ...config,
    // A compile-time server constant, not another mutable runtime env var.
    compiler: { defineServer: { QCW_BUILT_RELEASE_SHA: candidate, QCW_BUILT_RELEASE_TREE: tree,
      QCW_BUILT_MIGRATIONS: JSON.stringify(migrationCatalog()) } },
    generateBuildId: async () => candidate || null,
  };
}
