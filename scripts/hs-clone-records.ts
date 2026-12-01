// One-time backfill: seed the NEW HubSpot account from the OLD-account snapshot
// (hs_mirror_*). Builds the hs_clone_idmap. Run locally — it has no 300s cap, so
// it can push the full ~43k-record base. The nightly cron handles deltas after.
//
//   npx tsx scripts/hs-clone-records.ts                      # full backfill, all objects
//   npx tsx scripts/hs-clone-records.ts --limit 25           # capped smoke test (25/object)
//   npx tsx scripts/hs-clone-records.ts --only companies     # one object type
//   npx tsx scripts/hs-clone-records.ts --only companies,contacts,deals
//   npx tsx scripts/hs-clone-records.ts --no-assoc           # skip associations pass

import { config } from "dotenv";
config({ path: ".env.local", override: true });
import { serviceClient } from "../src/lib/db/client";
import { runHubspotClone, type ObjType } from "../src/lib/mirror/clone";

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function main(): Promise<void> {
  const limit = arg("--limit") ? Number(arg("--limit")) : null;
  const only = arg("--only")?.split(",").map((s) => s.trim()) as ObjType[] | undefined;
  const associations = !process.argv.includes("--no-assoc");

  console.log(`Backfill → NEW account  ${limit ? `(limit ${limit}/object) ` : ""}${only ? `only ${only.join(",")} ` : ""}${associations ? "" : "(no associations) "}`);
  const t0 = Date.now();
  const res = await runHubspotClone(serviceClient(), { mode: "backfill", limit, only, associations });

  for (const o of res.objects) {
    console.log(`  ${o.object_type.padEnd(10)} source ${o.source} · excluded ${o.excluded} · created ${o.created} · updated ${o.updated} · assoc ${o.associated} · failed ${o.failed}${o.droppedProps.length ? ` · dropped props: ${o.droppedProps.join(", ")}` : ""}${o.error ? ` · ERR ${o.error}` : ""}`);
  }
  console.log(`${res.ok ? "✓ OK" : "✗ had failures"} in ${Math.round((Date.now() - t0) / 1000)}s`);
  process.exit(res.ok ? 0 : 1);
}
main().catch((e) => { console.error("FATAL", (e as Error)?.message ?? e); process.exit(1); });
