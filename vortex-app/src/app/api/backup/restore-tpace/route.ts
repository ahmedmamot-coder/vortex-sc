// Find and put back T-pace trials (1000 / 400 / T30 / T20) the club's copy has lost.
//
//   GET  /api/backup/restore-tpace            → what the snapshots hold that the live copy does not
//   POST /api/backup/restore-tpace?confirm=N  → put exactly those N back
//
// Read-and-add only (see src/lib/tpace-recover.ts): nothing in the live copy is changed or
// removed, and a copy of the live document is saved to the backups bucket before the write.
//
// Who may run it: a club admin, signed in — so it can be run from the app's Settings screen —
// or a caller holding BACKUP_SECRET, like the other backup routes.

import { requireAdmin } from "@/lib/callerAuth";
import { guard, svc, BUCKET, listBackups, readBackup, clubStateKey } from "@/lib/backupStore";
import { missingTrials, withTrials, type TPaceDoc } from "@/lib/tpace-recover";

export const maxDuration = 60;

const SB_URL = process.env.NEXT_PUBLIC_SUPABASE_URL || "https://qhrpwiakobgcxfmcoyfg.supabase.co";
const head = { "cache-control": "no-store" } as const;

async function allowed(request: Request): Promise<Response | null> {
  if (request.headers.get("authorization")) {
    const who = await requireAdmin(request);
    return who.ok ? null : who.response;
  }
  return guard(request);
}

async function readLive(): Promise<TPaceDoc | null | undefined> {
  const r = await fetch(SB_URL + "/rest/v1/club_state?select=value&key=eq.vx_tpace", { headers: svc(), cache: "no-store" });
  if (!r.ok) return undefined;
  const rows = (await r.json()) as Array<{ value?: unknown }>;
  const v = rows && rows[0] ? rows[0].value : null;
  if (v == null) return null;
  return (typeof v === "string" ? JSON.parse(v) : v) as TPaceDoc;
}

// A snapshot is ~8 MB and there is one a night. Read newest first, a few at a time, and stop
// before the function's own deadline — reporting how far back it got, so a partial scan is never
// mistaken for a complete one.
async function scan(budgetMs: number) {
  const files = await listBackups();
  if (!files) return null;
  const started = Date.now();
  const snaps: Array<{ name: string; doc: TPaceDoc | null }> = [];
  let i = 0;
  while (i < files.length && Date.now() - started < budgetMs) {
    const batch = files.slice(i, i + 4);
    i += batch.length;
    const read = await Promise.all(batch.map(async (f) => {
      const snap = await readBackup(f.name);
      return { name: f.name, doc: (clubStateKey(snap, "vx_tpace") as TPaceDoc | null) || null };
    }));
    snaps.push(...read);
  }
  return { snaps, total: files.length, read: snaps.length, oldest: snaps.length ? snaps[snaps.length - 1].name : "" };
}

function summary(missing: ReturnType<typeof missingTrials>) {
  const byType: Record<string, number> = {};
  for (const m of missing) byType[String(m.trial.type)] = (byType[String(m.trial.type)] || 0) + 1;
  return {
    count: missing.length,
    byType,
    swimmers: new Set(missing.map((m) => m.sw)).size,
    trials: missing.slice(0, 300).map((m) => ({ sw: m.sw, ...m.trial, from: m.from })),
  };
}

export async function GET(request: Request) {
  const bad = await allowed(request);
  if (bad) return bad;
  const live = await readLive();
  if (live === undefined) return Response.json({ error: "could not read the club's T-pace record" }, { status: 502, headers: head });
  const s = await scan(45_000);
  if (!s) return Response.json({ error: "could not list the backups" }, { status: 502, headers: head });
  const missing = missingTrials(live, s.snaps);
  return Response.json({ scanned: s.read, of: s.total, oldest: s.oldest, ...summary(missing) }, { headers: head });
}

export async function POST(request: Request) {
  const bad = await allowed(request);
  if (bad) return bad;
  const confirm = parseInt(new URL(request.url).searchParams.get("confirm") || "", 10);
  if (!Number.isFinite(confirm) || confirm < 1)
    return Response.json({ error: "pass ?confirm=<the count GET reported>" }, { status: 400, headers: head });

  const live = await readLive();
  if (live === undefined) return Response.json({ error: "could not read the club's T-pace record — nothing was changed" }, { status: 502, headers: head });
  const s = await scan(40_000);
  if (!s) return Response.json({ error: "could not list the backups — nothing was changed" }, { status: 502, headers: head });
  const missing = missingTrials(live, s.snaps);
  // The count is the coach's agreement to exactly what they were shown. If it has moved — a
  // phone has since sent some of these up, or another trial was logged — show it again.
  if (missing.length !== confirm)
    return Response.json({ error: "the count has changed since you checked — check again", count: missing.length }, { status: 409, headers: head });

  // Undo copy first. If it cannot be written, nothing is.
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const keep = await fetch(`${SB_URL}/storage/v1/object/${BUCKET}/tpace-before-restore-${stamp}.json`, {
    method: "POST",
    headers: { ...svc(), "Content-Type": "application/json", "x-upsert": "true" },
    body: JSON.stringify({ takenAt: new Date().toISOString(), club_state: { vx_tpace: live } }),
  });
  if (!keep.ok) return Response.json({ error: "could not save an undo copy first — nothing was changed" }, { status: 502, headers: head });

  const next = withTrials(live, missing);
  const w = await fetch(SB_URL + "/rest/v1/club_state", {
    method: "POST",
    headers: { ...svc(), "Content-Type": "application/json", Prefer: "resolution=merge-duplicates,return=minimal" },
    body: JSON.stringify([{ key: "vx_tpace", value: next, updated_at: new Date().toISOString() }]),
  });
  if (!w.ok) return Response.json({ error: "the database refused the write — nothing was changed", status: w.status }, { status: 502, headers: head });
  return Response.json({ restored: missing.length, ...summary(missing), undo: `tpace-before-restore-${stamp}.json` }, { headers: head });
}
