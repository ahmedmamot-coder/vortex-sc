// Putting back T-pace trials the club's copy has lost.
//
// The trials live in one shared document, vx_tpace, written whole by whichever phone saved last.
// Until the merge-on-push in September, a phone holding an older copy erased every trial it had
// not heard of; a coach's whole Senior B test day went that way. The nightly snapshot of
// club_state is the one place those trials may still be, so this reads them back out.
//
// It only ever ADDS. A trial is put back when some snapshot holds it, the live copy does not, and
// nobody has deleted it on purpose (the "__deleted" tombstones the app now writes). Nothing in
// the live copy is changed or removed, so running it twice, or by mistake, costs nothing.
//
// Kept free of any network so tests/logic.test.mjs runs this exact code.

export type Trial = { date?: string; type?: string; sec?: number; dist?: number; tpace100?: number };
export type TPaceDoc = Record<string, unknown>;

export const sigOf = (t: Trial) => [t && t.date, t && t.type, t && t.sec, t && t.dist, t && t.tpace100].join("|");

function tombstones(doc: TPaceDoc | null | undefined): Set<string> {
  const d = doc && (doc as { __deleted?: unknown }).__deleted;
  return new Set(Array.isArray(d) ? d.filter((x): x is string => typeof x === "string") : []);
}

/** A trial worth putting back: a real test type and a positive T-pace. */
function looksReal(t: unknown): t is Trial {
  if (!t || typeof t !== "object") return false;
  const r = t as Trial;
  return ["1000", "400", "t30", "t20"].includes(String(r.type)) && Number(r.tpace100) > 0 && typeof r.date === "string";
}

export type Missing = { sw: string; trial: Trial; from: string };

/**
 * Every trial some snapshot holds that the live copy is missing.
 * `snapshots` is newest first; a trial is credited to the newest snapshot that holds it.
 */
export function missingTrials(live: TPaceDoc | null, snapshots: Array<{ name: string; doc: TPaceDoc | null }>): Missing[] {
  const have = new Set<string>();
  const dead = tombstones(live);
  for (const [sw, list] of Object.entries(live || {})) {
    if (sw === "__deleted" || !Array.isArray(list)) continue;
    for (const t of list) if (looksReal(t)) have.add(sw + "|" + sigOf(t));
  }
  const out: Missing[] = [];
  for (const snap of snapshots) {
    for (const [sw, list] of Object.entries(snap.doc || {})) {
      if (sw === "__deleted" || !Array.isArray(list)) continue;
      for (const t of list) {
        if (!looksReal(t)) continue;
        const k = sw + "|" + sigOf(t);
        if (have.has(k) || dead.has(k)) continue;
        have.add(k);
        out.push({ sw, trial: { date: t.date, type: t.type, sec: t.sec, dist: t.dist, tpace100: t.tpace100 }, from: snap.name });
      }
    }
  }
  return out;
}

/** The live copy with the missing trials added, each swimmer's list newest first. */
export function withTrials(live: TPaceDoc | null, add: Missing[]): TPaceDoc {
  const out: TPaceDoc = { ...(live || {}) };
  for (const m of add) {
    const list = Array.isArray(out[m.sw]) ? (out[m.sw] as Trial[]).slice() : [];
    list.push(m.trial);
    out[m.sw] = list;
  }
  for (const sw of new Set(add.map((m) => m.sw))) {
    (out[sw] as Trial[]).sort((a, b) => String((b || {}).date || "").localeCompare(String((a || {}).date || "")));
  }
  return out;
}
