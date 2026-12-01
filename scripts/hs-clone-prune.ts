// Prune the NEW HubSpot account down to the target scope: archive every record
// in an excluded target_group (HS_CLONE_EXCLUDE_GROUPS, default "Services,Game of
// Skill") that was already created, EXCEPT anything attached to a deal. Archiving
// is recoverable (recycle bin, 90 days) and frees the object-record count, so this
// gets the account back under its 25k cap. Removes pruned ids from hs_clone_idmap
// so the ongoing sync won't recreate them.
//
//   npx tsx scripts/hs-clone-prune.ts --dry-run   # counts only, no changes
//   npx tsx scripts/hs-clone-prune.ts             # archive + unmap

import { config } from "dotenv";
config({ path: ".env.local", override: true });
import { serviceClient } from "../src/lib/db/client";
import { buildExclusion, excludedOldIds, archiveNew } from "../src/lib/mirror/clone";

async function main(): Promise<void> {
  const dry = process.argv.includes("--dry-run");
  const db = serviceClient();
  console.log(dry ? "DRY RUN — counts only, nothing archived\n" : "PRUNING new account (archive + unmap)\n");

  const ex = await buildExclusion(db);
  console.log(`exclusion sets: ${ex.dropCompanyIds.size} excluded companies · protected by deals: ${ex.dealCompanyIds.size} companies, ${ex.dealContactIds.size} contacts\n`);

  for (const obj of ["contacts", "companies"] as const) {
    const oldIds = await excludedOldIds(db, obj, ex);
    // Which of those are actually in the new account (have an id-map entry)?
    const mapped: { old_id: string; new_id: string }[] = [];
    for (let i = 0; i < oldIds.length; i += 300) {
      const { data } = await db.from("hs_clone_idmap").select("old_id,new_id").eq("object_type", obj).in("old_id", oldIds.slice(i, i + 300));
      mapped.push(...((data as { old_id: string; new_id: string }[] | null) ?? []));
    }
    console.log(`${obj.padEnd(10)} excluded in snapshot ${oldIds.length} · already in new account ${mapped.length}`);

    if (dry || mapped.length === 0) continue;

    const { archived, failed } = await archiveNew(obj, mapped.map((m) => m.new_id));
    // Unmap only what we actually archived-or-attempted (all), so the sync won't recreate them.
    const oldToRemove = mapped.map((m) => m.old_id);
    for (let i = 0; i < oldToRemove.length; i += 300) {
      await db.from("hs_clone_idmap").delete().eq("object_type", obj).in("old_id", oldToRemove.slice(i, i + 300));
    }
    console.log(`           → archived ${archived} · failed ${failed} · unmapped ${oldToRemove.length}`);
  }
  console.log("\nDone.");
  process.exit(0);
}
main().catch((e) => { console.error("FATAL", (e as Error)?.message ?? e); process.exit(1); });
