// The human's side of the approval queue.
//   pnpm approve <id> [note]     approve a queued action
//   pnpm deny <id> [note]        deny it
//   node scripts/approve.ts list show what is waiting
// This only records the decision in data/approvals.json. The running desk picks it up within seconds,
// acts on it, and writes the decision to the evidence log as decision.made (decided_by: human).
import { join } from "node:path";
import { ApprovalQueue } from "../src/approvals.ts";
import { ACCOUNTABLE_HUMAN } from "../src/config.ts";

const [cmd, id, ...note] = process.argv.slice(2);
const dataDir = process.env.ZHC_DATA_DIR || "./data";
const queue = new ApprovalQueue(join(dataDir, "approvals.json"));

if (cmd === "list" || !cmd) {
  const pending = queue.pending();
  if (!pending.length) console.log("Nothing waiting for approval.");
  for (const a of pending) {
    console.log(`${a.id}  ${a.created_at}  ${a.agent}: ${a.request.summary}`);
    console.log(`        why: ${a.reason}${a.recommendation ? `; agent recommends: ${a.recommendation}` : ""}`);
  }
} else if ((cmd === "approve" || cmd === "deny") && id) {
  try {
    const item = queue.resolve(id, cmd === "approve" ? "approved" : "denied", ACCOUNTABLE_HUMAN, new Date().toISOString(), note.join(" ") || undefined);
    console.log(`${item.id} ${item.status}: ${item.request.summary}`);
  } catch (err) {
    console.error((err as Error).message);
    process.exit(1);
  }
} else {
  console.error("usage: pnpm approve <id> [note] | pnpm deny <id> [note] | node scripts/approve.ts list");
  process.exit(2);
}
