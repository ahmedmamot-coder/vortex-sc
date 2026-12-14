// Turning another coach's session plan into this app's own.
//
// Coaches arrive with plans written every way there is: a Word table exported to PDF, another
// club's template, a TeamUnify printout, a photo of a whiteboard sheet. The PDF importer in the
// Plans screen only ever understood two layouts — this app's own export and one older format —
// so every other plan came back "Couldn't find any sets in this PDF". The reading is now done by
// a model (see /api/plans/read), and THIS file is the part that decides what reaches a plan.
//
// It is deliberately separate from the route and free of any network, so the tests exercise the
// real rules: a model's answer is a suggestion about a document, and nothing in it reaches the
// club's plans until it has been through here — numbers clamped, labels mapped onto the app's
// own fixed lists, anything unrecognised kept in the set's notes rather than dropped.

export const IMPORT_EQUIP = ["Fins", "Paddles", "Pull buoy", "Kickboard", "Snorkel", "Band"] as const;
export const IMPORT_TYPES = ["Swim", "Drill", "Kick", "Pull", "Scull"] as const;
export const IMPORT_STROKES = ["FREE", "FLY", "BK", "BR", "IM"] as const;
export const IMPORT_ZONES = ["EN1", "EN2", "EN3", "SP1", "SP2", "SP3"] as const;
export const IMPORT_LABELS = ["Descend", "Ascend", "Build up", "DPS", "Vertical", "Underwater", "Stroke count"] as const;

/** What the reader is asked to return. Loose on purpose: every field is checked below. */
export type RawSet = {
  reps?: unknown; distance?: unknown; description?: unknown; stroke?: unknown; types?: unknown;
  equipment?: unknown; zone?: unknown; sendoff?: unknown; rest?: unknown; focus?: unknown;
};
export type RawPlan = { title?: unknown; sections?: Array<{ title?: unknown; sets?: RawSet[] }> };

/** A set in the shape the Plans editor stores — the same one addSetFromNotation writes. */
export type ImportedSet = {
  reps: number; dist: number; txt: string; equip: string[]; types: string[]; strokes: string[];
  labels: string[]; zone: string; rest: string; sendoff: string; hr: string;
};
export type ImportedPlan = { title: string; sections: Array<{ title: string; sets: ImportedSet[] }>; total: number };

const str = (v: unknown, max: number) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, max);
const list = (v: unknown): string[] => (Array.isArray(v) ? v : v == null || v === "" ? [] : [v]).map((x) => str(x, 40)).filter(Boolean);

function int(v: unknown): number {
  const n = typeof v === "number" ? v : parseFloat(String(v ?? "").replace(/,/g, ""));
  return Number.isFinite(n) ? Math.round(n) : 0;
}

// The same aliases the coach's typed notation understands, so "pb", "board" and "fly" mean the
// same thing whether a coach typed them or a PDF did.
const STROKE_ALIAS: Array<[RegExp, string]> = [
  [/^(free|fr|freestyle|crawl|fs)$/i, "FREE"], [/^(fly|fl|butterfly|bf)$/i, "FLY"],
  [/^(back|bk|backstroke|bc)$/i, "BK"], [/^(breast|br|brs|breaststroke)$/i, "BR"],
  [/^(im|medley|individual medley)$/i, "IM"],
];
const EQUIP_ALIAS: Array<[RegExp, string]> = [
  [/^fins?$|flippers?/i, "Fins"], [/paddles?|^pads?$/i, "Paddles"], [/buoy|^pb$/i, "Pull buoy"],
  [/kick ?board|^board$|^kb$/i, "Kickboard"], [/snorkel/i, "Snorkel"], [/band|ankle strap/i, "Band"],
];
const TYPE_ALIAS: Array<[RegExp, string]> = [
  [/^swim/i, "Swim"], [/drill/i, "Drill"], [/kick/i, "Kick"], [/pull/i, "Pull"], [/scull/i, "Scull"],
];
const LABEL_ALIAS: Array<[RegExp, string]> = [
  [/^desc/i, "Descend"], [/^asc/i, "Ascend"], [/^build/i, "Build up"], [/^dps$|distance per stroke/i, "DPS"],
  [/vertical/i, "Vertical"], [/underwater|^uw$/i, "Underwater"], [/stroke ?count/i, "Stroke count"],
];

function mapAll(vals: string[], table: Array<[RegExp, string]>): { hit: string[]; miss: string[] } {
  const hit: string[] = [], miss: string[] = [];
  for (const v of vals) {
    const row = table.find(([re]) => re.test(v));
    if (row) { if (!hit.includes(row[1])) hit.push(row[1]); } else miss.push(v);
  }
  return { hit, miss };
}

/** "1:30", "90", "1.30", "1'30" → "1:30". "" when it is not a time. */
export function cleanClock(v: unknown): string {
  const s = str(v, 12).replace(/^@\s*/, "").replace(/["”]/g, "").replace(/['’.]/, ":");
  if (!s) return "";
  let m = s.match(/^(\d{1,2}):(\d{2})$/);
  if (m) return parseInt(m[1], 10) + ":" + m[2];
  m = s.match(/^:?(\d{1,3})\s*(s|sec|secs|seconds)?$/i);
  if (m) {
    const sec = parseInt(m[1], 10);
    if (sec <= 0 || sec > 600) return "";
    return sec >= 60 ? Math.floor(sec / 60) + ":" + String(sec % 60).padStart(2, "0") : ":" + String(sec).padStart(2, "0");
  }
  return "";
}

/** Rest is shown as ":20" or "1:00" in this app. */
function cleanRest(v: unknown): string {
  const c = cleanClock(v);
  return c;
}

function zoneOf(v: unknown): string {
  const s = str(v, 12).toUpperCase().replace(/[\s\-_]/g, "");
  // Maglischo names as coaches write them: "E-2", "A2", "EN 2", "SP-1".
  const m = s.match(/^(?:EN|E|A)([123])$/) || s.match(/^(?:EN|E)([123])$/);
  if (m) return "EN" + m[1];
  const sp = s.match(/^SP([123])$/);
  return sp ? "SP" + sp[1] : "";
}

export function normalizeSet(raw: RawSet): ImportedSet | null {
  let reps = int(raw.reps);
  const dist = int(raw.distance);
  if (reps < 1) reps = 1;
  if (reps > 100) reps = 100;
  // A per-rep distance over 3000m is a total read as a rep, or a year read as a distance.
  if (dist <= 0 || dist > 3000) return null;
  // Every swim in a pool is a whole number of lengths of something; 12.5 m and 33 m are a
  // misreading, not a set. 25 covers short course and long course both.
  if (dist % 25 !== 0 && dist % 10 !== 0) return null;

  const notes: string[] = [];
  const desc = str(raw.description, 240);
  if (desc) notes.push(desc);

  const strokes = mapAll(list(raw.stroke), STROKE_ALIAS);
  const types = mapAll(list(raw.types), TYPE_ALIAS);
  const equip = mapAll(list(raw.equipment), EQUIP_ALIAS);
  const labels = mapAll(list(raw.focus), LABEL_ALIAS);
  // Anything the reader named that the app has no chip for is kept as words, never dropped:
  // "choice", "with snorkel and tempo trainer", "negative split" are a coach's instructions.
  for (const extra of [...strokes.miss, ...equip.miss, ...labels.miss]) {
    if (!notes.join(" ").toLowerCase().includes(extra.toLowerCase())) notes.push(extra);
  }

  return {
    reps, dist,
    txt: notes.join(" · ").slice(0, 300),
    equip: equip.hit, types: types.hit.length ? types.hit : ["Swim"], strokes: strokes.hit,
    labels: labels.hit, zone: zoneOf(raw.zone), rest: cleanRest(raw.rest), sendoff: cleanClock(raw.sendoff), hr: "",
  };
}

export function normalizePlan(raw: RawPlan | null | undefined): ImportedPlan {
  const sections: ImportedPlan["sections"] = [];
  for (const sec of Array.isArray(raw?.sections) ? raw!.sections!.slice(0, 20) : []) {
    const sets = (Array.isArray(sec?.sets) ? sec.sets.slice(0, 60) : [])
      .map((s) => normalizeSet(s || {})).filter((s): s is ImportedSet => !!s);
    if (!sets.length) continue;
    sections.push({ title: str(sec?.title, 40) || "Set", sets });
  }
  const total = sections.reduce((a, s) => a + s.sets.reduce((x, y) => x + y.reps * y.dist, 0), 0);
  return { title: str(raw?.title, 80), sections, total };
}
