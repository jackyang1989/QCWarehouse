// Read-only post-freeze gate used by docs/contracts/check.py. This command
// never signs a report, writes the ledger, connects to the DB or publishes.
import { verifiedAcceptance } from "../packages/core/production-acceptance";

const acceptance = await verifiedAcceptance(process.argv[2] ?? "", process.argv[3] ?? "");
let ledger = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) ledger += chunk;
if (!acceptance || acceptance.ledger !== ledger) {
  throw new Error("Signed TASK-243 proof or the frozen L03/L04 ledger does not match.");
}
process.stdout.write("Signed ledger matches the frozen candidate; deployment authorization still required.\n");
