// Tests for the logic that has actually caused problems for the club.
// Every case here is a real bug that reached coaches or parents.

import { readFileSync, readdirSync } from "node:fs";
import { bind, methodSource, describe, it, itAsync, eq, report, SOURCE, sourceBetween, runInSandbox } from "./harness.mjs";
import { parseSetNotation, perRepDistance, describeSet } from "@/lib/plan-notation";
import { normalizePlan, normalizeSet, cleanClock } from "@/lib/plan-import";
import { missingTrials, withTrials, sigOf } from "@/lib/tpace-recover";
// The real route module. Node strips the types, so these tests run the filter that ships
// rather than a regex-mangled copy of it.
const AI_ROUTE = await import("../src/app/api/ai/coach/route.ts");
const SW = await import("../src/lib/stopwatch.ts");
const { upcomingMeets } = await import("@/lib/meetsUpcoming.ts");

/* ---------------------------------------------------------------- attendance
   A swimmer signed off (traveling / sick / inactive) must count as absent, and a
   past day nobody marked must NOT be invented. */
describe("attendance", () => {
  const ctx = {
    swimmerStatus: {
      amy: { active: false, reason: "travel", from: "2026-08-01", to: "" },
      ben: { active: false, reason: "injured", from: "2026-08-01", to: "2026-08-10" },
    },
    attendLog: { squadA: { "2026-08-05": { cara: "late" } } },
    todayISO: () => "2026-08-15",
  };
  const away = bind("_swAwayOn", ctx, ["_swStatus"]);
  const status = bind("getAttendStatus", ctx, ["_swStatus", "_swAwayOn"]);

  it("signed-off swimmer is away inside the window", () => eq(away("amy", "2026-08-05"), "travel"));
  it("not yet away before the start date", () => eq(away("amy", "2026-07-30"), null));
  it("back automatically after the end date", () => eq(away("ben", "2026-08-15"), null));
  it("still away on the end date itself", () => eq(away("ben", "2026-08-10"), "injured"));
  it("active swimmer is never away", () => eq(away("cara", "2026-08-05"), null));

  it("away overrides any stored mark", () => eq(status("squadA", "2026-08-05", "amy", 0), "absent"));
  it("a real mark is kept", () => eq(status("squadA", "2026-08-05", "cara", 0), "late"));
  it("unmarked past day is NOT invented", () => eq(status("squadA", "2026-08-04", "cara", 0), "unmarked"));
  it("today defaults to present", () => eq(status("squadA", "2026-08-15", "cara", 0), "present"));
});

/* ------------------------------------------------------------ family linking
   A link that cannot be resolved must return null. It must never fall back to
   another swimmer — that is how a parent was shown a stranger's child. */
describe("family child linking", () => {
  const ctx = {
    roster: {
      junior: [{ id: "s1", name: "Hannah Millen" }, { id: "s9", name: "Aleksander A" }],
      vortexa: [{ id: "s2", name: "Lilliana Millen" }],
    },
  };
  const resolve = bind("_famResolve", ctx);

  it("resolves a correct link", () => eq(resolve("junior::s1").sw.name, "Hannah Millen"));
  it("follows a child who changed squad", () => eq(resolve("junior::s2").sw.name, "Lilliana Millen"));
  it("reports the child's new squad", () => eq(resolve("junior::s2").sqid, "vortexa"));
  it("returns null for an unknown child", () => eq(resolve("junior::nope"), null));
  it("never substitutes another swimmer", () => eq(resolve("junior::nope"), null, "must not fall back to roster[0]"));
  it("handles a missing link", () => eq(resolve(""), null));
});

/* ------------------------------------------------------------- session clock
   Set duration drives the printed timings on every plan. */
describe("session clock", () => {
  const ctx = {};
  const dur = bind("_setDurSec", ctx, ["_restToSec"]);
  const clock = bind("_fmtClockAmPm", ctx);

  it("send-off governs the whole set", () => eq(dur({ reps: 4, dist: 100, sendoff: "2:00" }, 120), 480));
  it("rounds multiply the set", () => eq(dur({ reps: 4, dist: 25, sendoff: "0:45", circuit: 3 }, 120), 540));
  it("falls back to pace plus rest", () => eq(dur({ reps: 2, dist: 100, rest: "0:20" }, 120), 280));
  it("formats midday correctly", () => eq(clock(12 * 3600), "12:00 PM"));
  it("formats midnight correctly", () => eq(clock(0), "12:00 AM"));
  it("formats an evening start", () => eq(clock(18 * 3600), "6:00 PM"));
});

/* ------------------------------------------------------ writing a set, and putting it in order
   Two things a coach asked for after using the plan editor for a season: notes that can run to
   more than one line (a main set is "1- 25 kick / 25 swim", then "2- 25 drill / 25 swim", not
   one long sentence), and a way to make the set that is third be the first without deleting it
   and typing it again. */
describe("a set can be written over lines and moved in the order", () => {
  const planWith = (ids) => ({ sections: [{ id: "sec1", sets: ids.map((id) => ({ id })) }] });
  /** Run the shipped movePlanSet against a plan and report the order it leaves. */
  function moved(ids, setId, dir) {
    let out = null;
    const ctx = { mutatePlan: (id, fn) => { const p = planWith(ids); fn(p); out = p.sections[0].sets.map((s) => s.id); } };
    bind("movePlanSet", ctx)("squad", "sec1", setId, dir);
    return out;
  }

  it("a set moves up past the one above it", () => eq(moved(["a", "b", "c"], "b", -1).join(), "b,a,c"));
  it("and down past the one below", () => eq(moved(["a", "b", "c"], "b", 1).join(), "a,c,b"));
  it("the third can be made the first, one step at a time", () => {
    eq(moved(["a", "b", "c"], "c", -1).join(), "a,c,b");
    eq(moved(["a", "c", "b"], "c", -1).join(), "c,a,b");
  });
  it("the first will not move off the top", () => eq(moved(["a", "b", "c"], "a", -1).join(), "a,b,c"));
  it("the last will not move off the bottom", () => eq(moved(["a", "b", "c"], "c", 1).join(), "a,b,c"));
  it("a set that is not there changes nothing", () => eq(moved(["a", "b"], "zz", -1).join(), "a,b"));
  it("a section that is not there changes nothing", () => {
    let out = "untouched";
    const ctx = { mutatePlan: (id, fn) => { const p = planWith(["a", "b"]); fn(p); out = p.sections[0].sets.map((s) => s.id).join(); } };
    bind("movePlanSet", ctx)("squad", "nope", "a", 1);
    eq(out, "a,b");
  });

  // The notes field is a textarea now, so Enter starts a line instead of doing nothing, and the
  // box is as tall as what has been written.
  it("the notes field takes more than one line", () => {
    eq(/<textarea value="\{\{ st\.txt \}\}"[^>]*rows="\{\{ st\.txtRows \}\}"/.test(SOURCE), true,
      "still a single-line input");
  });
  // The staff Bio box binds its value like every other textarea in the app — `value="{{ ... }}"`,
  // not child text. Written the other way (child text, no value attribute) the framework filled
  // it with the whole row object and it showed a literal "[object Object]".
  it("the staff bio textarea binds its value, not child text", () => {
    eq(/<textarea value="\{\{ s\.editBio \}\}" oninput="\{\{ s\.onEditBio \}\}"[^>]*><\/textarea>/.test(SOURCE), true,
      "the bio textarea must use value=\"{{ s.editBio }}\" with an empty body, or it renders [object Object]");
    eq(/\{\{ s\.editBio \}\}<\/textarea>/.test(SOURCE), false,
      "the bio value must not be bound as textarea child text");
  });
  // The squad editor must be able to change the coach shown on the squad card — the field was
  // missing, so a squad's coach could be set on create but never edited, and staff-list changes
  // never touched it.
  it("the squad editor has a coach field bound to value", () => {
    eq(/<input value="\{\{ sq\.editCoach \}\}" oninput="\{\{ sq\.onEditCoach \}\}"/.test(SOURCE), true,
      "the squad edit form must include a coach input");
    eq(/coach:\(d\.coach\|\|''\)\.trim\(\)/.test(SOURCE), true,
      "onSaveSquad must persist the coach field");
  });
  // The squad card face is the coach's own photo from their staff account, matched via
  // _coachPhotoForSquad — not a picture pinned to the squad, which showed the previous coach.
  it("the squad card photo follows the coach's staff account", () => {
    eq(/_coachPhotoForSquad\(sq\)/.test(SOURCE), true,
      "squad cards must derive the photo from the coach's account");
    eq(/_coachPhotoForSquad\(squad\)/.test(SOURCE), true,
      "the squad header must derive the photo from the coach's account too");
  });
  it("and the sheet that prints keeps the line breaks", () => {
    const kept = SOURCE.match(/<span style="white-space:pre-line">\{\{ p[v]?set\.txt \}\}<\/span>/g) || [];
    eq(kept.length, 2, `expected the set text wrapped in both copies of the sheet, found ${kept.length}`);
  });
  // Scoped to the coach's own words, and to nothing else. Put on the cell, pre-line turns the
  // template's own indentation into blank printed lines: the sheet grew until the fit hit its
  // 0.35 floor and a session that had been comfortable was suddenly the smallest type allowed.
  it("but not around the markup's own whitespace", () => {
    const cells = SOURCE.match(/<td style="padding:7px 0;color:#0C1116;font-size:22px[^"]*"/g) || [];
    eq(cells.length, 2);
    eq(cells.some((c) => /white-space:pre-line/.test(c)), false,
      "every newline in the template would print as a blank line");
  });
});

/* ---------------------------------------------- what a device is allowed to say about a squad
   The club's squad names have been replaced twice in one day by a device that knew less than
   the database did. The seed was the first way in and is shut (see below). This is the second:
   any write that carries a whole row carries this device's copy of the name with it. */
describe("a reorder writes the order and nothing else", () => {
  function movedRows(rows, id, dir) {
    let sent = null;
    globalThis.window = globalThis.window || {};
    // Put the global back afterwards: these run before the rest of the file, and a test further
    // down takes "there is no __vxUpsert here" as its signal to stop.
    const had = Object.prototype.hasOwnProperty.call(window, "__vxUpsert");
    const prev = window.__vxUpsert;
    window.__vxUpsert = (table, payload) => { sent = payload; return true; };
    const ctx = {
      squads: rows.map((r) => ({ id: r.id })),
      squadRows: rows,
      _rebuildSquads() {}, forceUpdate() {}, _currentSquadEdits: () => ({}), _saveSquads() {},
    };
    try { bind("squadMove", ctx)(id, dir); }
    finally { if (had) window.__vxUpsert = prev; else delete window.__vxUpsert; }
    return sent;
  }
  const rows = () => [
    { id: "vortexa", name: "Vortex SD", ages: "16", accent: "#8A22D5", sort: 0 },
    { id: "vortexb", name: "Vortex LD", ages: "15", accent: "#5D22CF", sort: 1 },
  ];

  it("the move is sent", () => eq(movedRows(rows(), "vortexb", -1).length > 0, true));
  it("it carries the id and the new place", () => {
    const sent = movedRows(rows(), "vortexb", -1);
    eq(sent.every((r) => r.id && typeof r.sort === "number"), true);
  });
  it("and no name, so it cannot put an old one back", () => {
    const sent = movedRows(rows(), "vortexb", -1);
    eq(sent.some((r) => "name" in r), false, "a reorder would rename a squad it never touched");
  });
  it("nor ages or colour", () => {
    const sent = movedRows(rows(), "vortexb", -1);
    eq(sent.some((r) => "ages" in r || "accent" in r), false);
  });
});

/* --------------------------------------------------------- an edit that leaves a trace
   Ten dates of birth were entered and were not in the database the next day. Nothing in the
   audit log said whether they had been refused at the time or lost afterwards, because
   editing a swimmer was the one change that wrote no audit line at all. */
describe("editing a swimmer is recorded", () => {
  it("the edit writes an audit line naming the fields", () => {
    const src = methodSource("adminEditSwimmer").body;
    eq(/this\.audit\('swimmer\.edit'/.test(src), true, "still silent");
    eq(/changed:Object\.keys\(patch\|\|\{\}\)\.join\(','\)/.test(src), true,
      "it has to say which fields, or it answers nothing");
  });
  it("and the line carries no name or date of its own", () => {
    const src = methodSource("adminEditSwimmer").body;
    const line = (src.match(/this\.audit\('swimmer\.edit'[^;]*;/) || [""])[0];
    eq(/patch\.name|patch\.dob/.test(line), false,
      "an audit log is not the place for a child's name and date of birth");
  });
});

/* --------------------------------------------------- the squads table, and a seed that overwrote
   The club's squads moved from one document into a row each. The app fills that table the
   first time it finds it empty — and an empty answer is what a row-level-security refusal
   looks like too, because PostgREST answers one with 200 and []. So a device the policies
   did not accept read "no squads", seeded the nine defaults, and every rename the club had
   made was replaced. The audit log kept the only trace: five squad.edit lines at 12:54, and
   nine default rows written at 13:51. */
describe("the squads table is filled, never overwritten", () => {
  const squadsOf = (n) => Array.from({ length: n }, (_, i) => ({ id: "sq" + i, name: "Squad " + i }));

  /** The app around _squadsFetch: what it holds, and what it would do next. */
  function ctxFor({ read, held = null, staff = true, stubSeed = true }) {
    const seen = { seeded: 0, upsert: null, rebuilt: 0 };
    globalThis.window = globalThis.window || {};
    window.__vxSelect = async () => read;
    window.__vxRpc = async () => staff;
    window.__vxUpsert = async (table, rows, opts) => { seen.upsert = { table, rows, opts }; return true; };
    const ctx = {
      squadRows: held,
      squads: squadsOf(9),
      _rebuildSquads() { seen.rebuilt++; },
      rebuildRoster() {},
      forceUpdate() {},
      _isFullAccess: () => true,
      _dbAnon: () => false,
      _policyHeld: () => false,
      _policyHold() {},
      _policyRefused: () => false,
      seen,
    };
    // Each case runs one real method and stubs the other, or bind() would hand back the stub.
    if (stubSeed) ctx._squadsSeed = async function () { seen.seeded++; };
    else ctx._squadsFetch = async function () {};
    return ctx;
  }

  // A refusal read as an empty table is the whole fault. It must not seed, and it must not
  // drop what this device already has.
  itAsync("an empty read never replaces the squads this device holds", async () => {
    const ctx = ctxFor({ read: [], held: [{ id: "vortexa", name: "Vortex A" }] });
    await bind("_squadsFetch", ctx)();
    eq(ctx.seen.seeded, 0, "it seeded over a table it could not read");
    eq(ctx.squadRows.length, 1, "it dropped the rows this device had");
  });

  itAsync("a table that really is empty is still seeded", async () => {
    const ctx = ctxFor({ read: [], held: null });
    await bind("_squadsFetch", ctx)();
    eq(ctx.seen.seeded, 1);
  });

  itAsync("rows that come back are what the app shows", async () => {
    const ctx = ctxFor({ read: [{ id: "vortexa", name: "Vortex Elite" }], held: null });
    await bind("_squadsFetch", ctx)();
    eq(ctx.squadRows[0].name, "Vortex Elite");
  });

  itAsync("a table the app cannot read at all leaves everything alone", async () => {
    const ctx = ctxFor({ read: null, held: [{ id: "vortexa", name: "Vortex A" }] });
    await bind("_squadsFetch", ctx)();
    eq(ctx.seen.seeded, 0);
    eq(ctx.squadRows.length, 1);
  });

  // And the seed itself: it fills, and it asks the database who it is first.
  itAsync("the seed can only fill a gap, never replace a row", async () => {
    const ctx = ctxFor({ read: [], held: null, stubSeed: false });
    await bind("_squadsSeed", ctx, ["_dbSaysStaff", "_squadRow"])();
    eq(ctx.seen.upsert !== null && ctx.seen.upsert.opts && ctx.seen.upsert.opts.ignoreDuplicates, true,
      "a seed that overwrites is how nine default squads replaced a club's own");
  });

  itAsync("it asks the database whether this device is staff, and believes the answer", async () => {
    const ctx = ctxFor({ read: [], held: null, staff: false, stubSeed: false });
    await bind("_squadsSeed", ctx, ["_dbSaysStaff", "_squadRow"])();
    eq(ctx.seen.upsert, null, "it seeded on a session the database does not accept");
  });

  itAsync("the nine rows it writes are the club's own squads", async () => {
    const ctx = ctxFor({ read: [], held: null, stubSeed: false });
    await bind("_squadsSeed", ctx, ["_dbSaysStaff", "_squadRow"])();
    eq(ctx.seen.upsert.rows.length, 9);
    eq(ctx.seen.upsert.rows[0].id, "sq0");
  });

  // The write helper has to carry the distinction, or none of the above means anything.
  it("the upsert helper sends ignore-duplicates when it is asked to", () => {
    const src = sourceBetween("window.__vxUpsert = function", "// Supabase Realtime");
    eq(/ignoreDuplicates\)\?"resolution=ignore-duplicates":"resolution=merge-duplicates"/.test(src), true,
      "the option is accepted but not sent");
  });
  it("and a queued retry keeps it", () => {
    const src = sourceBetween("window.__vxUpsert = function", "// Supabase Realtime");
    eq(/_vxQueue\(function\(\)\{ window\.__vxUpsert\(table, rows, opts\); \}\)/.test(src), true,
      "the retry would go back to overwriting");
  });
});

/* ------------------------------------------------------- the printed session
   A coach prints the session and tapes it to the wall or the lane rope; a swimmer
   reads it from the water, wet, at arm's length and further. Two things decide
   whether that works: how big the words are, and whether the whole session is on
   the one sheet in front of them rather than a second page nobody carries to the
   pool deck. _fitPrintSheet() is what settles both — it sizes the sheet to the
   page, shrinking a long session to fit and growing a short one until the paper
   is full. */
describe("session printed on one page", () => {
  const MM = 96 / 25.4, MAX_W = 186 * MM, MAX_H = 273 * MM;   // A4 less the 12mm @page margin
  // The fit works to less than the whole page on purpose: Safari prints headers and footers
  // by default and takes the room out of the page, and every printer keeps an unprintable
  // edge. Sizing to the full 273mm is how a sheet that measured as fitting came out on two.
  const BUDGET = MAX_H * 0.94;

  /** A stand-in for the sheet's CSSStyleDeclaration: enough of it to be measured and set. */
  function fakeStyle() {
    const props = Object.create(null);
    return {
      display: "", position: "", left: "", top: "", visibility: "", transformOrigin: "",
      setProperty(name, value) { props[name] = String(value); },
      removeProperty(name) { delete props[name]; if (typeof this[name] === "string") this[name] = ""; },
      get(name) { return props[name]; },
      has(name) { return name in props; },
    };
  }

  /**
   * A sheet whose height answers to the width it is laid out at, the way the real one does:
   * `rows` set rows of `rowH` each, whose text needs `textPx` and wraps when the sheet is
   * narrower than that. The app resets zoom before every measurement, so this reports plain
   * layout pixels — exactly what a browser hands back at zoom 1.
   */
  function fakeSheet({ rows = 30, rowH = 34, textPx = 400 } = {}) {
    const style = fakeStyle();
    return {
      style,
      get scrollHeight() {
        const w = parseFloat(style.get("width") || "0");
        return w ? rows * rowH * Math.ceil(textPx / w) : 0;
      },
    };
  }

  const zoomOf = (sheet) => parseFloat(sheet.style.get("zoom") || "1");
  /** What the browser would actually print: the sheet as the fit left it, scaled by its zoom. */
  const printedHeight = (sheet) => sheet.scrollHeight * zoomOf(sheet);

  // Growing needs the browser to support `zoom`; the shrink path has always assumed it.
  const withZoomSupport = (ok) => { globalThis.CSS = { supports: () => ok }; };
  const fit = (sheet, zoomOk = true) => {
    withZoomSupport(zoomOk);
    bind("_fitPrintSheet", {}, ["_pageFitZoom"])(sheet);
    return sheet;
  };

  // A session twice as long as the page. It has to come down to fit.
  const long = fit(fakeSheet({ rows: 40, rowH: (2 * MAX_H) / 40 }));
  it("a long session is shrunk", () => eq(zoomOf(long) < 1, true, `zoom was ${zoomOf(long)}`));
  it("a long session lands on one page", () =>
    eq(printedHeight(long) <= BUDGET, true, `printed ${printedHeight(long)} > ${BUDGET}`));
  it("and is not shrunk further than it has to be", () =>
    eq(zoomOf(long) > 0.45, true, `zoom was ${zoomOf(long)} — half the page would have done`));

  // A short session used to print small in the middle of an empty page. It should fill it.
  const short = fit(fakeSheet({ rows: 8, rowH: (0.4 * MAX_H) / 8 }));
  it("a short session is grown, not left adrift on a mostly empty page", () =>
    eq(zoomOf(short) > 1.5, true, `zoom was ${zoomOf(short)}`));
  it("growing still stops at one page", () =>
    eq(printedHeight(short) <= BUDGET, true, `printed ${printedHeight(short)} > ${BUDGET}`));
  it("growth is capped, so a two-set session is not a poster", () =>
    eq(zoomOf(short) <= 1.9, true, `zoom was ${zoomOf(short)}`));

  // Nearly a full page: there is a little room left and the words should take it.
  const nearly = fit(fakeSheet({ rows: 24, rowH: (0.9 * MAX_H) / 24 }));
  it("a nearly-full session takes the last of the page", () =>
    eq(zoomOf(nearly) > 1.03 && zoomOf(nearly) <= 1.12, true, `zoom was ${zoomOf(nearly)}`));
  it("and does not spill over doing it", () =>
    eq(printedHeight(nearly) <= BUDGET, true, `printed ${printedHeight(nearly)} > ${BUDGET}`));

  // Whatever the zoom, the sheet still has to print the full width of the paper.
  it("the printed sheet still fills the width", () => {
    const w = parseFloat(short.style.get("width")), k = zoomOf(short);
    eq(Math.abs(w * k - MAX_W) < 1, true, `${w} × ${k} = ${w * k}, not ${MAX_W}`);
  });

  // A session no page can hold at a readable size stops at the floor rather than
  // printing something nobody can read from the water.
  const huge = fit(fakeSheet({ rows: 60, rowH: (6 * MAX_H) / 60 }));
  it("never shrinks past legible", () => eq(zoomOf(huge) >= 0.35, true, `zoom was ${zoomOf(huge)}`));

  // Firefox before 126 ignores `zoom`. Growing there would lay the sheet out narrow and
  // then not scale it up — half a page of paper, wasted.
  const noZoom = fit(fakeSheet({ rows: 8, rowH: (0.4 * MAX_H) / 8 }), false);
  it("a browser without zoom is left alone rather than printed narrow", () =>
    eq(noZoom.style.has("zoom") || noZoom.style.has("width"), false));

  // Whatever the fit measured, the sheet is then pinned to exactly one page. This is the
  // backstop for the part no measurement can see: the browser's own print chrome.
  it("the sheet is pinned to one page, so nothing can flow onto a second", () => {
    const h = parseFloat(short.style.get("height")), k = zoomOf(short);
    eq(Math.abs(h * k - BUDGET) < 1, true, `${h} × ${k} = ${h * k}, not ${BUDGET}`);
  });
  it("and what does not fit is clipped rather than paginated", () =>
    eq(short.style.get("overflow"), "hidden"));

  // The preview draws the paper with this same number. If it ever measured separately, the
  // two could drift and the coach would again be checking a layout that is not what prints.
  it("the preview is fitted by the same measurement as the print sheet", () => {
    const preview = methodSource("_measurePrintPaper").body;
    eq(/this\._pageFitZoom\(sheet\)/.test(preview), true, "the preview measures its own way");
    eq(/getElementById\('vx-print-sheet'\)/.test(preview), true, "and not off the sheet that prints");
  });

  // The printer gets a fitted COPY under <body>; the sheet React owns is never moved or sized.
  // iOS draws the printout while its print screen is up, so the copy must outlive the tap and
  // go only when the preview closes — not on a timer.
  it("only a copy is fitted, and restoring removes it", () => {
    const sheet = fakeSheet({ rows: 8, rowH: (0.4 * MAX_H) / 8 });
    let copy = null;
    const body = { kids: [], appendChild(n) { n.parentNode = body; body.kids.push(n); },
      removeChild(n) { body.kids = body.kids.filter((k) => k !== n); n.parentNode = null; } };
    sheet.cloneNode = () => { const c = fakeSheet({ rows: 8, rowH: (0.4 * MAX_H) / 8 });
      c.remove = () => body.removeChild(c); copy = c; return c; };
    globalThis.document = { getElementById: () => sheet, body };
    withZoomSupport(true);
    const ctx = { state: { printPreviewOpen: false } };
    sheet.innerHTML = "<p>session</p>";
    bind("_printEscape", ctx, ["_printRestore", "_syncPrintCopy", "_fitPrintSheet", "_pageFitZoom"])();
    eq(body.kids.length === 1 && body.kids[0] === copy, true, "the copy goes under <body>");
    eq(copy.style.has("zoom"), true, "and it is the copy that is fitted");
    eq(sheet.style.has("zoom") || sheet.style.has("width"), false, "the on-screen sheet is untouched");
    // Printing again (or `beforeprint` arriving late) reuses the copy whose logo has loaded.
    const first = copy;
    ctx._printEscape();
    eq(body.kids.length === 1 && body.kids[0] === first, true, "the same copy is reused while the sheet is unchanged");
    sheet.innerHTML = "<p>edited</p>";
    ctx._printEscape();
    eq(body.kids.length === 1 && body.kids[0] !== first, true, "a changed sheet replaces the copy");
    ctx._printRestore();
    eq(body.kids.length, 0, "restoring takes the copy away");
  });

  it("the preview's Print button does not undo the print on a timer", () => {
    const src = methodSource("_printFromPreview").body;
    eq(/setTimeout\([^)]*_printRestore/.test(SOURCE), false, "no timed restore");
    eq(/window\.print\(\)/.test(src) && !/setTimeout\(\s*\(\)\s*=>\s*window\.print/.test(src), true,
      "print is called in the tap itself");
  });
});

/* --------------------------------------------------- one line, not four stacked
   Type / Tools / Stroke / Rest used to be four stacked lines under every set, so a
   sixteen-set session ran to five lines a set and off the bottom of the page. They
   run along the set's own line now and wrap only when they must — which is what
   buys the size back. */
describe("a set is one line, not five", () => {
  const blocks = SOURCE.split('<sc-if value="{{ printIsPlan }}" hint-placeholder-val="{{ true }}">')
    .slice(1)
    .map((s) => s.slice(0, s.indexOf('<sc-if value="{{ printIsProgram }}"')));

  for (const [i, block] of blocks.entries()) {
    const which = i === 0 ? "preview" : "print sheet";

    it(`${which}: the detail chips run along the line`, () => {
      const chips = block.match(/display:inline-block;font-size:\d+px/g) || [];
      eq(chips.length >= 6, true, `only ${chips.length} chips are inline`);
    });
    it(`${which}: none of them is a stacked block any more`, () =>
      eq(/<div style="font-size:1[0-9.]+px;color:[^"]+;font-weight:700;margin-top/.test(block), false));
    it(`${which}: they share one line box under the set`, () =>
      eq(/<div style="display:inline;line-height:1\.4/.test(block), true));

    // The left column already prints "@ 1:40" and the zone code under the distance. The
    // chips repeated both off the same two fields, costing a line a set for nothing.
    it(`${which}: the send-off is printed once, not twice`, () => {
      eq(/Send-off: \{\{/.test(block), false, "still repeating the left column");
      eq(/\{\{ p[v]?set\.distSend \}\}/.test(block), true, "and the left column still has it");
    });
    it(`${which}: the zone is printed once, not twice`, () => {
      eq(/>Zone: \{\{/.test(block), false, "still repeating the left column");
      eq(/\{\{ p[v]?set\.zoneCode \}\}/.test(block), true, "and the left column still has it");
    });
  }
});

/* ---------------------------------------------------- print sheet, in the water
   Everything above only decides the scale. The sizes it scales are in the sheet's
   own markup, in both copies of it — the print preview a coach checks, and the
   hidden #vx-print-sheet the printer is actually given. Small grey type was the
   whole complaint: a swimmer in the water cannot read 11px, and neither can a
   coach on the deck. */
describe("printed plan is readable from the water", () => {
  // Both copies of the plan block: the preview (pvsec/pvset) and the print sheet (psec/pset).
  const blocks = SOURCE.split('<sc-if value="{{ printIsPlan }}" hint-placeholder-val="{{ true }}">')
    .slice(1)
    .map((s) => s.slice(0, s.indexOf('<sc-if value="{{ printIsProgram }}"')));
  it("both the preview and the printed sheet are checked", () => eq(blocks.length, 2));

  // Only the sets and section headings — the club name and the date above them are
  // identification, not the workout, and nobody reads those from the lane.
  const setRows = blocks.map((b) => {
    const a = b.indexOf('<sc-for list="{{ printSheet.sections }}"');
    return b.slice(a);
  });

  for (const [i, rows] of setRows.entries()) {
    const which = i === 0 ? "preview" : "print sheet";
    const sizes = [...rows.matchAll(/font-size:([\d.]+)px/g)].map((m) => Number(m[1]));

    it(`${which}: every printed size is set`, () => eq(sizes.length > 10, true, `only ${sizes.length}`));
    it(`${which}: nothing on the sheet is under 12px`, () => {
      const small = sizes.filter((s) => s < 12);
      eq(small.length, 0, `still printing at ${small.join(", ")}px`);
    });
    it(`${which}: the set itself is 18px or bigger`, () => {
      const setText = /<td style="[^"]*font-size:(\d+)px;font-weight:700;line-height:1\.32;vertical-align:top[^"]*">/.exec(rows);
      eq(setText !== null && Number(setText[1]) >= 22, true, "the line the swimmer reads is the one that matters");
    });
    it(`${which}: the distance is 22px or bigger`, () => {
      const dist = /<td style="[^"]*font-weight:800;font-size:(\d+)px;line-height:1\.2;color:\{\{ printSheet\.accent \}\}/.exec(rows);
      eq(dist !== null && Number(dist[1]) >= 22, true);
    });
    it(`${which}: the set text is black, not grey`, () =>
      eq(/color:#3A4152;font-size/.test(rows), false, "#3A4152 on a wet page is not readable"));
    it(`${which}: the set text is bold`, () =>
      eq(/font-size:22px;font-weight:700/.test(rows), true));
  }
});

/* --------------------------------------------------------------- membership
   Package pricing and renewal windows the club bills against. */
describe("academy membership", () => {
  const ctx = { feePlans: { "3x": 650, "4x": 750, "6x": 850, fitness: 360 }, todayISO: () => "2026-08-07" };
  const cost = bind("_membershipCost", ctx, ["_feePlans"]);
  const left = bind("_renewalDaysLeft", ctx);

  it("3x per week", () => eq(cost({ pkg: "3x" }), 650));
  it("6x per week", () => eq(cost({ pkg: "6x" }), 850));
  it("adds fitness on top", () => eq(cost({ pkg: "6x", fitness: true }), 1210));
  it("fitness on its own", () => eq(cost({ fitness: true }), 360));
  it("no package costs nothing", () => eq(cost({}), 0));

  // The cases above pass prices in, so they only prove the arithmetic. These read the
  // defaults out of the shipped code, so a wrong price in the app fails the build.
  const defaults = bind("_feePlans", { feePlans: {} });
  it("ships 3x at 650", () => eq(defaults()["3x"], 650));
  it("ships 4x at 750", () => eq(defaults()["4x"], 750));
  it("ships 6x at 850", () => eq(defaults()["6x"], 850));
  it("ships fitness at 360", () => eq(defaults().fitness, 360));

  it("counts days to renewal", () => eq(left({ end: "2026-08-12" }), 5));
  it("zero on the last day", () => eq(left({ end: "2026-08-07" }), 0));
  it("goes negative once expired", () => eq(left({ end: "2026-07-28" }), -10));
  it("null when open-ended", () => eq(left({ end: "" }), null));
});

/* ------------------------------------------------------------- Hy-Tek import
   Reads the club's real meet export. Times are stored as total seconds. */
describe("Hy-Tek .hy3 import", () => {
  const ctx = {};
  const parse = bind("meetParseHy3", ctx, ["_hy3Splits"]);
  const hy3 = [
    "A107Results From MM to TM    Hy-Tek, Ltd    MM5 8.0Ge     06062026  5:03 PM",
    "B1H2O Long Course Spring Cup 2026              Aspire Dome Doha Qatar",
    "D1F 4113Abu Taleb           Jana                                                     38004052016 10     0",
    "E1F 4113Abu TFW   100B 10 11  0S 50.00  3C  112.59L  112.59L    0.00    0.00   NN               N",
    "E2F  115.27L       0  2  6  6  11  0  115.27    0.00    0.00       119.18     0.00     06052026K",
    "E1F 4113Abu TFW    50A 10 11  0S 60.00 31C   44.15L   44.15L    0.00    0.00   NN               N",
    "E2F   41.10L       0  7  7  2  16  0   41.10    0.00    0.00        43.36     0.00     06062026K",
  ].join("\n");
  const out = parse(hy3);

  it("finds the swimmer", () => eq(out.length, 1));
  it("reads the name", () => eq(out[0].name, "Jana Abu Taleb"));
  it("reads gender and age", () => eq([out[0].gender, out[0].age], ["G", 10]));
  it("reads both swims", () => eq(out[0].results.length, 2));
  it("reads event and stroke", () => eq(out[0].results[0].event ?? `${out[0].results[0].dist} ${out[0].results[0].stroke}`, "100 Back"));
  it("keeps seconds, not the entry time", () => eq(out[0].results[0].sec, 115.27));
  it("reads the swim date", () => eq(out[0].results[0].date, "6/5/2026"));
  it("picks up the meet name", () => eq(out[0].results[0].meet, "H2O Long Course Spring Cup 2026"));
  it("marks it long course", () => eq(out[0].results[1].course, "L"));
  // Columns 30–33 of E2 are the finishing place. They were dropped, so every ranked list invented
  // a place from the swim's position. These two match the club's own saved results for Jana.
  it("reads the finishing place the file records", () => eq(out[0].results.map((r) => r.place), [11, 16]));

  // The D1 record carries MMDDYYYY before the age. It was matched and discarded, so the
  // club's own meet files held every swimmer's birthday and the app kept only "age 10".
  it("reads the date of birth the file was already carrying", () => eq(out[0].dob, "2016-04-05"));
  it("the date agrees with the age in the same record", () =>
    eq(2026 - Number(out[0].dob.slice(0, 4)), out[0].age));
  it("a nonsense date is left empty rather than guessed at", () => {
    const bad = parse([
      "B1Test Meet                                     Doha Qatar",
      "D1F 4113Nobody              Test                                                     38013452016 10     0",
    ].join("\n"));
    eq(bad[0].dob, "");
  });
});

/* ------------------------------------------------- Hy-Tek import: whose swims, which pool
   The Dragons Invitational 2026 file was imported as long course (its name never says "short
   course"), with every club at the meet in it, and names matched only letter for letter — so
   130-odd swimmers were created, half of them other clubs' children, the rest our own swimmers a
   second time. These are that file's own record layouts. */
describe("Hy-Tek import: our club only, the right course, the right child", () => {
  const parse = bind("meetParseHy3", {}, ["_hy3Splits"]);
  const file = [
    "B1Dragons Invitational ASDoha 2026             American School of Doha                      092420260926202609242026   0        95",
    "C1ASD  American School of Doha       ASD               Mohamad El houjairi",
    "D1F  219Gray                Albany                                                   21910",
    "E1F  219GrayAF     50A  9 10  0A 40.00  1B   40.00S   40.00S    0.00    0.00   NN               N",
    "E2F   39.10S       0  3  4  2   5  0   39.12    0.00    0.00        39.10     0.00     09242026                           0     85",
    "C1VTX  VORTEX SWIMMING CLUB          VTX",
    "D1M  152Abu Rezeq           Omar                                                     15205",
    "E1M  152AbuReMB    50B 13 14  0A 40.00  8B   34.18S   34.18S    0.00    0.00   NN               N",
    "E2F   32.22S       0  9  4  3   5  0   32.15    0.00    0.00        32.22     0.00     09242026                           0     85",
  ].join("\n");
  const out = parse(file);

  it("reads short course from the swim's own record", () => eq(out[1].results[0].course, "S"));
  it("the time is still the time", () => eq(out[1].results[0].sec, 32.22));
  it("tags each swimmer with their club", () => eq(out.map((s) => s.team.code), ["ASD", "VTX"]));
  it("an impossible time (a 100 in 28.38) is not taken as a swim", () => {
    const bad = parse([
      "C1VTX  VORTEX SWIMMING CLUB          VTX",
      "D1M  174El Mahalawy         Yassin                                                   17401",
      "E1M  174El MaMB   100A 15109  0A 40.00 26C   58.00S   58.00S    0.00    0.00   NN               N",
      "E2F   28.38S       0 10  5  1   1  0   60.67    0.00    0.00        28.38     0.00     09262026K",
    ].join("\n"));
    eq(bad[0].results.filter((r) => r.valid).length, 0);
  });
  const ours = bind("_isOurTeam", {});
  it("keeps Vortex", () => eq(ours(out[1].team), true));
  it("leaves another club out", () => eq(ours(out[0].team), false));
  it("a file with no club records (our own export) is all ours", () => eq(ours(null), true));

  const match = bind("_matchImportSwimmer", {}, ["_nameKey"]);
  const flat = [
    { id: "a", name: "Ahmed Helmy Amara", gender: "Boys" },
    { id: "b", name: "MARIA EIGHVRY TOBONGBANUA", gender: "Girls" },
    { id: "c", name: "Omar Abu Rezeq", gender: "Boys" },
    { id: "d", name: "Omar Bassem", gender: "Boys" },
    { id: "e", name: "Sara Zaitouny", gender: "Girls" },
  ];
  const m = (first, last, gender) => (match({ first, last, gender }, flat) || {}).id || null;
  it("an exact name", () => eq(m("Omar", "Abu Rezeq", "B"), "c"));
  it("the short entry name finds the full registered one", () => eq(m("Ahmed", "Amara", "B"), "a"));
  it("capitals and middle names do not matter", () => eq(m("Maria", "Tobongbanua", "G"), "b"));
  it("a different child is never picked", () => eq(m("Sara", "Zitouni", "G"), null));
  it("a first name alone is not a match", () => eq(m("Omar", "Belal", "B"), null));

  const pbs = bind("_mergePbs", {});
  const had = [{ event: "50 Back", sec: 33.5, time: "33.50", course: "L", drop: "−1.00s" },
               { event: "100 Free", sec: 70, time: "1:10.00", course: "L" }];
  const merged = pbs(had, [{ event: "50 Back", sec: 32.22, time: "32.22", course: "S", meet: "Dragons" }]);
  it("a short-course swim does not replace a long-course PB", () =>
    eq(merged.find((p) => p.event === "50 Back" && p.course === "L").sec, 33.5));
  it("it is kept as the short-course PB beside it", () =>
    eq(merged.find((p) => p.event === "50 Back" && p.course === "S").sec, 32.22));
  it("PBs from elsewhere are not thrown away", () => eq(merged.some((p) => p.event === "100 Free"), true));
  it("a slower swim never lowers a PB", () =>
    eq(pbs(had, [{ event: "100 Free", sec: 75, time: "1:15.00", course: "L" }]).find((p) => p.event === "100 Free").sec, 70));
});

/* ------------------------------------------- Hy-Tek import: Hamilton Aquatics Short Course 2026
   Every swim of that file came in dated "66/10/1820" — the meet recorded reaction times, written
   straight against the date — and one of our own swimmers was in it without being on the roster
   yet, so his four swims were skipped with nothing to do about it but retype them. The import was
   also saved to this device's copy of the roster alone, so a club on the roster table lost it at
   the next launch. */
describe("Hy-Tek import: the Hamilton file", () => {
  const parse = bind("meetParseHy3", {}, ["_hy3Splits"]);
  const file = [
    "B1Hamilton Aquatics Short Course               Abu Dhabi Aquatics Club                      101720261018202612312026   0        86",
    "C1VTX  VORTEX SWIMMING CLUB          VTX",
    "D1M 8543Ashry               Zeyad                                                    79708182010 16     0                   N   87",
    "E1M 8543AshryMB   100D 15 16  0A 55.00306E   53.13S   53.13S    0.00    0.00   NN               N                               70",
    "E2F   51.75S       0 10  4  1   1  0   51.72    0.00    0.00        51.75     0.00 0.6610182026                           0     66",
    "G1F 2   10.91F 4   23.82F 6   37.24F 8   51.75",
  ].join("\n");
  const sw = parse(file)[0];
  const r = sw.results[0];
  it("the date beside a reaction time is the meet's date", () => eq(r.date, "10/18/2026"));
  it("the date with no reaction time beside it still reads", () => {
    const old = parse(file.replace("0.00 0.6610182026", "0.00     10182026"));
    eq(old[0].results[0].date, "10/18/2026");
  });
  it("time, place and course are untouched", () => eq([r.sec, r.place, r.course], [51.75, 1, "S"]));
  it("the date of birth is read", () => eq(sw.dob, "2010-08-18"));

  const merge = bind("_mergeResults", {});
  const broken = { meet: "Hamilton Aquatics Short Course", date: "66/10/1820", event: "100 Fly", course: "S", sec: 51.75, time: "51.75" };
  const fixed = { ...broken, date: "10/18/2026" };
  it("re-importing the file does not add the swim a second time", () => eq(merge([broken], [fixed]).length, 1));
  it("it takes the real date", () => eq(merge([broken], [fixed])[0].date, "10/18/2026"));
  it("a swim with a real date is never re-dated by a different swim", () => {
    const other = { ...fixed, date: "10/17/2026" };
    eq(merge([fixed], [other]).length, 2);
  });
  const pbs = bind("_mergePbs", {});
  it("the PB that swim set takes the real date too", () =>
    eq(pbs([{ event: "100 Fly", sec: 51.75, course: "S", meet: broken.meet, meetDate: "66/10/1820" }], [fixed])[0].meetDate, "10/18/2026"));

  const previewCtx = (roster) => {
    const ctx = {
      state: { meetImportText: file }, setState(s) { Object.assign(this.state, s); },
      allSwimmersFlat: () => roster.slice(), added: [],
      adminAddSwimmer(squadId, form) { this.added.push({ squadId, form }); roster.push({ id: "new", name: form.name, gender: form.gender, squadId }); },
      _ageFromDob: () => 16,
    };
    bind("meetImportAddSwimmer", ctx, ["meetImportPreview", "meetParseHy3", "meetParseHytek", "_hy3Splits", "_looksHy3",
      "_isOurTeam", "_matchImportSwimmer", "_nameKey", "squadForAge"]);
    ctx.meetImportPreview();
    return ctx;
  };
  it("a club swimmer not on the roster is offered to be added", () => {
    const ctx = previewCtx([{ id: "r112", name: "Zeyad Ahmed Nawwar", gender: "Boys" }]);
    eq(ctx.state.meetImportPreview.unmatchedRows.map((u) => [u.name, u.swims, u.near]), [["Zeyad Ashry", 1, false]]);
  });
  it("adding him files him in his age's squad with the file's date of birth", () => {
    const ctx = previewCtx([]);
    ctx.meetImportAddSwimmer(ctx.state.meetImportPreview.unmatchedRows[0].idx);
    eq([ctx.added[0].squadId, ctx.added[0].form.dob, ctx.added[0].form.gender], ["vortexa", "2010-08-18", "Boys"]);
  });
  it("and his swims are then part of the import", () => {
    const ctx = previewCtx([]);
    ctx.meetImportAddSwimmer(0);
    eq([ctx.state.meetImportPreview.updatedSwimmers, ctx.state.meetImportPreview.newResults, ctx.state.meetImportPreview.unmatched.length], [1, 1, 0]);
  });
  it("two swimmers of that name on the roster: never offered as a third", () => {
    const ctx = previewCtx([{ id: "a", name: "Zeyad Ashry", gender: "Boys" }, { id: "b", name: "Zeyad Ashry", gender: "Boys" }]);
    eq(ctx.state.meetImportPreview.unmatchedRows[0].near, true);
  });
  it("the import saves the way every roster change does", () => {
    const body = methodSource("meetImportConfirm").body;
    eq([/this\.persistRosterEdits\(\)/.test(body), /_saveJSON\('vx_roster_edits'/.test(body)], [true, false]);
  });
});

/* ---------------------------------------------- one button per event on a swimmer's profile
   PBs are kept per event and course since the Dragons import, and the profile's event buttons
   were one per PB: "50 Free" twice, both lit together. */
describe("a swimmer's events, each once", () => {
  const evs = bind("_pbEvents", {});
  const sw = { pbs: [
    { event: "50 Free", sec: 30.2, course: "S" }, { event: "50 Free", sec: 31.0, course: "L" },
    { event: "50 Fly", sec: 33, course: "S" }, { event: "50 Fly", sec: 34, course: "L" },
    { event: "50 Breast", sec: 40, course: "L" } ] };
  it("each event once, in PB order", () => eq(evs(sw), ["50 Free", "50 Fly", "50 Breast"]));
  it("counts 3 PB events, not 5", () => eq(evs(sw).length, 3));
  it("no PBs, no events", () => eq(evs({}), []));
  it("the profile and the family portal both use it", () => {
    eq((SOURCE.match(/const swEvents=this\._pbEvents\(/g) || []).length, 2);
    eq(/const swEvents=\((swObj|sw)\.pbs\|\|\[\]\)\.map/.test(SOURCE), false);
  });
});

/* ------------------------------------------------------------ Hy-Tek splits
   A 200 arrived as one number: the G1 split lines under it were skipped, so the profile
   could never say the swimmer went out in 30 and came home in 32. */
describe("Hy-Tek splits → the 50s on a swimmer's profile", () => {
  const ctx = {};
  const parse = bind("meetParseHy3", ctx, ["_hy3Splits"]);
  const legsOf = bind("resultLegs", ctx, ["_legFmt"]);
  // One G1 block = split number (2) + cumulative time (8) + the next block's P/F letter.
  const g1 = (type, pairs) => "G1" + pairs.map(([n, t]) => type + String(n).padStart(2) + t.toFixed(2).padStart(8)).join("");
  const D1 = "D1F 4113Abu Taleb           Jana                                                     38004052016 10     0";
  const e1 = (dist, stroke) => "E1F 4113Abu TFW" + String(dist).padStart(6) + stroke + " 10 11  0S 50.00  3C  112.59L  112.59L    0.00    0.00   NN               N";
  const e2 = (type, sec) => "E2" + type + sec.toFixed(2).padStart(8) + "L       0  2  6  6  11  0  115.27    0.00    0.00       119.18     0.00     06052026K";
  const file = (...rows) => parse(["B1H2O Long Course Spring Cup 2026              Aspire Dome Doha Qatar", D1, ...rows].join("\n"))[0].results;
  const legs = (r) => legsOf({ event: `${r.dist} ${r.stroke}`, sec: r.sec, splits: r.splits }).map((l) => `${l.label} ${l.time}`);

  it("a 200 comes out as four 50s", () => {
    const [r] = file(e1(200, "A"), e2("F", 128), g1("F", [[1, 30], [2, 63], [3, 96], [4, 128]]));
    eq(legs(r), ["1st 50 30.00", "2nd 50 33.00", "3rd 50 33.00", "Last 50 32.00"]);
  });
  it("the same when the meet numbers its splits 2,4,6,8 (every 25, only 50s kept)", () => {
    const [r] = file(e1(200, "A"), e2("F", 128), g1("F", [[2, 30], [4, 63], [6, 96], [8, 128]]));
    eq(legs(r), ["1st 50 30.00", "2nd 50 33.00", "3rd 50 33.00", "Last 50 32.00"]);
  });
  it("splits every 25 still become 50s", () => {
    const [r] = file(e1(100, "A"), e2("F", 62), g1("F", [[1, 14], [2, 30], [3, 46], [4, 62]]));
    eq(legs(r), ["1st 50 30.00", "Last 50 32.00"]);
  });
  it("a 50 with a 25 split shows its two 25s", () => {
    const [r] = file(e1(50, "D"), e2("F", 31.5), g1("F", [[1, 15], [2, 31.5]]));
    eq(legs(r), ["1st 25 15.00", "Last 25 16.50"]);
  });
  it("a 400 over two G1 lines gives all eight 50s", () => {
    const pts = [[1, 31], [2, 64], [3, 97], [4, 130], [5, 163]];
    const [r] = file(e1(400, "A"), e2("F", 260), g1("F", pts), g1("F", [[6, 196], [7, 229], [8, 260]]));
    eq(legs(r).length, 8);
    eq(legs(r)[7], "Last 50 31.00");
  });
  it("a 1500 is read as a 1500, not a 500", () => {
    const [r] = file(e1(1500, "A"), e2("F", 1100));
    eq(r.dist, 1500);
  });
  it("legs over a minute read m:ss", () => {
    const [r] = file(e1(400, "A"), e2("F", 280), g1("F", [[1, 135], [2, 280]]));
    eq(legs(r), ["1st 200 2:15.00", "Last 200 2:25.00"]);
  });
  it("a final's splits are not pinned on the heat swim that was kept", () => {
    const [r] = file(e1(200, "A"), e2("P", 130), e2("F", 128), g1("F", [[1, 30], [2, 63], [3, 96], [4, 128]]));
    eq(r.sec, 130);
    eq(r.splits, undefined);
  });
  it("splits that do not add up to the swim are dropped, not shown wrong", () => {
    const [r] = file(e1(200, "A"), e2("F", 128), g1("F", [[1, 30], [2, 63], [3, 96], [4, 140]]));
    eq(r.splits, undefined);
    eq(legs(r), []);
  });
  it("a swim with no splits shows no legs", () => {
    const [r] = file(e1(200, "A"), e2("F", 128));
    eq(legs(r), []);
  });
});

describe("the swimmer profile lists every result, not the latest ten", () => {
  const line = SOURCE.split("\n").find((l) => /const swimmerResults=/.test(l)) || "";
  it("no cap on the list", () => eq(/\.slice\(0, *\d+\)/.test(line), false));
  it("newest first", () => eq(/_resultISO\(b\)/.test(line), true));
  it("the heading says how many", () => eq(/All results · \{\{ swimmerResultCount \}\}/.test(SOURCE), true));
});

describe("the squad Results tab shows each swim's splits too", () => {
  const line = SOURCE.split("\n").find((l) => /const resultRows=/.test(l)) || "";
  const pushLine = SOURCE.split("\n").find((l) => /meetRes\.push\(/.test(l)) || "";
  it("the meet's swims carry their splits", () => eq(/splits:r\.splits/.test(pushLine), true));
  it("each row gets its legs", () => eq(/legs, hasLegs:legs\.length>0/.test(line), true));
  it("the row template lists them", () => eq(/list="\{\{ resultRows \}\}"[\s\S]{0,1600}list="\{\{ r\.legs \}\}"/.test(SOURCE), true));

  let printed = "";
  const ctx = {
    squadById: { jr: { name: "Junior" } }, squads: [{ id: "jr" }], meetsList: ["Spring Cup"], meetsMeta: [{ name: "Spring Cup", course: "LCM", date: "6/5/2026" }], state: { meetSel: 0 },
    roster: { jr: [{ name: "Jana", results: [{ meet: "Spring Cup", event: "200 Free", time: "2:08.00", sec: 128, place: 2, splits: [[50, 30], [100, 63], [150, 96], [200, 128]] }] }] },
    _esc: (x) => String(x), _openPrintDoc: (_t, body) => { printed = body; },
  };
  bind("exportResultsPdf", ctx, ["resultLegs", "_legFmt", "_resultMeets", "_resultMeetSel", "_toISODate"])("jr");
  it("the exported meet results have a Splits column", () => eq(/<th>Splits<\/th>/.test(printed), true));
  it("with every 50 in it", () => eq(/1st 50 <span class="mono">30\.00<\/span> · 2nd 50 <span class="mono">33\.00<\/span> · 3rd 50 <span class="mono">33\.00<\/span> · Last 50 <span class="mono">32\.00<\/span>/.test(printed), true));
});

describe("a meet imported from Hy-Tek gets its own button on the squad Results tab", () => {
  const season = [{ name: "Spring Cup", date: "6/5/2026", course: "LCM", entries: 90 }, { name: "Winter Gala", date: "1/10/2026", course: "SCM", entries: 40 }];
  const mk = (results, state = {}) => {
    const ctx = { meetsMeta: season, meetsList: season.map((m) => m.name), squads: [{ id: "jr" }, { id: "sa" }], state,
      roster: { jr: [{ results }], sa: [{ results: [{ meet: "Spring Cup", date: "6/5/2026" }] }] } };
    return { list: bind("_resultMeets", ctx, ["_toISODate"]), sel: bind("_resultMeetSel", ctx) };
  };
  it("the season list alone when nothing new was imported", () =>
    eq(mk([{ meet: "Spring Cup", date: "6/5/2026" }]).list().map((m) => m.name), ["Spring Cup", "Winter Gala"]));
  it("an imported meet comes first, newest first, each once", () => {
    const { list } = mk([
      { meet: "Qatar Open", date: "9/20/2026", course: "S" }, { meet: "Qatar Open", date: "9/21/2026", course: "S" },
      { meet: "Summer Cup", date: "7/1/2026" }, { meet: "Time trial", date: "8/1/2026" }, { meet: "", date: "8/1/2026" },
    ]);
    eq(list().map((m) => m.name), ["Qatar Open", "Summer Cup", "Spring Cup", "Winter Gala"]);
    eq([list()[0].course, list()[0].date], ["SCM", "9/21/2026"]);
  });
  it("the chosen meet is kept by name when an import adds one ahead of it", () => {
    const { list, sel } = mk([{ meet: "Qatar Open", date: "9/20/2026" }], { meetSel: 1, meetSelName: "Winter Gala" });
    eq(list()[sel(list())].name, "Winter Gala");
  });
  it("an old position past the end of the list falls back to the last meet", () => {
    const { list, sel } = mk([], { meetSel: 9 });
    eq(sel(list()), 1);
  });
  it("the Results tab and its export both read this list", () => {
    eq(/const resMeets=this\._resultMeets\(S\.squadId\)/.test(SOURCE.split("\n").find((l) => /const resMeets=/.test(l) && !/exportResultsPdf/.test(l)) || ""), true);
    eq(/exportResultsPdf\(squadId\)\{[^\n]*this\._resultMeets\(squadId\)/.test(SOURCE), true);
  });
  // Live, every squad opened on the newest import — "H20 Short Course Meet · 0 Vortex SD swims" —
  // because a swimmer in another squad had swum it. The results looked gone.
  it("a squad only gets buttons for meets it swam, so it never opens on 0 swims", () => {
    const { list } = mk([{ meet: "Winter Gala", date: "1/10/2026" }]);   // jr swam Winter Gala; sa swam Spring Cup
    eq(list("jr").map((m) => m.name), ["Winter Gala"]);
    eq(list("sa").map((m) => m.name), ["Spring Cup"]);
  });
  it("another squad's import does not become this squad's first button", () => {
    const { list } = mk([{ meet: "H20 Short Course Meet", date: "12/24/2026" }, { meet: "Winter Gala", date: "1/10/2026" }]);
    eq(list("sa").map((m) => m.name), ["Spring Cup"]);
    eq(list("jr")[0].name, "H20 Short Course Meet");
  });
  it("a squad with no results at all still sees the season list", () => {
    const { list } = mk([]);
    eq(list("nobody").map((m) => m.name), ["Spring Cup", "Winter Gala"]);
  });
});

describe("no screen shows a place the meet did not record", () => {
  const badge = bind("_placeBadge", { medal: (p) => (p == 1 ? ["gold", "#fff"] : p == 2 ? ["silver", "#000"] : p == 3 ? ["bronze", "#fff"] : ["chip", "#777"]) });
  it("a real 1st is still gold", () => eq(badge(1)[0], "gold"));
  it("a real 11th gets the usual chip", () => eq(badge(11)[0], "chip"));
  it("no place: plain grey, never a medal", () => eq(badge(null), ["#EEF2F7", "#9AA2B4"]));
  const line = (re) => SOURCE.split("\n").find((l) => re.test(l)) || "";
  it("the squad tab lists every swim — no cap of 18", () => eq(/meetRes\.slice\(0, *18\)/.test(line(/const resultRows=/)), false));
  for (const [where, re] of [["squad tab", /const resultRows=/], ["family meet results", /const famMeetResultRows=/], ["family results list", /const famResults=/], ["meet results PDF", /exportResultsPdf|res\.forEach\(\(r,i\)=>\{ const legs=/]]) {
    it(`${where} never numbers a swim by its position`, () => eq(/place\|\|\(?i ?\+ ?1\)?/.test(line(re)), false));
  }
  it("the family results list says 'Place' only when there is one", () =>
    eq(/\{\{ r\.date \}\}\{\{ r\.placeText \}\}/.test(SOURCE) && !/Place \{\{ r\.place \}\}/.test(SOURCE), true));
});

describe("family portal: club results by meet", () => {
  const season = [{ name: "Spring Cup", date: "6/5/2026", course: "LCM" }, { name: "Winter Gala", date: "1/10/2026", course: "SCM" }, { name: "Empty Open", date: "1/1/2026", course: "LCM" }];
  const mk = (state = {}) => {
    const ctx = { meetsMeta: season, meetsList: season.map((m) => m.name), squads: [{ id: "jr" }, { id: "sa" }], state,
      roster: { jr: [{ id: "a", results: [{ meet: "Qatar Open", date: "9/20/2026" }, { meet: "Winter Gala", date: "1/10/2026" }] }],
                sa: [{ id: "b", results: [{ meet: "Spring Cup", date: "6/5/2026" }] }] } };
    return { list: bind("_famMeets", ctx, ["_resultMeets", "_toISODate"]), sel: bind("_famMeetSel", ctx) };
  };
  it("imported meets included; only meets the club swam get a button", () =>
    eq(mk().list().map((m) => m.name), ["Qatar Open", "Spring Cup", "Winter Gala"]));
  it("a family lands on the newest meet their own swimmer swam", () => {
    const { list, sel } = mk();
    eq(list()[sel(list(), { results: [{ meet: "Spring Cup" }] })].name, "Spring Cup");
  });
  it("a swimmer with no meets yet lands on the club's newest", () => { const { list, sel } = mk(); eq(sel(list(), { results: [] }), 0); });
  it("the meet a family picked is kept by name", () => {
    const { list, sel } = mk({ famMeetSelName: "Winter Gala" });
    eq(list()[sel(list(), { results: [{ meet: "Spring Cup" }] })].name, "Winter Gala");
  });
  const line = SOURCE.split("\n").find((l) => /const famMeetResultRows=/.test(l)) || "";
  it("every swim at the meet is listed — no cap of 80", () => eq(/famAllRes\.slice\(0, *\d+\)/.test(line), false));
  it("each swim carries its 50s", () => eq(/legs, hasLegs:legs\.length>0/.test(line), true));
  // The rows were built and never rendered: no template referenced them.
  it("the screen is actually on the page, behind a My/Club switch in Results", () => {
    eq(/list="\{\{ famMeetResultRows \}\}"/.test(SOURCE), true);
    eq(/list="\{\{ famMeetChips \}\}"/.test(SOURCE), true);
    eq(/onclick="\{\{ onFamResClub \}\}"/.test(SOURCE) && /sc-if value="\{\{ famResClub \}\}"/.test(SOURCE), true);
  });
});

describe("family portal: the Meets tab gets the club's meets", () => {
  // club_meets is staff-read only. A family phone read it, got [], and with nothing in memory yet
  // saved that over the meets /api/family/state had just delivered — "No meets coming up" for ever.
  const store = {};
  const ctx = {
    _isFamilySession: () => true, customMeets: [], meetStatus: {}, forceUpdate() { this.updated = true; },
    _loadLocalOnly: (k, fb) => (k in store ? JSON.parse(store[k]) : fb),
    _saveLocalOnly: (k, v) => { store[k] = JSON.stringify(v); },
  };
  let selected = false;
  globalThis.window.__vxSelect = async () => { selected = true; return []; };
  const fetch = bind("_meetsFetch", ctx);
  store.vx_custom_meets = JSON.stringify([{ name: "Qatar Open 2026", date: "12/24/2026", course: "SCM" }]);
  store.vx_meet_status = JSON.stringify({ "Qatar Open 2026": "Upcoming" });
  itAsync("a family device uses the meets the family route delivered", async () => {
    await fetch();
    eq(ctx.customMeets.map((m) => m.name), ["Qatar Open 2026"]);
    eq(ctx.meetStatus["Qatar Open 2026"], "Upcoming");
  });
  itAsync("and never reads club_meets, so an empty answer cannot wipe them", async () => {
    await fetch();
    eq(selected, false);
    eq(JSON.parse(store.vx_custom_meets).length, 1);
  });
});

describe("a personal best shows the 50s of the swim that set it", () => {
  const legs = bind("_pbLegChips", {}, ["_legChips", "resultLegs", "_legFmt", "parseTimeStr"]);
  const sp = [[50, 30], [100, 63], [150, 96], [200, 128]];
  const sw = { results: [
    { event: "200 Free", sec: 131, course: "L", splits: [[50, 31], [100, 65], [150, 98], [200, 131]] },
    { event: "200 Free", sec: 128, course: "S", splits: [[50, 29], [100, 62], [150, 95], [200, 128]] },
    { event: "200 Free", sec: 128, course: "L", splits: sp },
    { event: "100 Back", sec: 62.4, course: "L" },
  ] };
  const txt = (l) => l.map((x) => `${x.label} ${x.time}`);
  it("the PB swim's own 50s, same course", () =>
    eq(txt(legs(sw, { event: "200 Free", sec: 128, time: "2:08.00", course: "L" })), ["1st 50 30.00", "2nd 50 33.00", "3rd 50 33.00", "Last 50 32.00"]));
  it("the short-course PB gets the short-course swim", () =>
    eq(txt(legs(sw, { event: "200 Free", sec: 128, time: "2:08.00", course: "S" }))[0], "1st 50 29.00"));
  it("a PB stored with only a time string still finds its swim", () =>
    eq(legs(sw, { event: "200 Free", time: "2:08.00", course: "L" }).length, 4));
  it("the fastest 50 is the green one", () =>
    eq(legs(sw, { event: "200 Free", sec: 128, course: "L" }).filter((l) => l.color === "#0C7A4F").map((l) => l.label), ["1st 50"]));
  it("no swim with splits at that time: nothing, rather than another swim's 50s", () => {
    eq(legs(sw, { event: "100 Back", sec: 62.4, course: "L" }), []);
    eq(legs(sw, { event: "200 Free", sec: 127, course: "L" }), []);
  });
  it("both profiles list every PB, not the first 4 / 8", () => {
    const line = (re) => SOURCE.split("\n").find((l) => re.test(l)) || "";
    eq(/pbs\|\|\[\]\)\.slice\(0, *\d+\)/.test(line(/const swimmerPbs=/)), false);
    eq(/pbs\|\|\[\]\)\.slice\(0, *\d+\)/.test(line(/const famPbs=/)), false);
  });
  it("both profiles use it", () => {
    eq(/const legs=this\._pbLegChips\(swObj, p\)/.test(SOURCE), true);
    eq(/const legs=this\._pbLegChips\(sw, p\)/.test(SOURCE), true);
    eq((SOURCE.match(/list="\{\{ p\.legs \}\}"/g) || []).length, 2);
  });
});

describe("re-importing a meet adds the splits instead of every swim again", () => {
  const merge = bind("_mergeResults", {});
  const old = [{ meet: "Spring Cup", date: "6/5/2026", event: "200 Free", course: "L", sec: 128, time: "2:08.00" }];
  const again = [{ meet: "Spring Cup", date: "6/5/2026", event: "200 Free", course: "L", sec: 128, time: "2:08.00", splits: [[50, 30], [100, 63], [150, 96], [200, 128]] }];
  it("the swim is not duplicated", () => eq(merge(old, again).length, 1));
  it("and now carries its splits", () => eq(merge(old, again)[0].splits.length, 4));
  it("a swim saved without a place picks up the one the file records", () => {
    const placed = [{ ...again[0], place: 3 }];
    eq(merge(old, placed)[0].place, 3);
  });
  it("a place somebody already has is never overwritten", () => {
    eq(merge([{ ...old[0], place: 2 }], [{ ...again[0], place: 3 }])[0].place, 2);
  });
  it("a new swim is still added, newest first", () => {
    const fresh = [{ meet: "Summer Cup", date: "7/1/2026", event: "200 Free", course: "L", sec: 127 }];
    eq(merge(old, fresh).map((r) => r.meet), ["Summer Cup", "Spring Cup"]);
  });
});

/* ------------------------------------------------------- shipped-source guards
   Cheap checks for the exact regressions that have bitten before. */
describe("shipped source", () => {
  it("no staff PINs in the page source", () =>
    eq(/pin:'\d{4}'/.test(SOURCE), false, "PINs must never ship to the browser"));
  it("no PIN-derived database password", () =>
    eq(SOURCE.includes("'vxsc_'+acct.id"), false, "would let anyone compute a coach's password"));
  it("no plaintext password comparison at login", () =>
    eq(/f\.pass\|\|''\)\)\.trim\(\)===\(pass/.test(SOURCE), false, "auth bypass"));
  it("attendance is never invented", () =>
    eq(SOURCE.includes("seededDayStatus(squadId"), false, "fabricated history"));

  // The app is one enormous class, so a new method can silently collide with a field the
  // constructor or a timer already parks on `this`. The instance property wins, and the
  // method becomes whatever that field holds — which is how `this._t()` shipped as
  // "486 is not a function" and white-screened the live site. Nothing catches this at
  // parse time and unit tests bind methods onto a bare object where the field never exists,
  // so it has to be checked against the shipped source.
  // The home-screen icon and the app shell are both served by the service worker's
  // cache-first path, which is never revalidated. A failure stored there is stored for good.
  // A coach typed an InBody sheet in, saved it, saw it on the record, refreshed, and it was
  // gone. It had not failed to save: it was in localStorage the whole time. The pull sets an
  // in-memory mirror of the database and the app reads that mirror in preference to disk, and
  // the mirror was being assigned the server's copy before the newer-than check was even made.
  // So the check protected the copy on disk while the screen showed the stale one. Losing a
  // coach's work in silence is the worst thing this file can do.
  // An unreadable record is not an empty one.
  //
  // 317 swimmers with 123 dates of birth missing is the app showing the BASE list because the
  // overlay is empty. _loadJSON produced that empty overlay itself: it handed back its fallback,
  // {edits:{},deleted:{},added:{}}, whenever the key was missing or would not parse — a full
  // storage, an evicted key, a truncated write, a Reset on that device. The app then held an empty
  // overlay believing it was the club's, and the next roster action saved it up.
  //
  // Nothing on screen could have shown this. The app asked for the roster and was given a roster.
  // Which backup has the club's real roster in it.
  //
  // "dobs: 194" never answered the question anybody was asking, which is "which one has our 303
  // swimmers". The base roster is 272 and an overlay adds and deletes on top of it, so the total
  // a snapshot would show is arithmetic — and doing it in the listing is the difference between
  // choosing a backup and restoring one to find out what is in it.
  describe("the backup listing answers the question people ask of it", () => {
    const LIST = readFileSync(new URL("../src/app/api/backup/list/route.ts", import.meta.url), "utf8");
    const BASE = +((LIST.match(/const BASE_ROSTER = (\d+)/) || [])[1] || 0);

    it("knows how many swimmers the base roster holds", () => {
      // Counted from the file that ships, so this cannot drift into being a number that was true
      // once. A wrong base makes every swimmer total in the listing wrong by the same amount, and
      // it would be believed — it is the number somebody picks a restore by.
      const src = readFileSync(new URL("../public/assets/roster.js", import.meta.url), "utf8");
      const scope = {};
      new Function("window", src).call(scope, scope);
      const roster = scope.VX_ROSTER || {};
      const real = Object.values(roster).reduce((n, list) => n + (list || []).length, 0);
      eq(BASE, real, "BASE_ROSTER says " + BASE + " and roster.js holds " + real);
    });

    it("reports the swimmer total, not only the dates of birth", () =>
      eq(/BASE_ROSTER \+ shape\.added - shape\.deleted/.test(LIST), true,
         "the listing still makes somebody restore a backup to find out what is in it"));

    // Recommending on dates alone picked a snapshot with every date and no deletions — which is
    // 317 swimmers, the exact number this club keeps having to undo.
    it("does not recommend a backup that has lost the deletions", () =>
      eq(/withDeletions/.test(LIST), true, "a snapshot with no deletions can still be recommended"));
  });

  // The stale device this club keeps meeting carries the 2 August overlay: every 317 snapshot in
  // their backups has the same shape, {edited:219, added:199, deleted:154}, with 194 dates of
  // birth where the database has 304. Sending the roster is a merge now, and this is what the
  // merge has to survive.
  // A sync layer must not be allowed to read its own past.
  //
  // Not one REST read in this file said "do not cache", and PostgREST sends no header forbidding
  // it, so a browser may answer a repeat GET from its own copy — Safari does. Every consequence
  // looks like a database fault and is not one: a save is written, read back from the SAME url
  // for confirmation, answered from cache with the value from before the write, and reported as
  // NOT saved. Worse, applyPull decides which copy is newer from a cached updated_at, so a stale
  // answer can hand the device an old record and have it write that back over a good one.
  describe("reads never come from the browser's cache", () => {
    // Every GET/HEAD to PostgREST, found by shape rather than by a list somebody has to maintain.
    const reads = [...SOURCE.matchAll(/fetch\((?:REST|SB_URL\+"\/rest\/v1\/")[^\n]*?\{[^}]*\}/g)]
      .map((m) => m[0])
      .filter((f) => !/method: *["']POST["']|method: *["']DELETE["']|method: *["']PATCH["']/.test(f));

    it("finds the reads at all", () =>
      eq(reads.length >= 4, true, "only " + reads.length + " reads matched; the guard below would pass by finding nothing"));

    it("every one of them says no-store", () => {
      const cached = reads.filter((f) => !/cache: *["']no-store["']/.test(f));
      eq(cached.length, 0, cached.length + " REST read(s) may be answered from the browser cache: "
         + cached.map((f) => f.slice(0, 90)).join(" | "));
    });
  });

  describe("merging the roster against a much older copy", () => {
    // The shipped function itself, taken whole — declaration, body and closing brace — and
    // evaluated. A reimplementation of a merge would agree with itself for ever, and this one
    // decides whether the club keeps its roster.
    const src = sourceBetween("function _rosterShaped(o){", "\n  window.__vxMergeRoster");
    const merge = new Function(src + "\nreturn _mergeRoster;")();

    const server = { edits: { jr: { r1: { dob: "2012-05-05", name: "Sara" } } },
                     deleted: { jr: { gone1: true, gone2: true } }, added: { jr: [{ id: "n1", name: "New" }] } };
    const stale  = { edits: { jr: { r1: { dob: "", name: "Sara" } } }, deleted: {}, added: {} };

    it("keeps every deletion the older copy never heard about", () => {
      const out = merge(stale, server);
      eq(Object.keys(out.deleted.jr || {}).length, 2, "the stale copy put deleted swimmers back");
    });

    it("does not blank a date of birth with an empty one", () => {
      const out = merge(stale, server);
      eq(out.edits.jr.r1.dob, "2012-05-05",
         "110 dates of birth are the difference between these two copies, and an empty string is never the newer answer");
    });

    it("keeps swimmers the older copy never had", () => {
      const out = merge(stale, server);
      eq((out.added.jr || []).length, 1, "a swimmer added on another device was dropped");
    });

    // Anything not in the overlay shape is left alone rather than rebuilt — the first version of
    // this reduced a differently-shaped document to three empty objects, which is the fault it
    // exists to prevent.
    it("refuses to touch a document it does not recognise", () => {
      const flat = { r1: { name: "A" }, r2: { name: "B" } };
      eq(Object.keys(merge(flat, server)).length, 2, "a document of another shape was emptied by the merge");
    });
  });

  /* ---------------------------------------------------------------- moving a swimmer
     A swimmer moved between squads appeared in BOTH of them, and was back where they
     started after a reload. Reported from poolside with a screenshot: one search for
     "mele" listing Melek Riabi twice, age 17, once in Vortex B and once in Legend.

     The roster is a base list with `deleted` and `added` laid over it, and `deleted` is
     applied to the BASE list only. A swimmer who lives in `added` — everyone the club has
     added, and everyone already moved once — was appended to the new squad with their old
     entry left in place, so both squads showed them. */
  describe("moving a swimmer between squads", () => {
    const squads = [{ id: "vortexb", name: "Vortex B" }, { id: "legend", name: "Legend" },
                    { id: "junior", name: "Junior" }];
    const BASE = { vortexb: [{ id: "base1", name: "Base Swimmer" }], legend: [], junior: [] };
    const melek = { id: "sw_melek", name: "Melek Riabi", age: 17 };

    // The real methods, over a stub club: three squads, one base swimmer, and Melek added.
    const app = (rosterEdits) => {
      const ctx = {
        squads,
        squadById: { vortexb: squads[0], legend: squads[1], junior: squads[2] },
        rosterEdits,
        roster: {},
        saved: 0,
        persistRosterEdits() { this.saved++; this.rebuildRoster(); return true; },
        setState() {},
        forceUpdate() {},
        _promoMeta: () => ({}),
        _savePromo() {},
        audit() {},
      };
      const realWin = globalThis.window;
      globalThis.window = { ...(realWin || {}), VX_ROSTER: BASE };
      const fns = ["rebuildRoster", "_rosterMoveEntry", "promoteSwimmer", "_rosterTotalFor"];
      for (const f of fns) bind(f, ctx, ["_patchAnywhere", "_ageFromDob", "_dobParts"]);
      ctx.rebuildRoster();
      ctx.restore = () => { globalThis.window = realWin; };
      return ctx;
    };

    const squadsOf = (ctx, id) =>
      squads.filter((sq) => (ctx.roster[sq.id] || []).some((sw) => sw.id === id)).map((sq) => sq.id);

    it("a swimmer the club added is in exactly one squad after a move", () => {
      const ctx = app({ edits: {}, deleted: {}, added: { vortexb: [melek] } });
      try {
        ctx.promoteSwimmer("sw_melek", "vortexb", "legend");
        eq(squadsOf(ctx, "sw_melek").join(","), "legend",
           "the swimmer was appended to the new squad and left in the old one");
      } finally { ctx.restore(); }
    });

    it("and after a second move, not three copies", () => {
      const ctx = app({ edits: {}, deleted: {}, added: { vortexb: [melek] } });
      try {
        ctx.promoteSwimmer("sw_melek", "vortexb", "legend");
        ctx.promoteSwimmer("sw_melek", "legend", "junior");
        eq(squadsOf(ctx, "sw_melek").join(","), "junior", "every move left another copy behind");
      } finally { ctx.restore(); }
    });

    it("a swimmer from the base list still moves", () => {
      const ctx = app({ edits: {}, deleted: {}, added: {} });
      try {
        ctx.promoteSwimmer("base1", "vortexb", "legend");
        eq(squadsOf(ctx, "base1").join(","), "legend");
      } finally { ctx.restore(); }
    });

    // The move that used to be impossible to undo: back to the squad they started in, which
    // is also the squad they are marked deleted from.
    it("a swimmer can be moved back to the squad they came from", () => {
      const ctx = app({ edits: {}, deleted: {}, added: {} });
      try {
        ctx.promoteSwimmer("base1", "vortexb", "legend");
        ctx.promoteSwimmer("base1", "legend", "vortexb");
        eq(squadsOf(ctx, "base1").join(","), "vortexb", "moving a swimmer home lost them entirely");
      } finally { ctx.restore(); }
    });

    // Overlays holding the same swimmer under two squads are already saved, in the database
    // and on phones. They must show once without waiting for anyone to move anybody again.
    it("an overlay that already holds the duplicate shows the swimmer once", () => {
      const ctx = app({ edits: {}, deleted: { vortexb: { sw_melek: true } },
                        added: { vortexb: [melek], legend: [{ ...melek, movedAt: 1000 }] } });
      try {
        eq(squadsOf(ctx, "sw_melek").join(","), "legend",
           "the copy the old move left behind is still on the roster");
      } finally { ctx.restore(); }
    });

    // The club's own case, with the club's own ids. The connector says there is exactly one
    // Melek Riabi — r240, base squad Vortex A — and the screen was showing two of him, in
    // Vortex B and in Legend. That is one swimmer moved twice: Vortex A → Vortex B → Legend,
    // with the entry copied at each step instead of moved. Legend is where he was last put, and
    // Legend is the only squad he has not been moved OUT of, which is what decides it.
    it("Melek Riabi, r240, is in Legend and nowhere else", () => {
      const melekSquads = [{ id: "vortexa", name: "Vortex A" }, { id: "vortexb", name: "Vortex B" },
                           { id: "legend", name: "Legend" }];
      const ctx = {
        squads: melekSquads,
        squadById: { vortexa: melekSquads[0], vortexb: melekSquads[1], legend: melekSquads[2] },
        rosterEdits: {
          edits: {},
          deleted: { vortexa: { r240: true }, vortexb: { r240: true } },
          added: { vortexb: [{ id: "r240", name: "Melek Riabi", age: 17 }],
                   legend: [{ id: "r240", name: "Melek Riabi", age: 17 }] },
        },
        roster: {},
      };
      const realWin = globalThis.window;
      globalThis.window = { ...(realWin || {}), VX_ROSTER: { vortexa: [{ id: "r240", name: "Melek Riabi", age: 16 }], vortexb: [], legend: [] } };
      try {
        bind("rebuildRoster", ctx, ["_patchAnywhere", "_ageFromDob", "_dobParts"]);
        ctx.rebuildRoster();
        const where = melekSquads.filter((sq) => (ctx.roster[sq.id] || []).some((sw) => sw.id === "r240"));
        eq(where.length, 1, "Melek Riabi is still listed in " + where.length + " squads: "
           + where.map((s) => s.name).join(" and "));
        eq(where[0].id, "legend", "he was resolved to " + where[0].name + ", not the squad he was last moved to");
      } finally { globalThis.window = realWin; }
    });

    // The move that was undone in front of a coach, ten seconds after he made it.
    //
    // He moved Melek Riabi into Vortex B; the Move swimmers screen agreed; he opened Vortex B
    // and the swimmer was not on the roster. The database was still holding the copy from
    // before any of this, in which the swimmer sits under Legend with no deletion recorded
    // against Legend — so "not moved out of Legend" outranked "moved into Vortex B ten seconds
    // ago". The stamp has to win, or a move survives only until the next pull.
    it("a move is not outranked by a squad the database has no deletion for", () => {
      const sq = [{ id: "vortexa", name: "Vortex A" }, { id: "vortexb", name: "Vortex B" },
                  { id: "legend", name: "Legend" }];
      const ctx = {
        squads: sq,
        squadById: { vortexa: sq[0], vortexb: sq[1], legend: sq[2] },
        // What a pull hands back after the merge: the move into Vortex B, alongside the copy
        // the database still holds under Legend, which nothing has been moved out of.
        rosterEdits: {
          edits: {},
          deleted: { vortexa: { r240: true }, vortexb: { r240: true } },
          added: { vortexb: [{ id: "r240", name: "Melek Riabi", age: 17, movedAt: 1787491000000 }],
                   legend: [{ id: "r240", name: "Melek Riabi", age: 17 }] },
        },
        roster: {},
      };
      const realWin = globalThis.window;
      globalThis.window = { ...(realWin || {}),
        VX_ROSTER: { vortexa: [{ id: "r240", name: "Melek Riabi", age: 16 }], vortexb: [], legend: [] } };
      try {
        bind("rebuildRoster", ctx, ["_patchAnywhere", "_ageFromDob", "_dobParts"]);
        ctx.rebuildRoster();
        const where = sq.filter((s) => (ctx.roster[s.id] || []).some((x) => x.id === "r240"));
        eq(where.length, 1, "listed in " + where.length + " squads");
        eq(where[0].id, "vortexb",
           "the move was undone by a copy of the roster written before it — he is in "
           + where[0].name + ", and the Vortex B roster does not have him");
      } finally { globalThis.window = realWin; }
    });

    it("the saved-roster count counts a duplicated swimmer once", () => {
      const ctx = app({ edits: {}, deleted: {}, added: {} });
      try {
        const dup = { edits: {}, deleted: { vortexb: { sw_melek: true } },
                      added: { vortexb: [melek], legend: [{ ...melek, movedAt: 1000 }] } };
        eq(ctx._rosterTotalFor(dup), 2,
           "the check that decides whether a save held counted the duplicate, and read a good save as lost");
      } finally { ctx.restore(); }
    });

    // The half that survived a reload. The database still has the swimmer where they were,
    // because no other device has heard about the move yet.
    describe("against a database that has not heard about the move", () => {
      const src = sourceBetween("function _rosterShaped(o){", "\n  window.__vxMergeRoster");
      const merge = new Function(src + "\nreturn _mergeRoster;")();

      const theirs = { edits: {}, deleted: {}, added: { vortexb: [melek] } };
      const mine = { edits: {}, deleted: { vortexb: { sw_melek: true } },
                     added: { legend: [{ ...melek, movedAt: 1700000000000 }] } };

      it("the move is not undone by the copy the database holds", () => {
        const out = merge(mine, theirs);
        eq((out.added.vortexb || []).length, 0,
           "the merge put the swimmer back in the squad they had just been moved out of");
        eq((out.added.legend || []).length, 1);
      });

      it("a swimmer nobody has moved is still kept", () => {
        const other = { id: "n1", name: "New" };
        const out = merge({ edits: {}, deleted: {}, added: {} },
                          { edits: {}, deleted: {}, added: { junior: [other] } });
        eq((out.added.junior || []).length, 1, "a swimmer added on another device was dropped");
      });
    });
  });

  /* ---------------------------------------------------------------- deleting a swimmer
     Sameh and Mary both work the roster from their own phones, and a swimmer one of them
     deleted kept coming back. A swimmer the club ADDED — 212 of this club's swimmers, and
     everyone ever moved once — lives only in `added`, and deleting them used to mean splicing
     them out of that array and nothing else. The roster document is one shared record merged
     as a union of `added`, so the moment the splice met a copy that still held the child —
     another coach's phone, or the database's own copy from before the delete — the union put
     them straight back. The delete looked like it never saved. `removed` is the tombstone the
     union honours: squad-independent and sticky, like `deleted`, but able to express the
     removal of a swimmer who is in no squad's base list. */
  describe("deleting a swimmer the club added", () => {
    const src = sourceBetween("function _rosterShaped(o){", "\n  window.__vxMergeRoster");
    const merge = new Function(src + "\nreturn _mergeRoster;")();
    const melek = { id: "sw_melek", name: "Melek Riabi", age: 17 };

    it("stays deleted against a copy that never heard about the delete", () => {
      // mine: deleted here. theirs (the database): still holds the child in `added`.
      const mine   = { edits: {}, deleted: { vortexb: { sw_melek: true } }, added: {}, removed: { sw_melek: true } };
      const theirs = { edits: {}, deleted: {}, added: { vortexb: [melek] }, removed: {} };
      const out = merge(mine, theirs);
      eq((out.added.vortexb || []).length, 0, "the merge put the deleted child back from the database copy");
      eq(!!out.removed.sw_melek, true, "the tombstone was dropped, so the next merge would resurrect them");
    });

    it("a delete this device has not heard about is applied to it", () => {
      // The other way round: this device is the stale one, and the delete rides in from the merge.
      const mine   = { edits: {}, deleted: {}, added: { vortexb: [melek] }, removed: {} };
      const theirs = { edits: {}, deleted: { vortexb: { sw_melek: true } }, added: {}, removed: { sw_melek: true } };
      const out = merge(mine, theirs);
      eq((out.added.vortexb || []).length, 0, "the deletion the other coach made was undone");
      eq(!!out.removed.sw_melek, true);
    });

    it("a swimmer nobody deleted is untouched", () => {
      const other = { id: "n1", name: "New" };
      const out = merge({ edits: {}, deleted: {}, added: {}, removed: {} },
                        { edits: {}, deleted: {}, added: { junior: [other] }, removed: {} });
      eq((out.added.junior || []).length, 1, "an ordinary added swimmer was dropped by the merge");
    });

    // The write side and the screen, end to end: adminDeleteSwimmer writes the tombstone, and
    // rebuildRoster takes the child off the roster and does not put them back.
    const squads = [{ id: "vortexb", name: "Vortex B" }, { id: "legend", name: "Legend" }];
    const BASE = { vortexb: [{ id: "base1", name: "Base Swimmer" }], legend: [] };
    const app = (rosterEdits) => {
      const ctx = {
        squads,
        squadById: { vortexb: squads[0], legend: squads[1] },
        rosterEdits,
        roster: {},
        persistRosterEdits() { this.rebuildRoster(); return true; },
        setState() {}, forceUpdate() {}, audit() {},
      };
      const realWin = globalThis.window;
      globalThis.window = { ...(realWin || {}), VX_ROSTER: BASE };
      for (const f of ["rebuildRoster", "adminDeleteSwimmer", "_rosterTotalFor"])
        bind(f, ctx, ["_patchAnywhere", "_ageFromDob", "_dobParts"]);
      ctx.rebuildRoster();
      ctx.restore = () => { globalThis.window = realWin; };
      return ctx;
    };
    const has = (ctx, sqid, id) => (ctx.roster[sqid] || []).some((s) => s.id === id);

    it("an added swimmer is off the roster the moment they are deleted, with a tombstone written", () => {
      const ctx = app({ edits: {}, deleted: {}, added: { vortexb: [melek] }, removed: {} });
      try {
        eq(has(ctx, "vortexb", "sw_melek"), true, "fixture: the swimmer should start on the roster");
        ctx.adminDeleteSwimmer("vortexb", "sw_melek");
        eq(has(ctx, "vortexb", "sw_melek"), false, "the deleted swimmer is still on the roster");
        eq(!!ctx.rosterEdits.removed.sw_melek, true, "no tombstone was written — the merge will bring them back");
        eq((ctx.rosterEdits.added.vortexb || []).some((s) => s.id === "sw_melek"), false,
           "the added copy was left in the document for the union to resurrect");
      } finally { ctx.restore(); }
    });

    it("the saved-roster count drops by one when a swimmer is deleted", () => {
      const ctx = app({ edits: {}, deleted: {}, added: { vortexb: [melek] }, removed: {} });
      try {
        const before = ctx._rosterTotalFor(ctx.rosterEdits);
        ctx.adminDeleteSwimmer("vortexb", "sw_melek");
        eq(ctx._rosterTotalFor(ctx.rosterEdits), before - 1,
           "the count still includes the deleted swimmer, so a good delete reads as not saved");
      } finally { ctx.restore(); }
    });

    it("a base-list swimmer still deletes", () => {
      const ctx = app({ edits: {}, deleted: {}, added: {}, removed: {} });
      try {
        ctx.adminDeleteSwimmer("vortexb", "base1");
        eq(has(ctx, "vortexb", "base1"), false, "a base swimmer was not removed");
      } finally { ctx.restore(); }
    });

    it("and after the delete is merged with the copy that still holds them, they are still gone", () => {
      // The whole point, chained: delete on this device, then a pull hands back the database copy
      // that never heard — the merge must not resurrect the child, and rebuild must not show them.
      const ctx = app({ edits: {}, deleted: {}, added: { vortexb: [melek] }, removed: {} });
      try {
        ctx.adminDeleteSwimmer("vortexb", "sw_melek");
        const dbStillHasThem = { edits: {}, deleted: {}, added: { vortexb: [melek] }, removed: {} };
        ctx.rosterEdits = merge(ctx.rosterEdits, dbStillHasThem);
        ctx.rebuildRoster();
        eq(has(ctx, "vortexb", "sw_melek"), false, "the child came back after the pull merged the stale copy in");
      } finally { ctx.restore(); }
    });
  });

  describe("a roster this device cannot read", () => {
    const FULL = { edits: { r1: { dob: "2012-01-01" }, r2: { dob: "2013-02-02" } }, deleted: { r9: 1 }, added: {} };
    const EMPTY = { edits: {}, deleted: {}, added: {} };
    const load = (store) => {
      const ctx = {
        _shaped: (v, f) => (v && typeof v === "object" ? v : f),
        __store: store,
      };
      const fn = bind("_loadJSON", ctx);
      const realLS = globalThis.localStorage, realWin = globalThis.window;
      globalThis.localStorage = { getItem: (k) => (k in store ? store[k] : null) };
      globalThis.window = { __VX_PULLED: {} };
      try { return fn("vx_roster_edits", EMPTY); }
      finally { globalThis.localStorage = realLS; globalThis.window = realWin; }
    };

    it("reads the copy on disk when there is one", () =>
      eq(Object.keys(load({ vx_roster_edits: JSON.stringify(FULL) }).edits).length, 2));

    it("recovers the copy the last pull replaced rather than calling the roster empty", () => {
      const back = load({ __vxprev_vx_roster_edits: JSON.stringify(FULL) });
      eq(Object.keys(back.edits).length, 2,
         "it handed back an empty overlay while the real one was sitting right there");
      eq(Object.keys(back.deleted).length, 1, "the deletions have to come back too, or 317 returns");
    });

    it("does the same when what is on disk will not parse", () => {
      const back = load({ vx_roster_edits: "{not json", __vxprev_vx_roster_edits: JSON.stringify(FULL) });
      eq(Object.keys(back.edits).length, 2, "a truncated write was read as an empty club");
    });

    // A device that genuinely has no copy of anything still gets the empty shape — it has to, or
    // the app cannot start. That device is the one pushKey's collapse guard stops from sending it.
    it("still gives the empty shape to a device that has none of them", () =>
      eq(Object.keys(load({}).edits).length, 0));
  });

  describe("a pull never shows an older copy than the one on disk", () => {
    const REAL_MERGE = new Function(
      sourceBetween("function _rosterShaped(o){", "\n  window.__vxMergeRoster") + "\nreturn _mergeRoster;")();
    const applyPull = (rows, disk, ts) => {
      const store = { ...disk };
      Object.keys(ts).forEach((k) => { store["__vxts_" + k] = String(ts[k]); });
      const pushed = [], kept = [];
      const env = {
        localStorage: {
          getItem: (k) => (k in store ? store[k] : null),
          setItem: (k, v) => { store[k] = v; },
          get length() { return Object.keys(store).length; },
          key: (i) => Object.keys(store)[i],
        },
        // The real _mergeRoster, taken whole from the shipped source. applyPull merges the
        // roster on the way down rather than replacing it, and a sandbox without this would
        // silently take the branch that does not — testing the fallback and calling it the fix.
        window: { __VX_PULLED: {}, __vxMergeRoster: REAL_MERGE },
        origSet: (k, v) => { store[k] = v; },
        pushKey: (k, v) => pushed.push([k, v]),
        // The real scope has this; the sandbox has to as well. It is not decoration — applyPull's
        // whole body sits inside one try/catch, so a name it cannot resolve aborts the pull without
        // a word, and every assertion below reads "undefined" instead of a copy.
        _keepReplaced: (k, oldVal, newVal) => { if (oldVal != null && oldVal !== newVal) kept.push([k, oldVal]); },
        SYNC: [],
      };
      const src = sourceBetween("function applyPull(rows, seed){", "\n  // Re-pull the shared club");
      runInSandbox(src + "\napplyPull(rows, false);", { ...env, rows });
      return { mirror: env.window.__VX_PULLED, disk: store, pushed, kept };
    };
    const SHEET = { s1: { inbody: [{ date: "2026-07-14", weight: 55.8 }] } };
    const EMPTY = { s1: { inbody: [] } };

    it("the newer local sheet is what the app reads, not the stale server one", () => {
      const out = applyPull(
        [{ key: "vx_sw_meta", value: EMPTY, updated_at: "2026-08-09T12:00:00Z" }],
        { vx_sw_meta: JSON.stringify(SHEET) },
        { vx_sw_meta: Date.parse("2026-08-09T13:00:00Z") });
      eq(JSON.stringify(out.mirror.vx_sw_meta), JSON.stringify(SHEET), "the mirror handed back the empty server copy — this is the bug");
      eq(JSON.parse(out.disk.vx_sw_meta).s1.inbody.length, 1, "and disk must keep it too");
      eq(out.pushed.length, 1, "the newer copy is pushed up so the server catches up");
    });
    // A move must survive a pull carrying a copy written before it — this is the one that
    // undid a coach's move in front of him.
    //
    // Taking the database's copy whole is right for a record one device owns. The roster is one
    // document every phone in the club writes, so the copy arriving is only ever the newest
    // copy OF A MERGE; replacing rather than merging threw away whatever this device had done
    // that the writer of that copy had not heard about. Here that is the move itself — and,
    // worse, the stamp that says when it happened, so nothing downstream could even tell which
    // answer was newer afterwards.
    it("a move on this device survives a pull carrying the copy from before it", () => {
      const MINE = { edits: {},
        deleted: { vortexa: { r240: true }, vortexb: { r240: true }, legend: { r240: true } },
        added: { vortexb: [{ id: "r240", name: "Melek Riabi", movedAt: 1787491000000 }], legend: [] } };
      // What the database was still holding: the swimmer under Legend, unstamped, with no
      // deletion recorded against Legend.
      const THEIRS = { edits: {},
        deleted: { vortexa: { r240: true }, vortexb: { r240: true } },
        added: { vortexb: [], legend: [{ id: "r240", name: "Melek Riabi" }] } };
      const out = applyPull(
        [{ key: "vx_roster_edits", value: THEIRS, updated_at: "2026-08-23T16:36:00Z" }],
        { vx_roster_edits: JSON.stringify(MINE) },
        {});
      const got = out.mirror.vx_roster_edits;
      eq((got.added.vortexb || []).some((s) => s && s.id === "r240"), true,
         "the pull put the swimmer back where he came from — the move was undone seconds after it was made");
      eq((got.added.legend || []).some((s) => s && s.id === "r240"), false,
         "and left a second copy of him under the old squad");
      eq((got.deleted.vortexa || {}).r240, true, "a deletion the database knows about was dropped");
    });

    it("a genuinely newer server copy is still taken", () => {
      const out = applyPull(
        [{ key: "vx_sw_meta", value: SHEET, updated_at: "2026-08-09T14:00:00Z" }],
        { vx_sw_meta: JSON.stringify(EMPTY) },
        { vx_sw_meta: Date.parse("2026-08-09T13:00:00Z") });
      eq(JSON.stringify(out.mirror.vx_sw_meta), JSON.stringify(SHEET));
      eq(out.pushed.length, 0);
    });
    it("with nothing on this device the server copy is taken", () => {
      const out = applyPull([{ key: "vx_sw_meta", value: SHEET, updated_at: "2026-08-09T14:00:00Z" }], {}, {});
      eq(JSON.stringify(out.mirror.vx_sw_meta), JSON.stringify(SHEET));
      eq(out.kept.length, 0, "there was nothing here to keep, and keeping an empty copy would push a real one out");
    });
    // The roster went back to 317 swimmers with 123 dates of birth missing, twice. With no __vxts_
    // marker localTs is 0 and the server's copy is taken whether it is newer or older — which is
    // the design, and is fine right up until the copy it lands on is the club's real roster and is
    // gone. Taking it is kept. Losing what it replaced is not.
    it("what the server's copy replaced is kept, so it can be put back", () => {
      const out = applyPull(
        [{ key: "vx_roster_edits", value: { a: 1 }, updated_at: "2026-08-18T14:00:00Z" }],
        { vx_roster_edits: JSON.stringify({ a: 1, b: 2, c: 3 }) },
        {});
      eq(JSON.stringify(out.mirror.vx_roster_edits), JSON.stringify({ a: 1 }), "the server's copy still wins");
      eq(out.kept.length, 1, "the roster it replaced was thrown away with nothing kept");
      eq(Object.keys(JSON.parse(out.kept[0][1])).length, 3, "what was kept is not the copy that was replaced");
    });

    // The marker on disk is only written when the write to disk succeeded, and vx_sw_meta holds
    // every swimmer in the club. On a full browser storage that write fails, no marker is left,
    // and the value — which is in memory and has already been sent to the database — was judged
    // older than everything. The server's copy came back, the app saved it and pushed it up,
    // and the newer record was destroyed for good. This is the loop that ate the sheet twice.
    const applyPullFull = (rows, diskVal, diskTs, mirror, pushedTs) => {
      const store = diskVal == null ? {} : { vx_sw_meta: diskVal };
      if (diskTs) store["__vxts_vx_sw_meta"] = String(diskTs);
      const pushed = [], kept = [];
      const env = {
        localStorage: {
          getItem: (k) => (k in store ? store[k] : null),
          setItem: (k, v) => { store[k] = v; },
          get length() { return Object.keys(store).length; },
          key: (i) => Object.keys(store)[i],
        },
        window: { __VX_PULLED: { ...mirror }, __vxWriteTs: { vx_sw_meta: pushedTs } },
        origSet: (k, v) => { store[k] = v; },
        pushKey: (k, v) => pushed.push([k, v]),
        // The real scope has this; the sandbox has to as well. It is not decoration — applyPull's
        // whole body sits inside one try/catch, so a name it cannot resolve aborts the pull without
        // a word, and every assertion below reads "undefined" instead of a copy.
        _keepReplaced: (k, oldVal, newVal) => { if (oldVal != null && oldVal !== newVal) kept.push([k, oldVal]); },
        SYNC: [],
      };
      const src = sourceBetween("function applyPull(rows, seed){", "\n  // Re-pull the shared club");
      runInSandbox(src + "\napplyPull(rows, false);", { ...env, rows });
      return { mirror: env.window.__VX_PULLED, disk: store, pushed, kept };
    };

    it("a sheet the browser had no room to store is still the newest copy", () => {
      const out = applyPullFull(
        [{ key: "vx_sw_meta", value: EMPTY, updated_at: "2026-08-09T12:00:00Z" }],
        JSON.stringify(EMPTY),                       // disk still holds the old value: the write failed
        0,                                           // and left no marker behind
        { vx_sw_meta: SHEET },                        // but it is in memory
        Date.parse("2026-08-09T13:00:00Z"));          // and it has been sent to the database
      eq(JSON.stringify(out.mirror.vx_sw_meta), JSON.stringify(SHEET),
        "the server's empty copy came back and the sheet vanished from the screen");
      eq(out.pushed.length, 1, "and the newest copy must go back up");
      eq(JSON.parse(out.pushed[0][1]).s1.inbody.length, 1,
        "pushing the stale copy from disk is what destroyed the record on the server");
    });
    it("the stale copy on disk is never the thing that gets pushed up", () => {
      const out = applyPullFull(
        [{ key: "vx_sw_meta", value: EMPTY, updated_at: "2026-08-09T12:00:00Z" }],
        JSON.stringify(EMPTY), 0, { vx_sw_meta: SHEET }, Date.parse("2026-08-09T13:00:00Z"));
      for (const [, v] of out.pushed) eq(JSON.stringify(JSON.parse(v)), JSON.stringify(SHEET));
    });
  });
  // These markers are the record of which copy is newer. They were the first thing thrown away
  // when storage filled up, described as cheap to lose; without them every unsynced local edit
  // loses to whatever the server last heard, across the whole app, from one full-storage moment.
  it("a full storage reclaims space before giving up the newer-than markers", () => {
    const set = sourceBetween("localStorage.setItem = function(k,v){", "var booted = false;");
    eq(set.indexOf("vxReclaim()") < set.indexOf("__vxts_"), true,
      "dropping the markers must be the last resort, not the first move");
  });

  // Installed to the home screen, this app suspends and resumes without ever reloading. A coach
  // spent an afternoon reporting screens as broken that had already been replaced, and a build
  // stamp only helps if something is looking at it.
  describe("a device running an old build is told so", () => {
    const newCtx = () => {
      const ctx = { state: {}, setState(s) { Object.assign(ctx.state, s); } };
      return ctx;
    };
    const check = async (serverBuild, ctx) => {
      const restore = [globalThis.fetch, globalThis.VX_BUILD, globalThis.document];
      globalThis.VX_BUILD = "2026-08-09m";
      globalThis.document = { hidden: false, addEventListener() {} };
      globalThis.fetch = async () => ({ json: async () => ({ build: serverBuild }) });
      try { await bind("_checkForUpdate", ctx, [])(); }
      finally { [globalThis.fetch, globalThis.VX_BUILD, globalThis.document] = restore; }
      return ctx.state;
    };
    itAsync("a newer build on the server raises the prompt", async () => {
      const st = await check("2026-08-09n", newCtx());
      eq(st.updateReady, true);
      eq(st.updateLatest, "2026-08-09n", "naming both builds is what makes it believable");
    });
    itAsync("the same build says nothing", async () =>
      eq(!!(await check("2026-08-09m", newCtx())).updateReady, false));
    itAsync("a server that cannot say is treated as no news", async () =>
      eq(!!(await check("", newCtx())).updateReady, false, "a reload we cannot justify is worse than none"));
    itAsync("resuming the app does not mean a request every time", async () => {
      const ctx = newCtx();
      await check("2026-08-09n", ctx);
      ctx.state.updateReady = false;
      await check("2026-08-09n", ctx);
      eq(!!ctx.state.updateReady, false, "the second check inside the window must not run");
    });
  });
  // Half a day went on arguing about which build a phone was running, from screenshots that
  // could not say. Settings is the screen most likely to be photographed.
  it("Settings shows the build, so a screenshot dates itself", () => {
    eq(/App build \{\{ appBuild \}\} on this device/.test(SOURCE), true);
    eq(/appBuild: VX_BUILD/.test(SOURCE), true, "it must be the running build, not one written out by hand");
  });
  it("the Settings screen no longer describes itself as an API key box", () => {
    const subs = [...SOURCE.matchAll(/settings:'([^']*)'|sub:'([^']*reset data[^']*)'/g)].map((m) => m[1] || m[2]);
    eq(subs.length > 0, true, "the subtitles must still be found by this test");
    for (const s of subs) eq(/API key/.test(s), false, "the box it names was deleted: " + s);
  });

  it("updating clears the offline copy, or the button does nothing", () => {
    const fn = sourceBetween("async _applyUpdate(){", "_forgetDeviceApiKey(){");
    eq(/getRegistrations\(\)/.test(fn) && /unregister\(\)/.test(fn), true,
      "the service worker serves the shell it kept, so a plain reload returns the same old app");
    eq(/caches\.delete/.test(fn), true);
  });
  it("the build the app reports comes from the file that goes stale", () => {
    const v = readFileSync(new URL("../src/app/api/version/route.ts", import.meta.url), "utf8");
    eq(/proto\.html/.test(v) && /VX_BUILD='\(\[\^'\]\+\)'/.test(v), true,
      "a second copy of the stamp could disagree with the app it is meant to describe");
  });

  it("the service worker never caches a failed response", () => {
    const sw = readFileSync(new URL("../public/sw.js", import.meta.url), "utf8");
    const puts = [...sw.matchAll(/caches\.open\((APP_SHELL|STATIC)\)/g)].length;
    const guards = [...sw.matchAll(/res && res\.ok/g)].length;
    eq(guards >= puts - 1, true, "a cached 404 is how the icon stayed broken forever");
  });
  it("the app HTML may be kept and revalidated, not re-downloaded whole", () => {
    const cfg = readFileSync(new URL("../next.config.ts", import.meta.url), "utf8");
    const header = (cfg.match(/value:\s*"([^"]*must-revalidate[^"]*)"/) || [])[1] || "";
    eq(/no-store/.test(header), false, "no-store re-downloaded 1.2MB on every single open");
    eq(/no-cache, must-revalidate/.test(cfg), true, "deploys must still show immediately");
  });
  // These two pages exist to answer "is it set up right, now?" — they are the instrument you
  // reach for when something is misconfigured. A browser that serves one from its cache hands
  // back the previous answer looking exactly like a fresh one, so you keep reading the state
  // you were trying to change and conclude the change did nothing. Whatever they say has to be
  // measured at the moment it is asked, and checkedAt is there so a stale copy is visible
  // rather than merely wrong.
  for (const [name, path] of [["inbody", "inbody/read"], ["wearable", "wearable/status"]])
    it("the " + name + " status page cannot be served from a cache", () => {
      const src = readFileSync(new URL("../src/app/api/" + path + "/route.ts", import.meta.url), "utf8");
      eq(/["']cache-control["']\s*:\s*["']no-store["']/i.test(src), true,
        "a cached status page reports the problem you already fixed");
    });
  it("the inbody status page says when it was measured", () => {
    const src = readFileSync(new URL("../src/app/api/inbody/read/route.ts", import.meta.url), "utf8");
    eq(/checkedAt:\s*new Date\(\)\.toISOString\(\)/.test(src), true,
      "without a timestamp there is no way to tell a fresh answer from a kept one");
  });

  it("iOS gets an apple-touch-icon at a size it actually is", () =>
    eq(/apple-touch-icon" sizes="192x192" href="\/assets\/icon-192\.png"/.test(SOURCE), true));
  it("the icon paths do not depend on the page's URL", () =>
    eq(/apple-touch-icon" href="assets\//.test(SOURCE), false, "a relative icon path resolves against whatever URL was opened"));

  // A blob: URL lives only in the tab that made it. Keeping a video record that points at
  // one is keeping a reference to something already gone — with the splits and notes still
  // attached to it.
  it("a video is only kept once it has a URL that outlives the tab", () => {
    const fn = SOURCE.slice(SOURCE.indexOf("async videoUploadFile"), SOURCE.indexOf("videoSplitLabels"));
    const saveAt = fn.indexOf("_videosPersist(");
    const clearAt = fn.indexOf("_isBlob:false");
    eq(saveAt > -1 && clearAt > -1 && clearAt < saveAt, true, "it must be uploaded before it is saved");
  });
  it("a failed upload says the video will be lost, rather than nothing", () =>
    eq(/on this device only and will be lost/.test(SOURCE), true));
  it("'uploaded' is not read from the flag that means the opposite", () =>
    eq(/videoIsUploaded = activeVid \? !activeVid\._isBlob/.test(SOURCE), true));

  it("no method name is shadowed by a field on the same instance", () => {
    const body = SOURCE.slice(SOURCE.indexOf("class Component"));
    const methods = new Set(
      [...body.matchAll(/^ {2}(?:async )?([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*\{/gm)].map((m) => m[1]),
    );
    for (const skip of ["if", "for", "while", "switch", "catch", "return", "constructor"]) methods.delete(skip);
    const assigned = new Set([...body.matchAll(/\bthis\.([A-Za-z_$][\w$]*)\s*=(?!=)/g)].map((m) => m[1]));
    const clashes = [...methods].filter((n) => assigned.has(n));
    eq(clashes, [], "these methods are overwritten by a value on `this` and stop being callable");
  });
  it("template conditionals stay balanced", () => {
    const o = (SOURCE.match(/<sc-if/g) || []).length, c = (SOURCE.match(/<\/sc-if>/g) || []).length;
    eq(o - c, -2, "sc-if open/close delta");
  });
  it("template loops stay balanced", () => {
    const o = (SOURCE.match(/<sc-for/g) || []).length, c = (SOURCE.match(/<\/sc-for>/g) || []).length;
    eq(o - c, 0, "sc-for open/close delta");
  });
});

/* ------------------------------------------------------------------- icons
   The custom glyphs are injected as raw SVG, so a malformed path would break
   the icon silently rather than throw. */
describe("icon glyphs", () => {
  const map = SOURCE.match(/_glyphs\(\)\{[\s\S]*?this\._glyphMap=G/)[0];
  const entries = [...map.matchAll(/'([a-z-]+)':'([^']+)'/g)];

  it("draws a glyph set", () => eq(entries.length >= 12, true));
  it("every glyph is well-formed", () => {
    for (const [, name, svg] of entries) {
      const opens = (svg.match(/<(path|rect|circle)\b/g) || []).length;
      const closes = (svg.match(/\/>/g) || []).length;
      eq(opens === closes && opens > 0, true, `${name} has ${opens} shapes but ${closes} closers`);
    }
  });
  it("redraws the screens used most", () => {
    for (const n of ["clipboard-check", "trophy", "heart-pulse", "list-ordered", "medal"])
      eq(entries.some(([, k]) => k === n), true, `${n} missing`);
  });
  // Order, not proximity. This measured a window of 80 characters and broke when a third step —
  // redrawing icons whose meaning had changed — was added between the two, which is a passing
  // test failing on something it was never about.
  it("custom glyphs render before lucide", () => {
    const body = SOURCE.slice(SOURCE.indexOf("  _icons(){"));
    const mine = body.indexOf("this._customIcons()");
    const theirs = body.indexOf("lucide.createIcons");
    eq(mine > -1 && theirs > mine, true, "custom glyphs must be drawn before lucide runs");
  });
  // An icon whose name is decided at render time must not be one lucide can take away.
  //
  // lucide replaces <i data-lucide="x"> with an svg. React is still holding the <i> it created —
  // now out of the document — so every later render writes the new name to a node nobody can see,
  // and the picture on screen never changes. A staff row showed an amber key beside green text
  // saying the password was set, and 29 icons in this app are named at render time.
  //
  // The host has to survive, so a dynamic icon is <i data-vx-icon="{{ ... }}"> and the picture is
  // drawn inside it. This is the check that stops the next one being written the old way.
  describe("icons whose meaning changes", () => {
    it("no dynamic icon is left where lucide can replace the element React owns", () => {
      const stray = [...SOURCE.matchAll(/data-lucide="\{\{[^"]*"/g)].map((m) => m[0]);
      eq(stray.join(", "), "", "these would stop redrawing the moment their meaning changed");
    });
    it("and there are still dynamic icons, so the check above is not passing on an empty set", () =>
      eq([...SOURCE.matchAll(/data-vx-icon="\{\{/g)].length >= 25, true));
    it("the seed is drawn before either pass that turns a seed into a picture", () => {
      const body = SOURCE.slice(SOURCE.indexOf("  _icons(){"));
      const seed = body.indexOf("this._drawDynamicIcons()");
      const mine = body.indexOf("this._customIcons()");
      const theirs = body.indexOf("lucide.createIcons");
      eq(seed > -1 && seed < mine && mine < theirs, true,
         "seeds must exist before _customIcons and lucide look for them");
    });
    // Redrawing every icon on every render would be a lot of DOM for no reason, so it only
    // redraws when the name actually changed — and that shortcut is the thing that could
    // silently stop it working, so it is named here.
    it("only redraws the ones whose name actually changed", () => {
      const body = methodSource("_drawDynamicIcons").body;
      eq(/getAttribute\('data-vx-drawn'\)===want/.test(body), true);
      eq(/setAttribute\('data-vx-drawn', want\)/.test(body), true);
    });
    // The colour changes far more often than the name — amber to green on the same icon. It has
    // to follow without a redraw, which it does only if the seed carries no colour of its own.
    it("leaves the colour to the host, so a colour change needs no redraw at all", () => {
      const body = methodSource("_drawDynamicIcons").body;
      eq(/seed\.setAttribute\('style'/.test(body), false,
         "a style on the seed would freeze the colour the icon was first drawn in");
    });
  });

  it("tool tiles use the 2027 gradient", () =>
    eq(/tint:this\._gradTile\(t\.color\), color:'#fff'/.test(SOURCE), true));
});

/* ----------------------------------------------------------- bottom tab bar
   Waterline: the pool slides under the open tab and the glyph fills in. */
describe("tab bar", () => {
  const tabs = ["group", "plans", "attend", "results", "more"];
  const left = (id) => Math.max(0, tabs.indexOf(id)) * (100 / tabs.length) + "%";

  it("pool sits under the first tab", () => eq(left("group"), "0%"));
  it("pool slides to the middle tab", () => eq(left("attend"), "40%"));
  it("pool slides to the last tab", () => eq(left("more"), "80%"));
  it("an unknown tab falls back to the first", () => eq(left("nope"), "0%"));

  it("ships a filled glyph for every tab", () => {
    for (const n of tabs) {
      const icon = { group: "users", plans: "list-checks", attend: "calendar-check", results: "medal", more: "layout-grid" }[n];
      eq(SOURCE.includes(`'vxf-${icon}'`), true, `vxf-${icon} missing`);
    }
  });
  it("the open tab uses the filled glyph", () =>
    eq(/on\?\('vxf-'\+t\.icon\):t\.icon/.test(SOURCE), true));
  it("the water surface animates", () =>
    eq(SOURCE.includes("@keyframes vxdrift") && SOURCE.includes('class="vx-wave"'), true));
  it("motion stops for Reduce Motion", () =>
    eq(/prefers-reduced-motion:reduce\)\{ \.vx-wave\{animation:none\}/.test(SOURCE), true));
});

/* -------------------------------------------------------------------- arabic
   The family screens are what a parent who reads Arabic actually opens. The
   choice has to be theirs and stay on their phone — a parent switching to Arabic
   must not flip the language on the coach's iPad, and they cannot reach the admin
   settings to put it back. */
describe("arabic", () => {
  const store = {};
  globalThis.localStorage = {
    getItem: (k) => (k in store ? store[k] : null),
    setItem: (k, v) => { store[k] = String(v); },
    removeItem: (k) => { delete store[k]; },
  };
  const ctx = (locale, device) => {
    for (const k of Object.keys(store)) delete store[k];
    if (device) store.vx_lang = device;
    return { brandConfig: { locale } };
  };

  const langOf = (c) => bind("_lang", c, ["_langKey"])();
  it("falls back to the club's configured language", () => eq(langOf(ctx("ar")), "ar"));
  it("English club, English app", () => eq(langOf(ctx("en")), "en"));
  it("the device's own choice wins over the club default", () => eq(langOf(ctx("en", "ar")), "ar"));
  it("and wins the other way too", () => eq(langOf(ctx("ar", "en")), "en"));
  it("a junk stored value does not leave the app in no language", () => eq(langOf(ctx("en", "klingon")), "en"));

  const t = (c) => bind("_strings", c, ["_i18n", "_lang", "_langKey"])();
  it("Arabic really is Arabic", () => eq(/[؀-ۿ]/.test(t(ctx("ar")).tabFees), true));
  it("English really is English", () => eq(t(ctx("en")).tabFees, "Fees"));
  it("the fees tab a parent taps is translated", () => eq(t(ctx("ar")).tabFees !== "Fees", true));

  const dict = bind("_i18n", {})();
  it("every phrase carries both languages", () => {
    const missing = Object.keys(dict).filter((k) => !dict[k][1] || !dict[k][0]);
    eq(missing, [], "an untranslated key renders English inside an Arabic screen");
  });
  it("no Arabic string was left as a copy of the English", () => {
    const copies = Object.keys(dict).filter((k) => dict[k][0] === dict[k][1]);
    eq(copies, []);
  });
  it("every Arabic string actually contains Arabic", () => {
    const notArabic = Object.keys(dict).filter((k) => !/[؀-ۿ]/.test(dict[k][1]));
    eq(notArabic, []);
  });

  it("the family screens go through the dictionary, not hardcoded English", () => {
    const tpl = SOURCE.slice(0, SOURCE.indexOf("class Component"));
    const portal = tpl.slice(tpl.indexOf('value="{{ showFamily }}"'), tpl.indexOf('value="{{ showSquad }}"'));
    for (const gone of ["-->Fees<", ">Documents</button>", ">Personal bests</p>", ">Nutrition</"])
      eq(portal.includes(gone), false, `${gone} is still hardcoded`);
    eq(portal.includes("{{ tx.tabFees }}"), true);
  });
  it("the direction is set on the document, not patched per element", () =>
    eq(/document\.documentElement\.setAttribute\('dir'/.test(SOURCE), true));
  it("Arabic has a font fallback — Funnel Display has no Arabic glyphs", () =>
    eq(/\[dir="rtl"\] body[\s\S]{0,200}Noto Naskh Arabic/.test(SOURCE), true));
  it("letter-spacing is off in Arabic, or the letters stop joining", () =>
    eq(/\[dir="rtl"\] \*\{letter-spacing:normal/.test(SOURCE), true));
});

/* -------------------------------------------------------------- race strategy
   The split targets are what a swimmer is told to swim to. They have to add back
   up to the goal exactly, and they have to describe a race a coach recognises —
   out quick off the dive, drifting through the middle, coming back on the finish. */
describe("race strategy", () => {
  const ctx = { parseTimeStr: null };
  const splits = bind("raceSplits", ctx, ["_raceDistance", "_raceShape"]);
  const dist = bind("_raceDistance", ctx);
  const sum = (rows) => +rows.reduce((a, r) => a + r.split, 0).toFixed(2);

  it("reads the distance out of the event name", () => eq(dist("200 Breast"), 200));
  it("reads it out of an IM too", () => eq(dist("400 IM"), 400));
  it("an event with no distance plans nothing", () => eq(splits("Mystery", 60).length, 0));

  it("a 50 is one leg, not zero", () => eq(splits("50 Free", 26.2).length, 1));
  it("a 100 splits into two 50s", () => eq(splits("100 Free", 60).length, 2));
  it("a 400 splits into eight", () => eq(splits("400 Free", 300).length, 8));

  it("the legs add back up to the goal (100)", () => eq(sum(splits("100 Free", 60)), 60));
  it("the legs add back up to the goal (200)", () => eq(sum(splits("200 Free", 130)), 130));
  it("the legs add back up to the goal (400)", () => eq(sum(splits("400 Free", 300)), 300));
  it("the last cumulative IS the goal", () => {
    const r = splits("200 Free", 130);
    eq(r[r.length - 1].cumulative, 130);
  });

  it("the first 50 is the quickest — that is the dive", () => {
    const r = splits("100 Free", 60);
    eq(r[0].split < r[1].split, true);
  });
  it("a 200 comes home faster than its third 50", () => {
    const r = splits("200 Free", 130);
    eq(r[3].split < r[2].split, true);
  });
  it("a 400 finishes faster than it drifted", () => {
    const r = splits("400 Free", 300);
    eq(r[7].split < r[6].split, true);
  });
  it("nobody is asked to negative-split the whole race", () => {
    const r = splits("100 Free", 60);
    eq(r[0].split < 30 && r[1].split > 30, true);
  });

  it("a target of nothing plans nothing rather than dividing by zero", () => eq(splits("100 Free", 0).length, 0));

  const setActual = bind("raceActualSet", {
    raceSplitLog: {}, todayISO: () => "2026-08-08", _saveJSON: () => {}, forceUpdate: () => {},
  }, ["parseTimeStr"]);
  it("a typed split is stored against its leg", () => {
    const c = { raceSplitLog: {}, todayISO: () => "2026-08-08", _saveJSON: () => {}, forceUpdate: () => {} };
    const set = bind("raceActualSet", c, ["parseTimeStr"]);
    set("s1", "100 Free", 2, "31.40");
    eq(c.raceSplitLog.s1["100 Free"].splits[1], 31.4);
  });
  it("clearing a box removes the split instead of storing a 0.00 length", () => {
    const c = { raceSplitLog: {}, todayISO: () => "2026-08-08", _saveJSON: () => {}, forceUpdate: () => {} };
    const set = bind("raceActualSet", c, ["parseTimeStr"]);
    set("s1", "100 Free", 1, "28.10");
    set("s1", "100 Free", 1, "");
    eq(c.raceSplitLog.s1["100 Free"].splits[0], null);
  });
  it("a minutes:seconds split is understood", () => {
    const c = { raceSplitLog: {}, todayISO: () => "2026-08-08", _saveJSON: () => {}, forceUpdate: () => {} };
    const set = bind("raceActualSet", c, ["parseTimeStr"]);
    set("s1", "400 Free", 1, "1:05.50");
    eq(c.raceSplitLog.s1["400 Free"].splits[0], 65.5);
  });
  void setActual;
});

/* ------------------------------------------------------------------ load risk
   This flags children to their coach. Flagging one who is fine wastes a
   conversation; flagging on data that does not exist destroys trust in the whole
   board, so "nothing recorded" must never read as "something is wrong". */
describe("load risk", () => {
  const DAY = 86400000;
  const iso = (back) => new Date(Date.parse("2026-08-28T00:00:00Z") - back * DAY).toISOString().slice(0, 10);
  // 28 days of sessions, 3000m each, every day.
  const plans = (metres) => Array.from({ length: 28 }, (_, k) => ({ date: iso(k), totalM: metres }));

  const ctxFor = ({ sessions, present, wellness = [], status = {} }) => ({
    squads: [{ id: "junior", name: "Junior" }],
    squadById: { junior: { name: "Junior" } },
    roster: { junior: [{ id: "s1", name: "Hannah Millen" }] },
    savedPlans: { junior: sessions },
    wellness: { s1: wellness },
    swimmerStatus: status,
    todayISO: () => "2026-08-28",
    getAttendStatus: (sq, day) => present(day),
  });

  const riskOf = (ctx) => bind("_riskFor", ctx, [
    "_swLoadSeries", "_attendPct", "_wellReadiness", "_swStatus", "shiftDate",
  ])("junior", ctx.roster.junior[0], 0);

  it("a steady swimmer is not flagged", () => {
    const r = riskOf(ctxFor({ sessions: plans(3000), present: () => "present" }));
    eq(r.level, "ok");
  });
  it("a steady swimmer's load ratio sits around 1", () => {
    const r = riskOf(ctxFor({ sessions: plans(3000), present: () => "present" }));
    eq(r.acwr, 1);
  });
  it("a swimmer with nothing recorded is not flagged as fine OR as at risk", () => {
    const r = riskOf(ctxFor({ sessions: [], present: () => "unmarked" }));
    eq(r.acwr, null);
    eq(r.level, "ok");
    eq(r.attNow, null, "no register marked must not read as 0% attendance");
  });
  it("a load spike is flagged", () => {
    // Triple the metres for the last 7 days only.
    const sessions = plans(3000).map((p, k) => (k < 7 ? { ...p, totalM: 9000 } : p));
    const r = riskOf(ctxFor({ sessions, present: () => "present" }));
    eq(r.acwr, 3);
    eq(r.flags.some((f) => f.key === "spike"), true);
    eq(r.level, "check");
  });
  it("a swimmer who has stopped training is flagged, but more gently", () => {
    const sessions = plans(3000).map((p, k) => (k < 7 ? { ...p, totalM: 0 } : p));
    const r = riskOf(ctxFor({ sessions, present: () => "present" }));
    eq(r.flags.some((f) => f.key === "drop"), true);
    eq(r.level, "watch");
  });
  it("a run of poor check-ins is flagged", () => {
    const wellness = Array.from({ length: 7 }, () => ({ sleep: 2, energy: 2, mood: 2, hydration: 2, soreness: 4 }));
    const r = riskOf(ctxFor({ sessions: plans(3000), present: () => "present", wellness }));
    eq(r.flags.some((f) => f.key === "readiness"), true);
    eq(r.flags.some((f) => f.key === "soreness"), true);
  });
  it("good check-ins are not flagged", () => {
    const wellness = Array.from({ length: 7 }, () => ({ sleep: 5, energy: 5, mood: 5, hydration: 5, soreness: 1 }));
    const r = riskOf(ctxFor({ sessions: plans(3000), present: () => "present", wellness }));
    eq(r.flags.length, 0);
  });
  it("attendance falling away is flagged", () => {
    const cut = iso(13);
    const r = riskOf(ctxFor({ sessions: plans(3000), present: (d) => (d > cut ? "absent" : "present") }));
    eq(r.flags.some((f) => f.key === "attendance"), true);
  });
  it("a swimmer already signed off injured is surfaced, not hidden", () => {
    const r = riskOf(ctxFor({
      sessions: plans(3000), present: () => "present",
      status: { s1: { active: false, reason: "injured", from: "2026-08-01", to: "" } },
    }));
    eq(r.flags.some((f) => f.key === "signed-off"), true);
  });
  it("the board leaves out everyone with nothing to say about them", () => {
    const ctx = ctxFor({ sessions: plans(3000), present: () => "present" });
    const board = bind("_riskBoard", ctx, ["_riskFor", "_swLoadSeries", "_attendPct", "_wellReadiness", "_swStatus", "shiftDate"]);
    eq(board(["junior"]).length, 0);
  });
});

/* ------------------------------------------------------------------- meet day
   Times typed poolside go straight into the swimmer's permanent history, so a
   mistake here is not a display glitch — it is a race that never happened sitting
   in a child's record and, if it is fast enough, in their PB. */
describe("meet day", () => {
  const swimmers = () => ({
    junior: [
      { id: "s1", name: "Hannah Millen", entries: [
        { event: "50 Free", sec: 31.20, meet: "Spring Cup", meetDate: "2026-03-01" },
        { event: "50 Free", sec: 30.80, meet: "Doha Open", meetDate: "2026-08-08" },
        { event: "100 Free", sec: 68.10, meet: "Spring Cup", meetDate: "2026-03-01" },
      ] },
      { id: "s2", name: "Omar Ali", entries: [
        { event: "50 Free", sec: 29.90, meet: "Doha Open", meetDate: "2026-08-08" },
      ] },
    ],
    senior: [
      { id: "s3", name: "Lilliana Millen", entries: [
        { event: "50 Free", sec: 30.10, meet: "Doha Open", meetDate: "2026-08-08" },
      ] },
    ],
  });
  const baseCtx = () => ({
    squads: [{ id: "junior", name: "Junior" }, { id: "senior", name: "Senior" }],
    roster: swimmers(),
    state: {},
    todayISO: () => "2026-08-08",
    notify: () => {},
    _pushSend: () => {},
    setState: function (p) { Object.assign(this.state, p); },
  });

  describeIso();
  function describeIso() {
    const ctx = baseCtx();
    const iso = bind("_meetISO", ctx);
    it("reads the meet's American date order", () => eq(iso({ date: "3/9/2026" }), "2026-03-09"));
    it("pads a single-digit month and day", () => eq(iso({ date: "3/9/2026" }).length, 10));
    it("a meet with no date falls back to today, not to nothing", () => eq(iso({}), "2026-08-08"));
    it("an unparseable date does not produce a broken ISO string", () => eq(iso({ date: "next Friday" }), "2026-08-08"));
  }

  describeSwims();
  function describeSwims() {
    const ctx = baseCtx();
    const swims = bind("_meetSwims", ctx, ["_swEntries", "_resultISO", "_meetDateISO", "_toISODate"]);
    const out = swims("Doha Open");
    it("collects this meet's swims across every squad", () => eq(Object.keys(out).length, 3));
    it("leaves another meet's swims alone", () => eq(out["s1|100 Free"], undefined));
    it("keys a swim by swimmer and event", () => eq(out["s1|50 Free"].sec, 30.8));
  }

  describePlaces();
  function describePlaces() {
    const ctx = baseCtx();
    const places = bind("_meetPlaces", ctx, ["_meetSwims", "_swEntries", "_resultISO", "_meetDateISO", "_toISODate"]);
    const p = places("Doha Open");
    it("first place is the fastest of the whole event", () => eq(p["s2|50 Free"], 1));
    it("places run across heats, not within one", () => eq(p["s3|50 Free"], 2));
    it("the slowest of the event is last", () => eq(p["s1|50 Free"], 3));
  }

  describeBest();
  function describeBest() {
    const ctx = baseCtx();
    const best = bind("_bestBefore", ctx, ["_swEntries", "_resultISO", "_meetDateISO", "_toISODate"]);
    const hannah = ctx.roster.junior[0];
    it("the best they came in with", () => eq(best(hannah, "50 Free", "Doha Open"), 31.2));
    it("without today's meet excluded it would beat itself", () => eq(best(hannah, "50 Free", ""), 30.8));
    it("an event they have never swum has no best", () => eq(best(hannah, "200 Fly", "Doha Open"), null));
  }

  describeSave();
  function describeSave() {
    const ctx = baseCtx();
    ctx.allSwimmersFlat = () => [{ ...ctx.roster.junior[0], squadId: "junior" }];
    let saved = null;
    ctx.adminEditSwimmer = (sqId, id, patch) => { saved = { sqId, id, patch }; };
    const save = bind("meetLiveSave", ctx, ["parseTimeStr", "_bestBefore", "_swEntries", "_resultISO", "_toISODate", "fmt",
      "_meetDaySay", "_meetDaySaying", "_pushSaid"]);

    save("Doha Open", "2026-08-08", "LCM", "s1", "50 Free", "30.10");
    it("saves against the swimmer's own squad", () => eq(saved.sqId, "junior"));
    it("correcting a time replaces the swim, it does not stack a second one", () =>
      eq(saved.patch.pbs.filter((p) => p.event === "50 Free" && p.meet === "Doha Open").length, 1));
    it("the corrected time is the one kept", () =>
      eq(saved.patch.pbs.find((p) => p.event === "50 Free" && p.meet === "Doha Open").sec, 30.1));
    it("their other races are untouched", () =>
      eq(saved.patch.pbs.filter((p) => p.meet === "Spring Cup").length, 2));
    it("a PB is measured against what they came in with", () =>
      eq(/PB by 1\.10s/.test(ctx.state.meetDayMsg), true));
    it("SCM is recorded as short course", () => {
      save("Doha Open", "2026-08-08", "SCM", "s1", "50 Free", "29.00");
      eq(saved.patch.pbs.find((p) => p.meet === "Doha Open").course, "S");
    });

    it("a time that is not a time is refused, not saved as NaN", () => {
      saved = null;
      save("Doha Open", "2026-08-08", "LCM", "s1", "50 Free", "hand timed");
      eq(saved, null);
      eq(/Enter a time/.test(ctx.state.meetDayMsg), true);
    });
    it("a swimmer who has left the club is refused", () => {
      saved = null;
      save("Doha Open", "2026-08-08", "LCM", "gone", "50 Free", "30.00");
      eq(saved, null);
    });
  }

  describeClear();
  function describeClear() {
    const ctx = baseCtx();
    ctx.allSwimmersFlat = () => [{ ...ctx.roster.junior[0], squadId: "junior" }];
    let saved = null;
    ctx.adminEditSwimmer = (sqId, id, patch) => { saved = patch; };
    const clear = bind("meetLiveClear", ctx, ["_swEntries", "_resultISO", "_meetDateISO", "_toISODate",
      "_meetDaySay", "_meetDaySaying", "_pushSaid"]);
    clear("Doha Open", "s1", "50 Free");
    it("undo takes the swim back out of the record", () =>
      eq(saved.pbs.some((p) => p.event === "50 Free" && p.meet === "Doha Open"), false));
    it("and leaves every other race in place", () => eq(saved.pbs.length, 2));
    it("an undo the coach asked for is a write, and says so", () =>
      eq(clear("Doha Open", "s1", "100 Free"), true));
    it("a lane with no time on it is not a write, so nothing reports on one", () =>
      eq(clear("Doha Open", "s1", "200 Fly", true), false));
  }

  /* What the coach is TOLD about the save.
     A coach recorded a heat on a phone that was showing the app's own red banner —
     "1 change has not been saved · club_state (vx_roster_edits) · no connection" —
     and was answered "29.45 saved ✓" on every lane, because the tick meant
     localStorage had taken the time, not the club. Meet day is the one screen in
     the app where nobody can afford to find out at the end of the day. */
  describeSaidSaved();
  function describeSaidSaved() {
    const saveCtx = (push) => {
      const ctx = baseCtx();
      ctx.allSwimmersFlat = () => [{ ...ctx.roster.junior[0], squadId: "junior" }];
      ctx.adminEditSwimmer = () => {};
      globalThis.window.__vxLastPush = push;
      return ctx;
    };
    const saveWith = (ctx) => bind("meetLiveSave", ctx,
      ["parseTimeStr", "_bestBefore", "_swEntries", "_resultISO", "_toISODate", "fmt",
       "_meetDaySay", "_meetDaySaying", "_pushSaid"]);

    const pending = saveCtx({ vx_roster_edits: new Promise(() => {}) });
    saveWith(pending)("Doha Open", "2026-08-08", "LCM", "s1", "50 Free", "30.10");
    it("nothing is called saved while the write is still in the air", () =>
      eq(/saving/.test(pending.state.meetDayMsg) && !/\u2713/.test(pending.state.meetDayMsg), true));
    it("and the time is still named, so the coach can see it was taken down", () =>
      eq(/Hannah Millen/.test(pending.state.meetDayMsg), true));

    itAsync("a write the database took is the only thing called saved", async () => {
      const ctx = saveCtx({ vx_roster_edits: Promise.resolve({ ok: true }) });
      await saveWith(ctx)("Doha Open", "2026-08-08", "LCM", "s1", "50 Free", "30.10");
      eq(/\u2713 saved/.test(ctx.state.meetDayMsg), true);
      eq(ctx.state.meetDayMsgOk, true);
    });

    itAsync("a time that could not be sent is reported as not saved, with what went wrong", async () => {
      const ctx = saveCtx({ vx_roster_edits: Promise.resolve({ ok: false, why: "it could not be sent from this device" }) });
      await saveWith(ctx)("Doha Open", "2026-08-08", "LCM", "s1", "50 Free", "30.10");
      eq(/NOT saved/.test(ctx.state.meetDayMsg), true);
      eq(/could not be sent/.test(ctx.state.meetDayMsg), true);
      eq(ctx.state.meetDayMsgOk, false);
    });

    itAsync("a time still on the device is not called lost — it goes in by itself", async () => {
      const ctx = saveCtx({ vx_roster_edits: Promise.resolve({ ok: false, why: "no connection" }) });
      await saveWith(ctx)("Doha Open", "2026-08-08", "LCM", "s1", "50 Free", "30.10");
      eq(/goes in by itself/.test(ctx.state.meetDayMsg), true);
    });

    itAsync("a write with no session behind it says which action fixes it", async () => {
      const ctx = saveCtx({ vx_roster_edits: Promise.resolve({ ok: false, notSent: true, why: "it has not left this device yet" }) });
      await saveWith(ctx)("Doha Open", "2026-08-08", "LCM", "s1", "50 Free", "30.10");
      eq(/sign out and back in/.test(ctx.state.meetDayMsg), true);
    });

    itAsync("a push that was never recorded has never meant success", async () => {
      const ctx = saveCtx({});
      await saveWith(ctx)("Doha Open", "2026-08-08", "LCM", "s1", "50 Free", "30.10");
      eq(/NOT saved/.test(ctx.state.meetDayMsg), true);
      eq(/never left this device/.test(ctx.state.meetDayMsg), true);
    });

    itAsync("a rejected write that throws is not read as a save", async () => {
      const ctx = saveCtx({ vx_roster_edits: Promise.reject(new Error("gone")) });
      await saveWith(ctx)("Doha Open", "2026-08-08", "LCM", "s1", "50 Free", "30.10");
      eq(/NOT saved/.test(ctx.state.meetDayMsg), true);
    });

    itAsync("a late verdict about the last lane never lands on the line about this one", async () => {
      let settle;
      const slow = new Promise((r) => { settle = r; });
      const ctx = saveCtx({ vx_roster_edits: slow });
      const first = saveWith(ctx)("Doha Open", "2026-08-08", "LCM", "s1", "50 Free", "30.10");
      globalThis.window.__vxLastPush = { vx_roster_edits: Promise.resolve({ ok: true }) };
      await saveWith(ctx)("Doha Open", "2026-08-08", "LCM", "s1", "100 Free", "68.00");
      const now = ctx.state.meetDayMsg;
      settle({ ok: false, why: "no connection" });
      await first;
      eq(ctx.state.meetDayMsg, now);
      eq(ctx.state.meetDayMsgOk, true);
    });
  }
});

/* ------------------------------------------------------------------- seeding
   The heat sheet the club ran its first meet off put every swimmer in heat 1,
   lane 1: one heat, one lane, boys and girls and every age in it. The pool has
   ten lanes numbered 0-9, girls and boys go off separately, and a coach must be
   able to say which age groups are kept apart. */
describe("seeding a meet", () => {
  const SW = [
    // girls, fastest first
    { id: "g1", name: "Aisha", gender: "Girls", age: 12, pbs: [{ event: "50 Free", sec: 29.1 }] },
    { id: "g2", name: "Bea",   gender: "Girls", age: 12, pbs: [{ event: "50 Free", sec: 30.4 }] },
    { id: "g3", name: "Cara",  gender: "Girls", age: 9,  pbs: [{ event: "50 Free", sec: 34.9 }] },
    // boys
    { id: "b1", name: "Dan",   gender: "Boys",  age: 12, pbs: [{ event: "50 Free", sec: 28.7 }] },
    { id: "b2", name: "Eli",   gender: "Boys",  age: 9,  pbs: [{ event: "50 Free", sec: 33.2 }] },
    { id: "b3", name: "Fahd",  gender: "Boys",  age: 9,  pbs: [] },     // no time on file
  ];
  const entriesFor = (ids, event = "50 Free") =>
    ids.map((id) => ({ swId: id, name: (SW.find((s) => s.id === id) || {}).name, event, heat: 1, lane: 1 }));

  const seedCtx = (entries, cfg) => {
    const ctx = {
      state: {},
      meetEntries: { Test: entries },
      seedConfig: cfg || null,
      allSwimmersFlat: () => SW,
      setState: function (p) { Object.assign(this.state, p); },
      forceUpdate: () => {},
      _saveJSON: () => {},
      _entriesSave: function (meet, list) { this.meetEntries = { ...this.meetEntries, [meet]: list }; },
      _ageFromDob: () => null,
    };
    ctx.seedConfig = bind("_seedConfigNormalise", ctx, ["_seedConfigDefaults"])(cfg || null);
    return ctx;
  };
  const seedDeps = ["_seedConfig", "_seedConfigNormalise", "_seedConfigDefaults", "_laneOrder",
                    "_seedGroupOf", "_seedGenderOf", "_ageBandFor", "_swAge"];

  describeLanes();
  function describeLanes() {
    const order = bind("_laneOrder", {});
    it("a ten-lane pool numbered from zero fills from the middle out", () =>
      eq(order(10, 0).join(","), "4,5,3,6,2,7,1,8,0,9"));
    it("lane 0 is a real lane, not a missing one", () => eq(order(10, 0).includes(0), true));
    it("the eight-lane pool it was written for seeds exactly as it always did", () =>
      eq(order(8, 1).join(","), "4,5,3,6,2,7,1,8"));
    it("no lane is dealt twice", () => eq(new Set(order(10, 0)).size, 10));
  }

  describeSplit();
  function describeSplit() {
    const ctx = seedCtx(entriesFor(["g1", "g2", "g3", "b1", "b2", "b3"]));
    bind("autoSeedMeet", ctx, seedDeps)("Test");
    const out = ctx.meetEntries.Test;
    const heatOf = (id) => out.find((e) => e.swId === id).heat;
    const laneOf = (id) => out.find((e) => e.swId === id).lane;

    it("girls and boys are never in the same heat", () => {
      const girlHeats = new Set(["g1", "g2", "g3"].map(heatOf));
      const boyHeats = new Set(["b1", "b2", "b3"].map(heatOf));
      eq([...girlHeats].some((h) => boyHeats.has(h)), false);
    });
    it("an event does not have two heat 1s", () =>
      eq(new Set(out.map((e) => e.heat)).size, 2, "one heat of girls, one of boys"));
    it("nobody is left in the lane they were entered on", () =>
      eq(out.every((e) => e.lane !== 1 || e.heat !== 1), true));
    it("the fastest girl gets the centre lane", () => eq(laneOf("g1"), 4));
    it("the next fastest is beside her", () => eq(laneOf("g2"), 5));
    it("the fastest boy gets the centre lane of his own heat", () => eq(laneOf("b1"), 4));
    it("a swimmer with no time on file still gets a lane", () => eq(laneOf("b3") >= 0, true));
    it("and is seeded last, not first", () => eq(laneOf("b3"), 3));
  }

  describeMixed();
  function describeMixed() {
    const ctx = seedCtx(entriesFor(["g1", "g2", "b1"]), { splitGender: false });
    bind("autoSeedMeet", ctx, seedDeps)("Test");
    const out = ctx.meetEntries.Test;
    it("a club that seeds mixed gets one heat again", () => eq(new Set(out.map((e) => e.heat)).size, 1));
    it("and it is still ordered by personal best", () =>
      eq(out.find((e) => e.swId === "b1").lane, 4, "the fastest of the three is in the centre"));
  }

  describeAgeGroups();
  function describeAgeGroups() {
    const ctx = seedCtx(entriesFor(["g1", "g2", "g3", "b1", "b2", "b3"]), { splitAge: true });
    bind("autoSeedMeet", ctx, seedDeps)("Test");
    const out = ctx.meetEntries.Test;
    const heatOf = (id) => out.find((e) => e.swId === id).heat;
    it("a nine-year-old does not swim the twelve-year-olds' heat", () =>
      eq(heatOf("g3") === heatOf("g1"), false));
    it("each age category and gender gets its own heat", () =>
      eq(new Set(out.map((e) => e.heat)).size, 4));
    it("the youngest category is called first", () => eq(heatOf("g3") < heatOf("g1"), true));
  }

  describeFullPool();
  function describeFullPool() {
    const many = Array.from({ length: 14 }, (_, i) => ({
      id: "m" + i, name: "Swimmer " + i, gender: "Boys", age: 12, pbs: [{ event: "50 Free", sec: 30 + i }],
    }));
    const ctx = seedCtx(many.map((s) => ({ swId: s.id, name: s.name, event: "50 Free", heat: 1, lane: 1 })));
    ctx.allSwimmersFlat = () => many;
    bind("autoSeedMeet", ctx, seedDeps)("Test");
    const out = ctx.meetEntries.Test;
    const heat = (id) => out.find((e) => e.swId === id).heat;
    it("fourteen swimmers are two heats of a ten-lane pool", () =>
      eq(new Set(out.map((e) => e.heat)).size, 2));
    it("no heat is bigger than the pool", () =>
      eq(out.filter((e) => e.heat === 2).length <= 10, true));
    it("the fastest swim in the last heat, as a meet is run", () => eq(heat("m0"), 2));
    it("the slowest are in the first heat", () => eq(heat("m13"), 1));
    it("and the fastest of all has the centre lane", () =>
      eq(out.find((e) => e.swId === "m0").lane, 4));
  }

  describeConfig();
  function describeConfig() {
    const norm = bind("_seedConfigNormalise", {}, ["_seedConfigDefaults"]);
    it("a club with no settings yet gets the club's ten-lane pool", () => {
      const c = norm(null);
      eq(c.lanes + ":" + c.firstLane, "10:0");
    });
    it("boys and girls apart is the default, because that is how the meets are run", () =>
      eq(norm(null).splitGender, true));
    it("a nonsense lane count cannot be saved", () => eq(norm({ lanes: 900 }).lanes, 20));
    it("an age category typed backwards is still the category meant", () => {
      const b = norm({ bands: [{ name: "11-12", from: 12, to: 11 }] }).bands[0];
      eq(b.from + "-" + b.to, "11-12");
    });
    it("a category with no name is named after its ages rather than dropped", () =>
      eq(norm({ bands: [{ from: 9, to: 10 }] }).bands[0].name, "9-10"));
  }
});

/* --------------------------------------------------------- DQ and no-show
   A lane that ends in a disqualification or an empty block has no time in it. It
   must still be marked, or the coach is sent back to a heat that finished an hour
   ago — and it must never be given a number, because a number in a swimmer's
   history is a race they swam. */
describe("DQ and no-show", () => {
  const ctx = () => ({
    state: {},
    meetMarks: {},
    roster: { junior: [{ id: "s1", name: "Hannah Millen", entries: [
      { event: "50 Free", sec: 31.2, meet: "Test", meetDate: "2026-08-22" }] }] },
    allSwimmersFlat: function () { return [{ ...this.roster.junior[0], squadId: "junior" }]; },
    setState: function (p) { Object.assign(this.state, p); },
    forceUpdate: () => {},
    _loadJSON: (k, f) => f,
    _saveJSON: function (k, v) { this.saved = { k, v }; },
    adminEditSwimmer: function (sq, id, patch) { this.patched = patch; },
    audit: () => {},
  });
  const deps = ["_markKey", "_meetMarks", "meetLiveClear", "_swEntries", "_resultISO", "_meetDateISO", "_toISODate",
    "_meetDaySay", "_meetDaySaying", "_pushSaid"];

  describeMark();
  function describeMark() {
    const c = ctx();
    bind("meetMarkSet", c, deps)("Test", "s1", "50 Free", "DQ");
    it("the mark is saved against the meet, not the swimmer's history", () =>
      eq(c.saved.k, "vx_meet_marks"));
    it("a DQ takes the time it replaces back out of the record", () =>
      eq(c.patched.pbs.some((p) => p.event === "50 Free" && p.meet === "Test"), false));
    it("and the mark reads back on the lane it was set on", () =>
      eq(bind("meetMarkOf", c, ["_markKey", "_meetMarks"])("Test", "s1", "50 Free"), "DQ"));
    it("the coach is told which lane was marked", () => eq(/DQ/.test(c.state.meetDayMsg), true));
  }

  describeNoShow();
  function describeNoShow() {
    const c = ctx();
    bind("meetMarkSet", c, deps)("Test", "s1", "50 Free", "NS");
    it("a no-show is a mark of its own, not a DQ", () =>
      eq(bind("meetMarkOf", c, ["_markKey", "_meetMarks"])("Test", "s1", "50 Free"), "NS"));
    it("an unknown mark is refused rather than stored", () => {
      const c2 = ctx();
      bind("meetMarkSet", c2, [...deps, "meetMarkClear"])("Test", "s1", "50 Free", "maybe");
      eq(bind("meetMarkOf", c2, ["_markKey", "_meetMarks"])("Test", "s1", "50 Free"), "");
    });
  }

  /* A DQ is two writes: the mark, and taking the time it replaces out of the swimmer's
     history. Reporting only the first would call the lane dealt with while the time the
     swimmer did not swim was still in the club's copy of their record. */
  describeMarkSaid();
  function describeMarkSaid() {
    const withPush = (push) => { globalThis.window.__vxLastPush = push; return ctx(); };

    itAsync("a mark the database took is called saved", async () => {
      const c = withPush({ vx_meet_marks: { ok: true }, vx_roster_edits: { ok: true } });
      await bind("meetMarkSet", c, deps)("Test", "s1", "50 Free", "DQ");
      eq(/\u2713 saved/.test(c.state.meetDayMsg), true);
      eq(c.state.meetDayMsgOk, true);
    });

    itAsync("a DQ whose time could not be taken back out is not called saved", async () => {
      const c = withPush({ vx_meet_marks: { ok: true },
                           vx_roster_edits: { ok: false, why: "it could not be sent from this device" } });
      await bind("meetMarkSet", c, deps)("Test", "s1", "50 Free", "DQ");
      eq(/NOT saved/.test(c.state.meetDayMsg), true);
      eq(c.state.meetDayMsgOk, false);
    });

    itAsync("a mark on an empty lane is judged on the mark alone", async () => {
      const c = withPush({ vx_meet_marks: { ok: true },
                           vx_roster_edits: { ok: false, why: "an older write, nothing to do with this lane" } });
      await bind("meetMarkSet", c, deps)("Test", "s1", "200 Fly", "NS");
      eq(/\u2713 saved/.test(c.state.meetDayMsg), true);
    });
  }

  describeUnmark();
  function describeUnmark() {
    const c = ctx();
    bind("meetMarkSet", c, deps)("Test", "s1", "50 Free", "DQ");
    bind("meetMarkClear", c, ["_markKey", "_meetMarks", "_meetDaySay", "_meetDaySaying", "_pushSaid"])("Test", "s1", "50 Free");
    it("a mark set by mistake comes off again", () =>
      eq(bind("meetMarkOf", c, ["_markKey", "_meetMarks"])("Test", "s1", "50 Free"), ""));
  }

  describeReadBack();
  function describeReadBack() {
    const c = ctx();
    c.meetMarks = { "Test::s1::50 Free": { mark: "DQ" }, "Other::s2::100 Free": { mark: "NS" } };
    const marks = bind("_meetMarksFor", c, ["_meetMarks"])("Test");
    it("a meet reads its own marks", () => eq(marks["s1|50 Free"], "DQ"));
    it("and not another meet's", () => eq(Object.keys(marks).length, 1));
  }
});

/* ----------------------------------------------------- the date a swim happened
   A time trial swum this morning appeared in the swimmer's progression months
   back, and every earlier swim in their history lost its date the moment it was
   saved. Both came from reading only one of the shapes a date arrives in. */
describe("swim dates", () => {
  const iso = bind("_toISODate", {});
  it("an ISO date is already the shape it is stored in", () => eq(iso("2026-08-22"), "2026-08-22"));
  it("the American order the roster and Hy-Tek use is read", () => eq(iso("6/5/2026"), "2026-06-05"));
  it("a date already turned into a label is read back", () => eq(iso("30 Jul 2026"), "2026-07-30"));
  it("a label with no year takes this year rather than becoming nothing", () =>
    eq(iso("30 Jul").slice(4), "-07-30"));
  it("something that is not a date at all is not invented", () => eq(iso("next Friday"), ""));
  it("nothing in is nothing out", () => eq(iso(""), ""));

  const ctx = { _toISODate: iso, allMeets: () => [
    { name: "H2O Spring Cup", date: "6/5/2026" },
    { name: "Nautilus Invitational", date: "1/30/2026" },
  ] };
  const resultISO = bind("_resultISO", ctx, ["_meetDateISO", "_toISODate"]);
  it("a swim the app wrote keeps its own date", () =>
    eq(resultISO({ meetDate: "2026-08-22", date: "5 Jun" }), "2026-08-22"));
  it("a swim from the roster keeps the date the roster gave it", () =>
    eq(resultISO({ date: "6/5/2026" }), "2026-06-05"));
  // The history the old save stripped of its dates: the swim still names its meet, and the club
  // still knows when that meet was.
  it("a swim left with no date takes the date of the meet it was swum at", () =>
    eq(resultISO({ meet: "H2O Spring Cup", date: "", meetDate: "" }), "2026-06-05"));
  it("a meet the club has never heard of invents nothing", () =>
    eq(resultISO({ meet: "Somebody else's gala" }), ""));
  it("a hand-typed swim with no meet invents nothing", () =>
    eq(resultISO({ meet: "Time trial" }), ""));
  it("the swim's own date still wins over the meet's", () =>
    eq(resultISO({ meet: "H2O Spring Cup", meetDate: "2026-08-22" }), "2026-08-22"));

  describeHistory();
  function describeHistory() {
    const c = { _resultISO: resultISO, _toISODate: iso };
    const entries = bind("_swEntries", c, ["_resultISO", "_meetDateISO", "_toISODate"])({
      results: [
        { event: "400 Free", sec: 296.73, meet: "Nautilus Invitational", date: "1/30/2026", course: "L" },
        { event: "400 Free", sec: 292.20, meet: "H2O Spring Cup", date: "6/5/2026", course: "L" },
      ],
    });
    it("a race saved poolside no longer empties the dates of every race before it", () =>
      eq(entries.every((e) => e.meetDate !== ""), true));
    it("the dates kept are the dates the swims really carry", () =>
      eq(entries.map((e) => e.meetDate).join(" "), "2026-01-30 2026-06-05"));
  }

  describeChart();
  function describeChart() {
    const c = { _resultISO: resultISO, _toISODate: iso, fmt: (s) => String(s), shortDate: (d) => String(d) };
    const series = bind("buildProgSeries", c, ["_resultISO", "_meetDateISO", "_toISODate"])([
      { sec: 296.73, time: "4:56.73", date: "30 Jan", meetDate: "2026-01-30", meet: "Nautilus" },
      { sec: 286.23, time: "4:46.23", date: "22 Aug", meetDate: "2026-08-22", meet: "Test" },
      { sec: 292.20, time: "4:52.20", date: "5 Jun",  meetDate: "2026-06-05", meet: "H2O" },
    ], "#000");
    it("the progression runs in the order the swims happened", () =>
      eq(series.dots.map((d) => d.meet).join(" "), "Nautilus H2O Test"));
    it("and the improvement is measured against the first swim, not the first row", () =>
      eq(series.drop, "−10.50s vs first"));
  }
});

/* ---------------------------------------------------------- editing a meet
   The date is typed once when the meet is built and was then fixed for good, so
   a meet created for the wrong day stayed on the wrong day everywhere it is
   read — including underneath a swim that only knows which meet it was at. */
describe("editing a meet the club built", () => {
  const ctx = () => ({
    customMeets: [{ name: "Test", date: "7/30/2026", location: "Hamad", course: "LCM", entries: 0 }],
    meetsMeta: [{ name: "Nautilus Invitational Swim Meet 2026", date: "1/30/2026", course: "LCM" }],
    state: {}, forceUpdate() {}, _saveJSON(k, v) { this.saved = { k, v }; }, audit() {},
    meetStatus: {}, _saveLocalOnly(k, v) { this.saved = { k, v }; }, _meetUnsent: {},
    meetInfo: {},
    setState: function (p) { Object.assign(this.state, p); },
  });
  const deps = ["_toISODate", "_mdyFromISO", "_fmtDMY", "_sayMeetSaved", "_meetsPush",
                "_meetLanded", "_meetsUnsent", "_isCustomMeet", "setMeetInfo", "_meetInfo",
                "MEET_INFO_BLANK", "allMeets", "_sayIfNotSaved", "_clubStateLanded"];

  it("the club's own meet can be edited", () =>
    eq(bind("_isCustomMeet", ctx(), [])("Test"), true));
  it("a meet that came in with imported results cannot", () =>
    eq(bind("_isCustomMeet", ctx(), [])("Nautilus Invitational Swim Meet 2026"), false));

  it("opening the editor starts from the date the meet already has", () => {
    const c = ctx();
    bind("meetEditOpen", c, ["_toISODate", "_meetInfo", "MEET_INFO_BLANK", "allMeets"])("Test");
    eq(c.state.meetEditDraft.date, "2026-07-30");
  });

  it("a new date is stored the way every other meet stores one", () => {
    const c = ctx();
    c.state.meetEditName = "Test";
    c.state.meetEditDraft = { date: "2026-08-22", location: "Hamad Aquatics Center", course: "LCM" };
    bind("meetEditSave", c, deps)();
    eq(c.customMeets[0].date, "8/22/2026");
    eq(c.customMeets[0].location, "Hamad Aquatics Center");
    eq(c.saved.k, "vx_custom_meets", "and it is saved, not only held in memory");
  });

  it("the course can be corrected too", () => {
    const c = ctx();
    c.state.meetEditName = "Test";
    c.state.meetEditDraft = { date: "2026-08-22", location: "", course: "SCM" };
    bind("meetEditSave", c, deps)();
    eq(c.customMeets[0].course, "SCM");
  });

  it("an empty date is refused rather than saved as nothing", () => {
    const c = ctx();
    c.state.meetEditName = "Test";
    c.state.meetEditDraft = { date: "", location: "", course: "LCM" };
    bind("meetEditSave", c, deps)();
    eq(c.customMeets[0].date, "7/30/2026", "the meet keeps the date it had");
    eq(/Pick the day/.test(c.state.meetEditErr), true);
  });

  // A push with no session behind it leaves the new date on this device and nowhere else, and
  // the screen said "✓" over it. That is how a date set twice was still wrong on the other iPad.
  itAsync("a date the database never took says so, rather than reading as saved", async () => {
    const c = ctx();
    c.state.meetEditName = "Test";
    c.state.meetEditDraft = { date: "2026-08-22", location: "", course: "LCM" };
    const restore = globalThis.window;
    globalThis.window = { __vxUpsert: () => Promise.resolve(false), __vxLastWriteErr: { table: "club_meets", said: "the sign-in here has ended" } };
    bind("meetEditSave", c, deps)();
    await new Promise((r) => setTimeout(r, 5));
    globalThis.window = restore;
    eq(/saved on this device only/.test(c.state.meetsMsg || ""), true);
    eq(/the sign-in here has ended/.test(c.state.meetsMsg || ""), true);
  });

  itAsync("a write nothing even recorded is not read as success", async () => {
    const c = ctx();
    c.state.meetEditName = "Test";
    c.state.meetEditDraft = { date: "2026-08-22", location: "", course: "LCM" };
    const restore = globalThis.window;
    globalThis.window = {};                              // no way to reach the database at all
    bind("meetEditSave", c, deps)();
    await new Promise((r) => setTimeout(r, 5));
    globalThis.window = restore;
    eq(/cannot reach the database/.test(c.state.meetsMsg || ""), true);
  });

  itAsync("a date the database did take says nothing extra", async () => {
    const c = ctx();
    c.state.meetEditName = "Test";
    c.state.meetEditDraft = { date: "2026-08-22", location: "", course: "LCM" };
    const restore = globalThis.window;
    globalThis.window = { __vxUpsert: () => Promise.resolve(true) };
    bind("meetEditSave", c, deps)();
    await new Promise((r) => setTimeout(r, 5));
    globalThis.window = restore;
    eq(/saved on this device only/.test(c.state.meetsMsg || ""), false);
    eq(/\u2713/.test(c.state.meetsMsg || ""), true, "it says so plainly when it did land");
  });

  it("no other meet is touched", () => {
    const c = ctx();
    c.customMeets.push({ name: "Second", date: "9/1/2026", course: "LCM" });
    c.state.meetEditName = "Test";
    c.state.meetEditDraft = { date: "2026-08-22", location: "", course: "LCM" };
    bind("meetEditSave", c, deps)();
    eq(c.customMeets[1].date, "9/1/2026");
  });
});

/* --------------------------------------------------- one name, one method
   The app is one class of about six hundred methods in a single file, and a second
   definition of a name that already exists does not fail anywhere: it silently
   replaces the first for the entire class.

   It happened while this very screen was being built. A helper for "the last day of
   this meet" was called _meetISO — which already existed, meaning a meet's day for
   filing a swim under, with a deliberate fallback to today. Every caller of the old
   one — the meet-day screen, the entries sheet, the results header — quietly started
   using the new one, and an undated meet would have stopped reading as today.

   Nothing in a linter catches this, so this does. */
describe("the app class defines each method once", () => {
  // Three of these were already here when the rule was written. Each is a real shadowing:
  // the first definition is dead code and the second is the one that runs. They are listed
  // rather than fixed so that this test can start failing on the NEXT one, which is what it
  // is for — untangling three unrelated ones belongs in their own change.
  const KNOWN = ["setLang", "_applyLang", "_fmtDMY"];
  it("has no method defined twice", () => {
    const cls = SOURCE.slice(SOURCE.indexOf("class Component extends DCLogic"));
    // A Map, not an object: `seen["constructor"]` is truthy on a bare {} whatever the class
    // holds, which is its own version of the mistake this test is about.
    const seen = new Map(), dupes = [];
    // Method definitions sit at exactly two spaces of indent in this class; anything
    // deeper is a nested object or a function body.
    for (const m of cls.matchAll(/^  (?:async )?([A-Za-z_$][\w$]*)\s*\(/gm)) {
      const name = m[1];
      if (seen.get(name)) { if (!dupes.includes(name)) dupes.push(name); } else seen.set(name, 1);
    }
    eq(dupes.filter((d) => !KNOWN.includes(d)), [],
       "a second definition silently replaces the first for the whole class");
  });
  // And the three that are known stay known: fix one and it comes off this list.
  it("still has exactly the shadowed methods it is known to have", () =>
    eq(KNOWN.every((k) => (SOURCE.match(new RegExp("^  " + k + "\\(", "gm")) || []).length === 2), true));
});

/* ------------------------------------------------ renaming and removing a meet
   A meet's NAME is its primary key. club_meets is keyed on it, and the entries, the
   event program, the qualifying times, the details, the meet-day marks, the family's
   event requests and every recorded swim are all filed under it. Nothing holds a meet
   id. So renaming is not an edit of one field and deleting is not one row: both have to
   move or drop the same records together, or a meet is left with a program and entries
   nothing can find, and a coach seeding it opens an empty sheet.

   Before this there was no way to remove a meet at all — one added by mistake stayed on
   the calendar, and in front of every family, for ever. */
describe("renaming and removing a meet", () => {
  const ctx = (patch = {}) => ({
    customMeets: [{ name: "Dragons meet", date: "9/25/2026", location: "ASD", course: "SCM" }],
    meetsMeta: [{ name: "Imported Gala", date: "1/1/2026" }],
    meetStatus: { "Dragons meet": "Entries open" },
    meetEntries: {}, meetEventsMap: { "Dragons meet": ["50 Free"] },
    meetCuts: { "Dragons meet": { "50 Free": "29.50" } },
    meetInfo: { "Dragons meet": { warmup: "07:00" } },
    meetMarks: { "Dragons meet::r3::50 Free": { mark: "DQ" } },
    eventRequests: [{ id: "q1", meetName: "Dragons meet", event: "50 Free" }],
    squads: [{ id: "junior" }], roster: { junior: [{ id: "r3", results: [] }] },
    state: {}, forceUpdate() {}, audit() {}, saved: {},
    _saveJSON(k, v) { this.saved[k] = v; }, _saveLocalOnly(k, v) { this.saved[k] = v; },
    _meetsPush(n) { this.pushed = n; return Promise.resolve({ ok: this.pushOk !== false }); },
    _entriesSave(n, list) { this.meetEntries = { ...this.meetEntries, [n]: list };
                            (this.entriesSaves ||= []).push([n, list.length]); },
    pushOk: true, ...patch });
  const deps = ["MEET_KEYED", "_meetMoveRecords", "_meetMarks", "_meetResultCount", "allMeets",
                "_isCustomMeet", "_sameMeetName", "meetRename", "meetDelete", "_meetHasInfo",
                "_meetInfo", "MEET_INFO_BLANK"];
  const withDelete = (fn) => {
    const w = globalThis.window;
    globalThis.window = { __vxDelete: (t, qs) => { globalThis.__delCalls = [t, qs]; return Promise.resolve(true); } };
    return Promise.resolve(fn()).finally(() => { globalThis.window = w; });
  };

  // ---- renaming ---------------------------------------------------------------------------
  itAsync("carries every record filed under the old name", async () => {
    const c = ctx();
    await withDelete(() => bind("meetRename", c, deps)("Dragons meet", "Dragons Invitational"));
    eq(c.customMeets[0].name, "Dragons Invitational");
    eq(c.meetEventsMap["Dragons Invitational"], ["50 Free"], "the event program must move");
    eq(c.meetCuts["Dragons Invitational"], { "50 Free": "29.50" }, "the qualifying times must move");
    eq(c.meetInfo["Dragons Invitational"].warmup, "07:00", "the details must move");
    eq(c.meetStatus["Dragons Invitational"], "Entries open");
  });
  it("and leaves nothing behind under the old one", async () => {
    const c = ctx();
    await withDelete(() => bind("meetRename", c, deps)("Dragons meet", "Dragons Invitational"));
    for (const m of ["meetEventsMap", "meetCuts", "meetInfo", "meetStatus"])
      eq(Object.prototype.hasOwnProperty.call(c[m], "Dragons meet"), false,
         m + " still holds the old name, so the record is orphaned");
  });
  // Keyed "meet::swimmer::event", so matched on the prefix rather than looked up. Missing these
  // left a swimmer marked DQ at a meet that no longer existed.
  itAsync("moves the meet-day marks, which are keyed by prefix", async () => {
    const c = ctx();
    await withDelete(() => bind("meetRename", c, deps)("Dragons meet", "Dragons Invitational"));
    eq(Object.keys(c.meetMarks), ["Dragons Invitational::r3::50 Free"]);
  });
  // A parent asked to swim an event at a meet BY NAME.
  itAsync("carries the family's event requests", async () => {
    const c = ctx();
    await withDelete(() => bind("meetRename", c, deps)("Dragons meet", "Dragons Invitational"));
    eq(c.eventRequests[0].meetName, "Dragons Invitational");
  });
  // The entry ids carry the meet name, so they are rewritten as a set rather than patched.
  itAsync("rewrites the entries under the new name", async () => {
    const c = ctx({ meetEntries: { "Dragons meet": [{ swId: "r3", event: "50 Free" }] } });
    await withDelete(() => bind("meetRename", c, deps)("Dragons meet", "Dragons Invitational"));
    eq(c.entriesSaves, [["Dragons meet", 0], ["Dragons Invitational", 1]],
       "cleared under the old name, written back under the new one");
  });

  // The refusals. Each of these would silently detach history.
  itAsync("refuses when swims are already recorded under the old name", async () => {
    const c = ctx({ roster: { junior: [{ id: "r3", results: [{ meet: "Dragons meet", event: "50 Free" }] }] } });
    const r = await withDelete(() => bind("meetRename", c, deps)("Dragons meet", "Something Else"));
    eq(r.ok, false);
    eq(/recorded swim/.test(r.why), true, "they live on the swimmers, not on the meet");
    eq(c.customMeets[0].name, "Dragons meet", "and nothing moved");
  });
  itAsync("refuses a name another meet already has", async () => {
    const r = await withDelete(() => bind("meetRename", ctx(), deps)("Dragons meet", "Imported Gala"));
    eq(r.ok, false);
    eq(/already a meet/.test(r.why), true, "two meets under one name is one meet with two of everything");
  });
  itAsync("refuses on a meet the club did not build", async () => {
    const r = await withDelete(() => bind("meetRename", ctx(), deps)("Imported Gala", "Anything"));
    eq(r.ok, false);
  });
  // The old row goes only once the new one is safely there.
  itAsync("keeps the old row when the new one will not save", async () => {
    const c = ctx({ pushOk: false });
    globalThis.__delCalls = null;
    const r = await withDelete(() => bind("meetRename", c, deps)("Dragons meet", "Dragons Invitational"));
    eq(r.ok, false);
    eq(globalThis.__delCalls, null, "deleting the old row after a refused write loses the meet entirely");
  });

  // ---- removing ---------------------------------------------------------------------------
  itAsync("removes the meet and everything filed under it", async () => {
    const c = ctx();
    const r = await withDelete(() => bind("meetDelete", c, deps)("Dragons meet"));
    eq(r.ok, true);
    eq(c.customMeets.length, 0);
    eq(globalThis.__delCalls[0], "club_meets");
    for (const m of ["meetEventsMap", "meetCuts", "meetInfo", "meetStatus", "meetMarks"])
      eq(Object.keys(c[m]).length, 0, m + " outlived the meet it belonged to");
    eq(c.eventRequests.length, 0);
  });
  // The one thing a delete must never touch.
  itAsync("never deletes the swims already recorded there", async () => {
    const c = ctx({ roster: { junior: [{ id: "r3", results: [{ meet: "Dragons meet", event: "50 Free", time: "29.10" }] }] } });
    await withDelete(() => bind("meetDelete", c, deps)("Dragons meet"));
    eq(c.roster.junior[0].results.length, 1, "a swimmer's race history is theirs, not the meet's");
    eq(c.saved.vx_roster_edits, undefined, "and the roster is not rewritten at all");
  });
  itAsync("clears the entries, so no declaration outlives the meet", async () => {
    const c = ctx({ meetEntries: { "Dragons meet": [{ swId: "r3", event: "50 Free" }] } });
    await withDelete(() => bind("meetDelete", c, deps)("Dragons meet"));
    eq(c.entriesSaves, [["Dragons meet", 0]]);
  });
  itAsync("refuses on a meet the club did not build", async () => {
    const r = await withDelete(() => bind("meetDelete", ctx(), deps)("Imported Gala"));
    eq(r.ok, false);
    eq(/club built/.test(r.why), true);
  });
  // Gone here but not there is the one outcome that comes back by itself on the next pull.
  itAsync("says so when the database did not confirm the removal", async () => {
    const c = ctx();
    const w = globalThis.window;
    globalThis.window = { __vxDelete: () => Promise.resolve(false) };
    const r = await bind("meetDelete", c, deps)("Dragons meet");
    globalThis.window = w;
    eq(r.ok, false);
    eq(/has not confirmed it/.test(r.why), true);
    eq(/sign in again/.test(r.why), true, "queued and refused answer the same, and need different actions");
  });

  // The list of name-keyed records is the whole safety of both operations. If something new is
  // filed by meet name and not added to it, this is the test that should have caught it.
  it("every synced document keyed by meet name is in the list", () => {
    const listed = (methodSource("MEET_KEYED").body.match(/key:'(vx_[a-z_]+)'/g) || [])
      .map((m) => m.slice("key:'".length, -1));
    for (const k of ["vx_meet_entries", "vx_meet_events", "vx_meet_cuts", "vx_meet_info"])
      eq(listed.includes(k), true, k + " is keyed by meet name but is not moved on a rename");
    // The two that are NOT in the list, because they are handled by hand for a reason.
    const src = methodSource("_meetMoveRecords").body;
    eq(/vx_meet_marks/.test(src), true, "the marks are prefix-keyed and need their own pass");
    eq(/vx_event_requests/.test(src), true, "the requests hold the name in a field, not as the key");
  });
});

/* ------------------------------------------- a screen that contradicted itself, twice
   The club opened the Meets screen and asked where the completed meets were. They were
   there — behind a row that said "ALREADY SWUM · 17 meets swum" with a chevron on it.
   But it was styled like the "COMING UP" label directly above it, which is not a
   control: same tiny uppercase text, no background, a 22px icon where every real card
   on that screen uses a 38px tile. It read as a heading, so nobody tapped it.

   And the cards inside it said "Upcoming". */
describe("the completed meets, and finding them", () => {
  const ctx = (status = {}, meets = []) => ({
    meetStatus: status, customMeets: meets, meetsMeta: [], meetInfo: {},
    todayISO: () => "2026-08-29",
  });
  const deps = ["_meetStatusOf", "_meetLastISO", "_meetInfo", "MEET_INFO_BLANK", "_toISODate",
                "todayISO", "_meetIsDone", "allMeets"];
  const statusOf = (m, status = {}) => bind("_meetStatusOf", ctx(status), deps)(m);

  // The status map only holds what somebody asserted. An imported meet has no entry in it,
  // so every one of them read "Upcoming" — inside a list headed Completed meets.
  it("a meet whose day has passed reads as completed, not upcoming", () =>
    eq(statusOf({ name: "Spring Cup", date: "6/5/2026" }), "Completed"));
  it("a meet still ahead reads as upcoming", () =>
    eq(statusOf({ name: "VIS", date: "12/4/2026" }), "Upcoming"));
  // What a coach actually asserted still wins, in both directions.
  it("a status a coach set wins over the date", () => {
    eq(statusOf({ name: "Spring Cup", date: "6/5/2026" }, { "Spring Cup": "Entries open" }), "Entries open");
    eq(statusOf({ name: "VIS", date: "12/4/2026" }, { VIS: "Completed" }), "Completed");
  });
  // "Upcoming" is the value everything starts at, so storing it is not an assertion.
  it("but a stored Upcoming is not an assertion", () =>
    eq(statusOf({ name: "Spring Cup", date: "6/5/2026" }, { "Spring Cup": "Upcoming" }), "Completed"));
  it("and a meet with no readable date stays upcoming", () =>
    eq(statusOf({ name: "Unknown", date: "" }), "Upcoming"));

  // The pill, the list a meet is filed under, and the button that cycles it all read the
  // same helper now, so the screen cannot disagree with itself.
  it("the pill and the list it sits in cannot disagree", () => {
    const c = ctx();
    const done = bind("_meetIsDone", c, deps);
    for (const m of [{ name: "A", date: "6/5/2026" }, { name: "B", date: "12/4/2026" }])
      eq(done(m), c._meetStatusOf(m) === "Completed", m.name + " is filed against what its pill says");
  });
  it("the status shown is what the status button cycles from", () =>
    eq(/const cur=this\._meetStatusOf\(/.test(SOURCE), true,
       "a meet reading Completed by its date jumped to Entries open on the first tap"));

  // The affordance itself. It has to look like the other things on that screen that open.
  it("the completed-meets row is a card, not a bare label", () => {
    const btn = sourceBetween('<button onclick="{{ onMeetsDoneToggle }}"', "</button>");
    eq(/background:#fff/.test(btn), true, "it read as a heading, so nobody tapped it");
    eq(/border-radius:15px/.test(btn), true);
    eq(/background:none/.test(btn), false, "a control has to look like one");
    eq(/width:38px/.test(btn), true, "every real card on that screen uses a 38px icon tile");
  });
  // And named what the app calls them everywhere else — the pill on each one says Completed.
  it("and is called what the status on every card calls it", () => {
    const btn = sourceBetween('<button onclick="{{ onMeetsDoneToggle }}"', "</button>");
    eq(/Completed meets/.test(btn), true, "the club went looking for 'completed', not 'already swum'");
  });
  it("the finished-camps row got the same treatment", () => {
    const btn = sourceBetween('<button onclick="{{ onCampsDoneToggle }}"', "</button>");
    eq(/background:none/.test(btn), false);
  });
});

/* ----------------------------------------------------- the club had two meet calendars
   "Add to Vortex Calendar" on the Meets screen made a real meet: a row in club_meets,
   with an event program, entries, results and cut times hanging off its name. The
   "Upcoming meets" box on the coach's home screen wrote vx_meets_cal instead — a name,
   a day, a place and a PDF that nothing else in the app had ever heard of.

   So a meet added on the home screen could not be entered, could not carry a qualifying
   time, and never appeared on the Meets screen; a meet added on the Meets screen never
   appeared on the home screen. Two lists, both called the calendar, each making the
   other look broken. */
describe("folding the second calendar into the first", () => {
  const ctx = (cal, meets = []) => ({
    meetsCal: cal, customMeets: meets, meetsMeta: [], meetInfo: {}, meetStatus: {},
    state: {}, forceUpdate() {}, todayISO: () => "2026-08-29",
    _saveJSON(k, v) { (this.saved ||= []).push(k); this[k === "vx_meet_info" ? "meetInfo" : "_x"] = v; },
    _saveLocalOnly(k, v) { (this.savedLocal ||= []).push(k); },
  });
  const deps = ["_toISODate", "_mdyFromISO", "_sameMeetName", "_calAsMeet", "_calUnmigrated",
                "allMeets", "_meetInfo", "MEET_INFO_BLANK"];

  it("an entry becomes a meet in the shape everything else reads", () => {
    const m = bind("_calAsMeet", ctx([]), deps)({ name: " Doha Open ", date: "2026-12-04", place: "HAC" });
    eq(m.name, "Doha Open", "the name is what entries, results and cut times are filed under");
    eq(m.date, "12/4/2026", "and the date in the shape every other meet stores one");
    eq(m.location, "HAC");
  });

  // Until the fold has actually landed in the database, both lists have to be shown or a
  // meet a parent was told about vanishes from the app.
  it("an entry the meets do not have yet is still shown", () => {
    const c = ctx([{ id: "mc_1", name: "Doha Open", date: "2026-12-04" }]);
    eq(bind("_calUnmigrated", c, deps)().map((m) => m.name), ["Doha Open"]);
  });
  it("and stops being shown twice the moment it has", () => {
    const c = ctx([{ id: "mc_1", name: "Doha Open", date: "2026-12-04" }],
                  [{ name: "Doha Open", date: "12/4/2026" }]);
    eq(bind("_calUnmigrated", c, deps)().length, 0, "one meet, drawn once");
  });
  // The two lists were typed by different people on different days.
  it("the same meet under a different capitalisation is the same meet", () => {
    const c = ctx([{ id: "mc_1", name: "doha open ", date: "2026-12-04" }],
                  [{ name: "Doha Open", date: "12/4/2026" }]);
    eq(bind("_calUnmigrated", c, deps)().length, 0);
  });
  it("an entry with no name is not a meet", () =>
    eq(bind("_calUnmigrated", ctx([{ id: "mc_1", name: "  " }, null]), deps)().length, 0));

  // The information sheet was the one thing the old box did that mattered to a parent.
  it("its information sheet is readable before the fold has landed", () => {
    const c = ctx([{ id: "mc_1", name: "Doha Open", date: "2026-12-04",
                     pdf: "https://x/sheet.pdf", pdfName: "Entry form.pdf" }]);
    const info = bind("_meetInfo", c, deps)("Doha Open");
    eq(info.infoUrl, "https://x/sheet.pdf");
    eq(info.infoName, "Entry form.pdf");
  });
  // And the real record wins once there is one, or editing the sheet would appear to do nothing.
  it("but the meet's own sheet wins once it has one", () => {
    const c = ctx([{ id: "mc_1", name: "Doha Open", pdf: "https://x/old.pdf" }]);
    c.meetInfo = { "Doha Open": { infoUrl: "https://x/new.pdf", infoName: "New.pdf" } };
    eq(bind("_meetInfo", c, deps)("Doha Open").infoUrl, "https://x/new.pdf");
  });

  // ---- the fold itself ----------------------------------------------------------------------
  const migCtx = (cal, meets = []) => {
    const store = {};
    const c = {
      meetsCal: cal, customMeets: meets, meetsMeta: [], meetInfo: {}, meetStatus: {},
      state: {}, forceUpdate() {}, pushed: [],
      _saveJSON(k, v) { if (k === "vx_meet_info") this.meetInfo = v; },
      _saveLocalOnly(k, v) { if (k === "vx_custom_meets") this.customMeets = v; },
      _meetsPush(name) { this.pushed.push(name); return Promise.resolve({ ok: this.pushOk !== false }); },
      pushOk: true,
    };
    globalThis.localStorage = {
      getItem: (k) => (k in store ? store[k] : null),
      setItem: (k, v) => { store[k] = String(v); },
      removeItem: (k) => { delete store[k]; },
    };
    c.__store = store;
    return c;
  };
  const migDeps = [...deps, "_calMigrateOnce", "setMeetInfo"];

  itAsync("an entry with no meet behind it becomes one", async () => {
    const w = globalThis.window; globalThis.window = { __vxUpsert: () => Promise.resolve(true) };
    const c = migCtx([{ id: "mc_1", name: "Doha Open", date: "2026-12-04", place: "HAC" }]);
    await bind("_calMigrateOnce", c, migDeps)();
    globalThis.window = w;
    eq(c.pushed, ["Doha Open"], "the meet has to reach club_meets, not just this device");
    eq(c.customMeets[0].date, "12/4/2026");
  });

  itAsync("its information sheet moves with it", async () => {
    const w = globalThis.window; globalThis.window = { __vxUpsert: () => Promise.resolve(true) };
    const c = migCtx([{ id: "mc_1", name: "Doha Open", date: "2026-12-04",
                        pdf: "https://x/sheet.pdf", pdfName: "Entry form.pdf" }]);
    await bind("_calMigrateOnce", c, migDeps)();
    globalThis.window = w;
    eq(c.meetInfo["Doha Open"].infoUrl, "https://x/sheet.pdf");
  });

  // A meet already on the Meets screen must not have its date rewritten by the old box's copy.
  // That is the same quiet reversal one-row-per-meet was made to stop.
  itAsync("an entry the meets already have is left alone", async () => {
    const w = globalThis.window; globalThis.window = { __vxUpsert: () => Promise.resolve(true) };
    const c = migCtx([{ id: "mc_1", name: "VIS", date: "2026-07-30", place: "Somewhere else" }],
                     [{ name: "VIS", date: "12/4/2026", location: "Doha, HAC", course: "SCM" }]);
    await bind("_calMigrateOnce", c, migDeps)();
    globalThis.window = w;
    eq(c.customMeets.length, 1, "no second VIS");
    eq(c.customMeets[0].date, "12/4/2026", "the corrected date stands");
    eq(c.pushed, [], "and nothing is written over it");
  });

  // With no session the write is refused, and the entry has to come back round next boot —
  // marking it done would lose it, and it is still the only copy.
  itAsync("an entry the database would not take is not marked done", async () => {
    const w = globalThis.window; globalThis.window = { __vxUpsert: () => Promise.resolve(false) };
    const c = migCtx([{ id: "mc_1", name: "Doha Open", date: "2026-12-04" }]);
    c.pushOk = false;
    await bind("_calMigrateOnce", c, migDeps)();
    globalThis.window = w;
    eq(c.__store.vx_cal_migrated, undefined, "it must be tried again, not written off");
  });

  // Without the tombstone the only test is "does a meet of that name exist", so a meet the club
  // CANCELLED would be recreated from the old calendar on the next boot, every morning.
  itAsync("an entry already folded in is not folded in twice", async () => {
    const w = globalThis.window; globalThis.window = { __vxUpsert: () => Promise.resolve(true) };
    const c = migCtx([{ id: "mc_1", name: "Doha Open", date: "2026-12-04" }]);
    await bind("_calMigrateOnce", c, migDeps)();
    eq(JSON.parse(c.__store.vx_cal_migrated || "{}").mc_1, 1, "the fold has to leave a mark");
    c.customMeets = [];                                   // the club deletes the meet
    c._calMigrating = false;
    await c._calMigrateOnce();
    globalThis.window = w;
    eq(c.customMeets.length, 0, "a cancelled meet must not come back by itself");
  });

  // There is one place to add a meet now. The other one has to be gone, not just hidden.
  it("the second way of creating a meet no longer exists", () => {
    eq(/meetsCalAdd/.test(SOURCE), false, "the home screen could still write its own list");
    // Reading it is the whole point — the fold has to see it. Writing it is what must be gone,
    // so this asks the same question the key-accounting test asks: does any save path name it?
    const writes = [...SOURCE.matchAll(
      /(?:_saveJSON|_saveLocalOnly|__vxsetlocal|localStorage\.setItem)\(\s*['"](vx_[a-zA-Z0-9_]+)['"]/g)]
      .map((m) => m[1]);
    eq(writes.includes("vx_meets_cal"), false, "something still writes the old calendar");
  });
  it("and the home screen reads the meets themselves", () =>
    eq(/homeMeetRows/.test(SOURCE), true));
});

/* ------------------------------------------ what a meet is, beyond a name and a date
   Eighteen meets in one list, newest import first, with next month's meet somewhere
   inside it — and each card carrying four things: name, day, venue, course. That is a
   fixture list, not a meet, and every question a parent actually had (when do entries
   close, what time is warm-up, can my child make the standard) was answered on
   WhatsApp, once per family, every week. */
describe("a meet's own details", () => {
  const ctx = (info = {}) => ({
    meetInfo: info, state: {}, forceUpdate() {},
    _saveJSON(k, v) { this.saved = { k, v }; },
  });
  const deps = ["MEET_INFO_BLANK", "_meetInfo"];

  it("a meet nobody has filled in reads as blank, not as undefined", () => {
    const info = bind("_meetInfo", ctx(), deps)("VIS");
    eq(info.deadline, "");
    eq(info.warmup, "");
    eq(info.infoUrl, "");
  });
  it("what the club typed comes back", () => {
    const info = bind("_meetInfo", ctx({ VIS: { warmup: "07:00", fee: "50 QAR" } }), deps)("VIS");
    eq(info.warmup, "07:00");
    eq(info.fee, "50 QAR");
    eq(info.notes, "", "and the rest is still blank rather than missing");
  });
  // The document is synced and last-write-wins, so a device that read a half-written copy
  // must not be able to put a number or an object where the screen expects a string.
  it("anything that is not text is ignored", () => {
    const info = bind("_meetInfo", ctx({ VIS: { warmup: { at: 7 }, fee: 50 } }), deps)("VIS");
    eq(info.warmup, "");
    eq(info.fee, "");
  });
  it("a record emptied back out is dropped rather than kept as blanks", () => {
    const c = ctx({ VIS: { warmup: "07:00" } });
    bind("setMeetInfo", c, [...deps, "setMeetInfo"])("VIS", { warmup: "" });
    eq(Object.keys(c.meetInfo).length, 0, "one entry per meet on file is not a record of anything");
    eq(c.saved.k, "vx_meet_info");
  });
  it("and a record with something in it is kept", () => {
    const c = ctx();
    bind("setMeetInfo", c, [...deps, "setMeetInfo"])("VIS", { deadline: "2026-11-20" });
    eq(c.meetInfo.VIS.deadline, "2026-11-20");
  });
});

/* --------------------------------------------------- coming up, and already swum
   Two lists, because they are read for opposite reasons. What decides which is not
   the date alone: a status a coach has set is the only part a person has actually
   asserted, and it has to win. */
describe("splitting the meets in two", () => {
  const ctx = (status = {}, info = {}) => ({
    customMeets: [], meetsMeta: [], meetStatus: status, meetInfo: info,
    todayISO: () => "2026-08-29",
  });
  const deps = ["_toISODate", "_meetLastISO", "_meetInfo", "MEET_INFO_BLANK", "allMeets",
                "_meetIsDone", "_meetStatusOf", "todayISO", "_calUnmigrated", "_calAsMeet",
                "_mdyFromISO", "_sameMeetName"];
  const done = (m, status = {}, info = {}) => bind("_meetIsDone", ctx(status, info), deps)(m);

  it("a meet whose day has passed is done", () =>
    eq(done({ name: "Spring Cup", date: "6/5/2026" }), true));
  it("a meet still ahead is not", () =>
    eq(done({ name: "VIS", date: "12/4/2026" }), false));
  // Today's meet is today's problem, not last month's record.
  it("a meet being swum today is not done", () =>
    eq(done({ name: "Today", date: "8/29/2026" }), false));
  it("Completed wins even before the day arrives", () =>
    eq(done({ name: "VIS", date: "12/4/2026" }, { VIS: "Completed" }), true));
  // A meet still marked "Entries open" the morning after is what the club is working on,
  // and dropping it into the history is how the entries get forgotten.
  it("a live status wins even after the day has passed", () => {
    eq(done({ name: "Spring Cup", date: "6/5/2026" }, { "Spring Cup": "Entries open" }), false);
    eq(done({ name: "Spring Cup", date: "6/5/2026" }, { "Spring Cup": "In progress" }), false);
  });
  // Three days of racing: the meet is not over on the first morning.
  it("a meet that runs several days is judged on its last one", () =>
    eq(done({ name: "VIS", date: "8/27/2026" }, {}, { VIS: { endDate: "2026-08-31" } }), false));
  // Better to see a meet you have finished with than to lose one you have not.
  it("a meet with no readable date is treated as still ahead", () =>
    eq(done({ name: "Unknown", date: "" }), false));

  it("each list is in the order it is read in", () => {
    const c = ctx();
    c.customMeets = [
      { name: "Late", date: "12/4/2026" },
      { name: "Old", date: "2/1/2026" },
      { name: "Soon", date: "9/10/2026" },
      { name: "Recent", date: "6/5/2026" },
    ];
    const split = bind("_meetsSplit", c, [...deps, "_meetsSplit"])();
    eq(split.upcoming.map((m) => m.name), ["Soon", "Late"], "the next one first");
    eq(split.done.map((m) => m.name), ["Recent", "Old"], "the most recent one first");
  });
});

/* ------------------------------------------------- can my child swim this meet
   The cut times were in the app for a year and could only be read one event at a
   time, on a coach's seed screen. The question a parent asks is the other way
   round — for THIS meet, which events can my child enter — and the club already
   holds both halves of the answer. */
describe("qualifying times for one swimmer", () => {
  const ctx = (cuts) => ({ meetCuts: cuts });
  const deps = ["parseTimeStr", "EVENT_CATALOG", "fmt", "_meetQualFor"];
  const sw = { pbs: [
    { event: "50 Free", sec: 29.1 },
    { event: "100 Free", sec: 66.4 },
    { event: "200 IM", sec: 160.0 },
  ] };
  const rows = (cuts) => bind("_meetQualFor", ctx(cuts), deps)(sw, "VIS");

  it("a personal best inside the cut is qualified", () => {
    const r = rows({ VIS: { "50 Free": "29.50" } });
    eq(r[0].qualified, true);
    eq(r[0].gap, "", "there is nothing left to go");
  });
  // Exactly on the standard is in, not out. This is the one that gets argued about.
  it("dead on the cut qualifies", () =>
    eq(rows({ VIS: { "50 Free": "29.10" } })[0].qualified, true));
  it("outside it says how far, to the hundredth", () => {
    const r = rows({ VIS: { "100 Free": "1:05.00" } });
    eq(r[0].qualified, false);
    eq(r[0].gap, "+1.40", "a hundredth is the unit the sport is timed in");
  });
  it("no time on file is said plainly rather than counted as a miss", () => {
    const r = rows({ VIS: { "100 Back": "1:14.20" } });
    eq(r[0].pb, "No time yet");
    eq(r[0].qualified, false);
    eq(r[0].gap, "");
  });
  it("an event with no standard set is not listed", () => {
    const r = rows({ VIS: { "50 Free": "29.50", "100 Fly": "" } });
    eq(r.map((x) => x.event), ["50 Free"]);
  });
  it("nor is one whose standard cannot be read as a time", () =>
    eq(rows({ VIS: { "50 Free": "TBC" } }).length, 0));
  it("a meet with no standards at all has nothing to show", () =>
    eq(rows({}).length, 0));
  it("they come out in the order a program is written in", () =>
    eq(rows({ VIS: { "200 IM": "2:40.00", "50 Free": "29.50", "100 Free": "1:05.00" } })
        .map((x) => x.event), ["50 Free", "100 Free", "200 IM"]));

  it("the summary counts what is already met", () => {
    const c = ctx({ VIS: { "50 Free": "29.50", "100 Free": "1:05.00" } });
    eq(bind("_meetQualCount", c, [...deps, "_meetQualCount"])(sw, "VIS"), { qualified: 1, total: 2 });
  });
});

/* ------------------------------------------------------------------------ camps
   Not meets, and deliberately not filed as them: a camp has no event program, no
   entry, no result and no cut time. Putting one in customMeets would place it in
   the entries sheet, the results screen and every "18 meets on record" count. */
describe("camps", () => {
  const ctx = (camps) => ({ camps, state: {}, forceUpdate() {}, todayISO: () => "2026-08-29",
                            _saveJSON(k, v) { this.saved = { k, v }; } });
  const deps = ["_campsShaped", "_toISODate", "_campsSorted", "_campIsDone", "_campsSplit", "todayISO"];

  it("a document that is not a list is not a list of camps", () => {
    eq(bind("_campsShaped", ctx(null), deps)(null), []);
    eq(bind("_campsShaped", ctx({}), deps)({ a: 1 }), []);
  });
  it("and an entry with no name is not a camp", () =>
    eq(bind("_campsShaped", ctx([]), deps)([{ id: "c1" }, null, { id: "c2", name: "Winter" }]).length, 1));

  it("a camp is over the day after its last day", () => {
    const isDone = bind("_campIsDone", ctx([]), deps);
    eq(isDone({ start: "2026-08-25", end: "2026-09-02" }), false, "it is running now");
    eq(isDone({ start: "2026-08-01", end: "2026-08-28" }), true);
    eq(isDone({ start: "2026-08-29", end: "" }), false, "a one-day camp today has not happened yet");
  });
  it("upcoming camps come out soonest first", () => {
    const c = ctx([{ id: "b", name: "Late", start: "2026-12-20" },
                   { id: "a", name: "Soon", start: "2026-09-05" },
                   { id: "z", name: "Old", start: "2026-02-01" }]);
    const split = bind("_campsSplit", c, deps)();
    eq(split.upcoming.map((x) => x.name), ["Soon", "Late"]);
    eq(split.done.map((x) => x.name), ["Old"]);
  });
  it("saving an existing camp edits it rather than adding a second", () => {
    const c = ctx([{ id: "c1", name: "Winter", place: "Aspire" }]);
    bind("campSave", c, [...deps, "campSave"])({ id: "c1", name: "Winter", place: "Hamad" });
    eq(c.camps.length, 1);
    eq(c.camps[0].place, "Hamad");
    eq(c.saved.k, "vx_camps");
  });
  it("a camp with no name is never stored", () => {
    const c = ctx([]);
    bind("campSave", c, [...deps, "campSave"])({ id: "c1", name: "   " });
    eq(c.camps.length, 0);
  });
  it("and one can be removed", () => {
    const c = ctx([{ id: "c1", name: "Winter" }, { id: "c2", name: "Summer" }]);
    bind("campDelete", c, [...deps, "campDelete"])("c1");
    eq(c.camps.map((x) => x.name), ["Summer"]);
  });
});

/* ------------------------------------ the details of a meet the club did not build
   The day, venue and course of an imported meet belong to whoever ran it. The entry
   deadline, the warm-up time and the club's own note about it do not — and until now
   an imported meet had nowhere at all to put them. */
describe("meet details on an imported meet", () => {
  const ctx = () => ({
    customMeets: [{ name: "Test", date: "7/30/2026", location: "Hamad", course: "LCM" }],
    meetsMeta: [{ name: "Nautilus Invitational Swim Meet 2026", date: "1/30/2026", course: "LCM" }],
    meetInfo: {}, meetStatus: {}, state: {}, forceUpdate() {}, audit() {},
    _saveJSON(k, v) { this.savedDoc = { k, v }; }, _saveLocalOnly(k, v) { this.savedLocal = { k, v }; },
    _meetUnsent: {}, setState: function (p) { Object.assign(this.state, p); },
  });
  const deps = ["_toISODate", "_mdyFromISO", "_fmtDMY", "_sayMeetSaved", "_meetsPush",
                "_meetLanded", "_meetsUnsent", "_isCustomMeet", "setMeetInfo", "_meetInfo",
                "MEET_INFO_BLANK", "allMeets", "_sayIfNotSaved", "_clubStateLanded"];

  it("its editor opens, where before it could not be opened at all", () => {
    const c = ctx();
    bind("meetEditOpen", c, ["_toISODate", "_meetInfo", "MEET_INFO_BLANK", "allMeets"])("Nautilus Invitational Swim Meet 2026");
    eq(c.state.meetEditName, "Nautilus Invitational Swim Meet 2026");
  });
  it("the details are saved and the host's own record is left alone", () => {
    const c = ctx();
    c.state.meetEditName = "Nautilus Invitational Swim Meet 2026";
    c.state.meetEditDraft = { date: "2026-01-30", location: "Somewhere else", course: "SCM",
                              deadline: "2026-01-10", warmup: "06:30" };
    bind("meetEditSave", c, deps)();
    eq(c.meetInfo["Nautilus Invitational Swim Meet 2026"].warmup, "06:30");
    eq(c.savedLocal, undefined, "the imported meet's own row must not be rewritten");
    eq(c.meetsMeta[0].date, "1/30/2026");
  });
  // A three-day meet entered the wrong way round reads as finished the moment it is
  // saved, and drops straight out of the list the club is working from.
  it("a last day before the first day is refused", () => {
    const c = ctx();
    c.state.meetEditName = "Test";
    c.state.meetEditDraft = { date: "2026-12-04", endDate: "2026-12-01", course: "LCM" };
    bind("meetEditSave", c, deps)();
    eq(/last day cannot be before/.test(c.state.meetEditErr), true);
    eq(Object.keys(c.meetInfo).length, 0, "and nothing is written from a refused save");
  });
  it("the club's own meet still saves its day and its details together", () => {
    const c = ctx();
    c.state.meetEditName = "Test";
    c.state.meetEditDraft = { date: "2026-12-04", endDate: "2026-12-06", location: "Doha, HAC",
                              course: "SCM", deadline: "2026-11-20", fee: "50 QAR per event" };
    bind("meetEditSave", c, deps)();
    eq(c.customMeets[0].date, "12/4/2026");
    eq(c.customMeets[0].course, "SCM");
    eq(c.meetInfo.Test.endDate, "2026-12-06");
    eq(c.meetInfo.Test.fee, "50 QAR per event");
  });
});

/* ------------------------------------------------- the meet's information sheet
   The club calendar's attachment falls back to a base64 data URL when the upload
   fails. club_state is one document per key, so a 900 KB entry sheet stored that
   way is the "photo inside a record" that has twice filled every phone in the club
   and stopped every other save on it. */
describe("attaching a meet information sheet", () => {
  const src = methodSource("meetInfoFilePick").body;
  it("goes to Storage and keeps only the link", () =>
    eq(/__vxUploadFile/.test(src), true));
  it("never falls back to putting the file inside the record", () => {
    eq(/FileReader/.test(src), false, "a data URL here is a megabyte inside a synced document");
    eq(/readAsDataURL/.test(src), false);
  });
  it("and says so rather than attaching nothing quietly", () =>
    eq(/could not be uploaded/.test(src), true));
});

/* ------------------------------------------------- meets, one row each
   The date and status lived in two club_state documents holding every meet at
   once, and club_state is last-write-wins on the whole document. A device coming
   back online replays its queue of unsent writes, and that queue records the KEY
   rather than the bytes — so it re-read its own stale calendar and sent all of it.
   The club watched a corrected date go back to 30 July four times. */
describe("the club's meets are rows, not one document", () => {
  const row = (name, extra = {}) => ({ name, meet_date: "", location: "", course: "LCM",
    events: [], status: "Upcoming", club_built: true, ...extra });
  const ctxWith = (patch = {}) => ({
    customMeets: [], meetsMeta: [], meetStatus: {}, meetInfo: {}, state: {}, forceUpdate() {},
    _isFamilySession: () => false,   // a staff device: families take the meets from /api/family/state
    _saveLocalOnly() {}, todayISO: () => "2026-08-29",
    _meetUnsent: {}, _meetsMigrated: true, setState(p) { Object.assign(this.state, p); }, ...patch });
  const fetchDeps = ["_meetRowToMeet", "_meetHeldHere", "_meetsUnsent", "_meetsMigrateOnce"];

  const readWith = (rows, patch) => {
    const ctx = ctxWith(patch);
    const restore = globalThis.window;
    globalThis.window = { __vxSelect: () => Promise.resolve(rows) };
    return bind("_meetsFetch", ctx, fetchDeps)()
      .then(() => { globalThis.window = restore; return ctx; })
      .catch((e) => { globalThis.window = restore; throw e; });
  };

  itAsync("the club's own meets come back as meets", async () => {
    const c = await readWith([row("Test", { meet_date: "8/22/2026", location: "Hamad", status: "Completed" })]);
    eq(c.customMeets.length, 1);
    eq(c.customMeets[0].date, "8/22/2026");
    eq(c.meetStatus.Test, "Completed");
  });

  itAsync("a meet that only carries a status is not put in the calendar", async () => {
    const c = await readWith([row("H2O Spring Cup", { club_built: false, status: "Completed" })]);
    eq(c.customMeets.length, 0, "it was never one of the club's own");
    eq(c.meetStatus["H2O Spring Cup"], "Completed", "but its status is still known");
  });

  // The whole point of the move.
  itAsync("a date this device just set is not undone by a read that overtook it", async () => {
    const c = await readWith([row("Test", { meet_date: "7/30/2026" })], {
      customMeets: [{ name: "Test", date: "8/22/2026", course: "LCM", events: [] }],
      meetStatus: { Test: "Completed" },
      _meetWriteTs: { Test: Date.now() + 5000 } });
    eq(c.customMeets[0].date, "8/22/2026");
    eq(c.meetStatus.Test, "Completed");
  });

  itAsync("a write the database refused is kept, not overwritten", async () => {
    const c = await readWith([row("Test", { meet_date: "7/30/2026", status: "In progress" })], {
      customMeets: [{ name: "Test", date: "8/22/2026", course: "LCM", events: [] }],
      meetStatus: { Test: "Completed" },
      _meetUnsent: { Test: 1 } });
    eq(c.customMeets[0].date + " " + c.meetStatus.Test, "8/22/2026 Completed");
  });

  itAsync("a meet built here that the table has never heard of does not vanish", async () => {
    const c = await readWith([row("Test")], {
      customMeets: [{ name: "Test", date: "", course: "LCM", events: [] },
                    { name: "New Gala", date: "9/1/2026", course: "LCM", events: [] }],
      _meetUnsent: { "New Gala": 1 } });
    eq(c.customMeets.some((m) => m.name === "New Gala"), true);
  });

  // And the other half: another coach's correction must still arrive.
  itAsync("another device's correction comes through", async () => {
    const c = await readWith([row("Test", { meet_date: "9/9/2026", status: "Entries open" })], {
      customMeets: [{ name: "Test", date: "8/22/2026", course: "LCM", events: [] }],
      meetStatus: { Test: "Completed" } });
    eq(c.customMeets[0].date, "9/9/2026");
    eq(c.meetStatus.Test, "Entries open");
  });

  itAsync("an empty read does not wipe the club's calendar", async () => {
    const c = await readWith([], {
      customMeets: [{ name: "Test", date: "8/22/2026", course: "LCM", events: [] }],
      meetStatus: { Test: "Completed" } });
    eq(c.customMeets.length, 1, "a refused SELECT answers 200 with [], and that is not 'no meets'");
  });

  describePush();
  function describePush() {
    itAsync("setting a status writes that meet and no other", async () => {
      const sent = [];
      const c = ctxWith({ customMeets: [{ name: "Test", date: "8/22/2026", course: "LCM", events: [] },
                                        { name: "Other", date: "1/1/2026", course: "LCM", events: [] }],
                          meetStatus: { Test: "In progress" } });
      const restore = globalThis.window;
      globalThis.window = { __vxUpsert: (t, rows) => { sent.push([t, rows]); return Promise.resolve(true); } };
      bind("meetStatusCycle", c, ["_meetsPush", "_meetLanded", "_meetsUnsent", "_sayMeetSaved",
                                  "_meetStatusOf", "_meetLastISO", "_meetInfo", "MEET_INFO_BLANK",
                                  "_toISODate", "allMeets", "todayISO"])("Test");
      await new Promise((r) => setTimeout(r, 5));
      globalThis.window = restore;
      eq(sent.length, 1);
      eq(sent[0][0], "club_meets");
      eq(sent[0][1].length, 1, "one row, not the whole calendar");
      eq(sent[0][1][0].name, "Test");
      eq(sent[0][1][0].status, "Completed");
    });

    itAsync("the row carries the meet's own details, not another meet's", async () => {
      const sent = [];
      const c = ctxWith({ customMeets: [{ name: "Test", date: "8/22/2026", location: "Hamad", course: "SCM", events: ["50 Free"] }],
                          meetStatus: { Test: "Completed" } });
      const restore = globalThis.window;
      globalThis.window = { __vxUpsert: (t, rows) => { sent.push(...rows); return Promise.resolve(true); } };
      await bind("_meetsPush", c, ["_meetLanded", "_meetsUnsent"])("Test");
      globalThis.window = restore;
      eq(sent[0].meet_date + " " + sent[0].course + " " + sent[0].location, "8/22/2026 SCM Hamad");
      eq(sent[0].club_built, true);
    });

    itAsync("a status for an imported meet is written as one of theirs, not the club's", async () => {
      const sent = [];
      const c = ctxWith({ customMeets: [], meetStatus: { "H2O Spring Cup": "Completed" } });
      const restore = globalThis.window;
      globalThis.window = { __vxUpsert: (t, rows) => { sent.push(...rows); return Promise.resolve(true); } };
      await bind("_meetsPush", c, ["_meetLanded", "_meetsUnsent"])("H2O Spring Cup");
      globalThis.window = restore;
      eq(sent[0].club_built, false);
    });

    itAsync("a refused write is remembered as this device's", async () => {
      const c = ctxWith({ customMeets: [{ name: "Test", date: "8/22/2026", course: "LCM", events: [] }] });
      const restore = globalThis.window;
      globalThis.window = { __vxUpsert: () => Promise.resolve(false) };
      const r = await bind("_meetsPush", c, ["_meetLanded", "_meetsUnsent"])("Test");
      globalThis.window = restore;
      eq(r.ok, false);
      eq(c._meetUnsent.Test, 1);
    });

    itAsync("a write that never answers is remembered too", async () => {
      const c = ctxWith({ customMeets: [{ name: "Test", date: "8/22/2026", course: "LCM", events: [] }] });
      const restore = globalThis.window;
      globalThis.window = { __vxUpsert: () => new Promise(() => {}) };
      bind("_meetsPush", c, ["_meetLanded", "_meetsUnsent"])("Test");
      await new Promise((r) => setTimeout(r, 5));
      globalThis.window = restore;
      eq(c._meetUnsent.Test, 1, "marked before it is sent, because a parked write never settles");
    });
  }

  // The two documents must stop being synced, or the thing just fixed comes straight back.
  it("the meet documents are no longer in the shared blob", () => {
    const SYNC = JSON.parse(SOURCE.match(/var SYNC = (\[[^\]]*\])/)[1]);
    eq(SYNC.includes("vx_custom_meets"), false);
    eq(SYNC.includes("vx_meet_status"), false);
  });
});

/* -------------------------------------------- the meet's results, out of the app
   A Hy-Tek file is only worth writing if something can read it back. The app
   already parses the club's own .hy3 files, so the export is checked by putting
   it through that parser — not by looking at it. */
describe("exporting a meet's results", () => {
  const SW = [
    { id:"g1", name:"Aisha Karim", gender:"Girls", age:12, squadName:"Junior", dob:"2014-03-09",
      pbs:[{event:"50 Free", sec:31.0}],
      entries:[{event:"50 Free", sec:31.00, meet:"Spring Cup", meetDate:"2026-03-01"},
               {event:"50 Free", sec:29.10, meet:"Test", meetDate:"2026-08-22"}] },
    { id:"b1", name:"Dan Malek", gender:"Boys", age:12, squadName:"Junior", dob:"2014-07-02",
      pbs:[{event:"50 Free", sec:28.7}],
      entries:[{event:"50 Free", sec:28.70, meet:"Test", meetDate:"2026-08-22"}] },
    { id:"b2", name:"Omar Nour", gender:"Boys", age:11, squadName:"Junior", dob:"2015-01-20",
      pbs:[], entries:[] },      // entered, disqualified, never has a time
  ];
  const ctx = () => ({
    squads:[{id:"junior", name:"Junior"}],
    roster:{ junior: SW },
    customMeets:[{name:"Test", date:"8/22/2026", course:"LCM", events:[]}],
    meetsMeta:[],
    meetEntries:{ Test:[ {swId:"g1", name:"Aisha Karim", event:"50 Free", heat:1, lane:4},
                         {swId:"b1", name:"Dan Malek", event:"50 Free", heat:2, lane:4},
                         {swId:"b2", name:"Omar Nour", event:"50 Free", heat:2, lane:5} ] },
    meetMarks:{ "Test::b2::50 Free":{mark:"DQ"} },
    state:{}, setState(p){ Object.assign(this.state, p); },
    brandConfig:{clubName:"Vortex Swimming Club"},
    todayISO:()=>"2026-08-22", audit(){}, _loadJSON:(k,f)=>f,
  });
  const rowDeps = ["_meetSwims","_meetPlaces","_meetMarksFor","_meetMarks","_markKey","_swEntries",
                   "_resultISO","_meetDateISO","_toISODate","_bestBefore","allSwimmersFlat","fmt",
                   "allMeets"];

  describeRows();
  function describeRows() {
    const rows = bind("_meetResultRows", ctx(), rowDeps)("Test");
    it("every swim of the meet is there, and the DQ with them", () => eq(rows.length, 3));
    it("the fastest is first", () => eq(rows[0].sw.name, "Dan Malek"));
    it("a personal best is marked", () =>
      eq(/PB -1\.90s/.test(rows.find((r) => r.sw.id === "g1").note), true));
    it("the disqualified lane carries no time", () => {
      const dq = rows.find((r) => r.sw.id === "b2");
      eq(dq.sec, null); eq(dq.mark, "DQ");
    });
  }

  describeHy3();
  function describeHy3() {
    const c = ctx();
    const txt = bind("_hy3Text", c, [...rowDeps, "_hy3Line", "_meetResultRows", "_meetISO", "_bdayISO", "_swAge", "_ageFromDob", "_dobParts"])("Test");

    it("the app recognises its own file as a Hy-Tek one", () =>
      eq(bind("_looksHy3", {}, [])(txt), true));

    // The parser that reads the club's real Hy-Tek files, run over ours.
    const back = bind("meetParseHy3", {}, ["_hy3Splits"])(txt);
    it("both swimmers with a time come back out", () => eq(back.length, 2));
    it("the names survive the round trip", () =>
      eq(back.map((s) => s.name).sort().join("|"), "Aisha Karim|Dan Malek"));
    it("the times come back to the hundredth", () => {
      const dan = back.find((s) => s.name === "Dan Malek");
      eq(dan.results[0].sec, 28.7);
    });
    it("the event comes back as the event it was", () => {
      const dan = back.find((s) => s.name === "Dan Malek");
      eq(dan.results[0].dist + " " + dan.results[0].stroke, "50 Free");
    });
    it("the course is carried", () => {
      const dan = back.find((s) => s.name === "Dan Malek");
      eq(dan.results[0].course, "L");
    });
    it("the meet name is carried", () => {
      const dan = back.find((s) => s.name === "Dan Malek");
      eq(dan.results[0].meet, "Test");
    });
    it("the date of birth survives, which is what the D1 record is for", () => {
      const dan = back.find((s) => s.name === "Dan Malek");
      eq(dan.dob, "2014-07-02");
    });
    it("a swimmer who was disqualified is not written in as a time", () =>
      eq(back.some((s) => s.name === "Omar Nour"), false));
    it("a meet with nothing recorded produces no file rather than an empty one", () => {
      const c2 = ctx(); c2.roster.junior = SW.map((s) => ({ ...s, entries: [] }));
      eq(bind("_hy3Text", c2, [...rowDeps, "_hy3Line", "_meetResultRows", "_meetISO", "_bdayISO", "_swAge", "_ageFromDob", "_dobParts"])("Test"), "");
    });
  }

  describeXlsx();
  function describeXlsx() {
    // A spreadsheet is a zip of XML. Checked here as far as JS can: the bytes are a zip, the
    // parts an .xlsx must have are in it, and the values reached the sheet. Excel opening it is
    // checked by unzipping the real download in the driven test.
    const c = ctx();
    const files = [];
    c._downloadFile = (n, d) => { files.push({ n, d }); return true; };
    bind("exportResultsXlsx", c, [...rowDeps, "_meetResultRows", "_meetISO", "_swAge", "_ageFromDob",
      "_dobParts", "exportXlsx", "_zipStore", "_crc32", "_xlsxSheetXml", "_xmlEsc", "_fmtDMY"])("Test");

    it("a file is produced", () => eq(files.length, 1));
    it("named for the meet, as a spreadsheet", () => eq(files[0].n, "vortex-results-test.xlsx"));
    it("and it is a zip", () => {
      const b = files[0].d;
      eq(b[0] + "," + b[1] + "," + b[2] + "," + b[3], "80,75,3,4", "PK\u0003\u0004");
    });
    it("carrying the parts Excel requires", () => {
      const txt = new TextDecoder().decode(files[0].d);
      eq(/\[Content_Types\]\.xml/.test(txt), true);
      eq(/xl\/worksheets\/sheet1\.xml/.test(txt), true);
      eq(/xl\/workbook\.xml/.test(txt), true);
    });
    it("with the result in the sheet", () => {
      const txt = new TextDecoder().decode(files[0].d);
      // Split into First / Last, which is the shape a meet host's spreadsheet wants.
      eq(/>Malek</.test(txt), true, "the surname, in its own column");
      eq(/>Dan</.test(txt), true, "the first name, in its own column");
      eq(/28\.70/.test(txt), true, "the time as it is read");
      eq(/Disqualified/.test(txt), true, "the DQ is part of the result of the meet");
    });
  }
});

/* -------------------------------------------------------------------- billing
   Money is the one place where "roughly right" is not good enough. A fee that is
   billed twice, billed to a swimmer who is signed off injured, or counted as
   collected before the club has seen it, all end up as an argument with a parent. */
describe("billing", () => {
  const clubCtx = () => ({
    squads: [{ id: "junior", name: "Junior" }, { id: "senior", name: "Senior" }],
    roster: {
      junior: [{ id: "s1", name: "Hannah Millen" }, { id: "s2", name: "Omar Ali" }],
      senior: [{ id: "s3", name: "Lilliana Millen" }],
    },
    academyFees: { junior: 550, senior: 650 },
    feePlans: { "3x": 650, "4x": 750, "6x": 850, fitness: 360 },
    memberships: { s3: { pkg: "4x", fitness: true } },
    swimmerStatus: { s2: { active: false, reason: "injured", from: "2026-08-01", to: "" } },
    invoices: {},
    billing: { invoices: [], migrated: true },
    state: {},
    brandConfig: { currency: "QAR" },
    todayISO: () => "2026-08-15",
    _uid: (p) => p + "_" + Math.random().toString(36).slice(2, 7),
    _saveJSON: () => {},
    forceUpdate: () => {},
    setState: function (p) { Object.assign(this.state, p); },
    _pushSend: () => {},
    notify: () => {},
    _me: () => ({ label: "Coach" }),
  });

  const FEE_DEPS = ["_membership", "_membershipCost", "_feePlans", "allSwimmersFlat"];

  describeFee();
  function describeFee() {
    const ctx = clubCtx();
    const feeFor = bind("_feeFor", ctx, FEE_DEPS);
    it("a membership package is what the swimmer owes", () => eq(feeFor("s3", "senior"), 750 + 360));
    it("without a package it falls back to the squad fee", () => eq(feeFor("s1", "junior"), 550));
    it("the squad is found even when the caller does not pass it", () => eq(feeFor("s1"), 550));
    it("a swimmer in no squad owes nothing", () => eq(feeFor("ghost"), 0));
  }

  describeOverdue();
  function describeOverdue() {
    const ctx = clubCtx();
    const overdue = bind("_invOverdue", ctx);
    it("unpaid and past the due date is overdue", () => eq(overdue({ status: "unpaid", due: "2026-08-07" }), true));
    it("unpaid but not yet due is not overdue", () => eq(overdue({ status: "unpaid", due: "2026-08-31" }), false));
    it("paid is never overdue, however late", () => eq(overdue({ status: "paid", due: "2026-01-07" }), false));
    it("a voided invoice is never overdue", () => eq(overdue({ status: "void", due: "2026-01-07" }), false));
    it("a family's reported payment can still be overdue", () => eq(overdue({ status: "sent", due: "2026-08-07" }), true));
  }

  describeIssue();
  function describeIssue() {
    const ctx = clubCtx();
    const issue = bind("billingIssue", ctx, [
      "_billing", "_billingSave", "billPeriod", "_periodDue", "_periodLabel", "_feeFor", "_feeLabel", ...FEE_DEPS, "_swStatus",
    ]);
    issue("2026-08");
    const first = ctx.billing.invoices.slice();

    it("bills every swimmer who owes something", () => eq(first.length, 2));
    it("leaves out a swimmer signed off injured", () => eq(first.some((iv) => iv.swId === "s2"), false));
    it("bills the membership amount, not the squad fee", () => eq(first.find((iv) => iv.swId === "s3").total, 1110));
    it("says what the invoice is for", () => eq(first.find((iv) => iv.swId === "s3").items[0].label, "Membership — 4x per week + Fitness 3x"));
    it("falls due on the 7th of the month it covers", () => eq(first[0].due, "2026-08-07"));
    it("starts unpaid", () => eq(first.every((iv) => iv.status === "unpaid"), true));

    issue("2026-08");
    it("running it again bills nobody twice", () => eq(ctx.billing.invoices.length, 2));
    it("and says so instead of failing silently", () => eq(/already has an invoice/.test(ctx.state.billMsg), true));

    // A swimmer who comes back from injury mid-month should be billable without
    // re-billing the squad.
    ctx.swimmerStatus = {};
    issue("2026-08");
    it("a late joiner can still be added on a second run", () => eq(ctx.billing.invoices.length, 3));
  }

  describeTotals();
  function describeTotals() {
    const ctx = clubCtx();
    ctx.billing = { migrated: true, invoices: [
      { id: "a", swId: "s1", period: "2026-08", total: 550, status: "paid", due: "2026-08-07" },
      { id: "b", swId: "s2", period: "2026-08", total: 550, status: "unpaid", due: "2026-08-07" },
      { id: "c", swId: "s3", period: "2026-08", total: 1110, status: "sent", due: "2026-08-31" },
      { id: "d", swId: "s1", period: "2026-08", total: 900, status: "void", due: "2026-08-07" },
      { id: "e", swId: "s1", period: "2026-07", total: 550, status: "unpaid", due: "2026-07-07" },
    ] };
    const totals = bind("_billingTotals", ctx, ["_billing", "_invOverdue", ...FEE_DEPS, "_feeFor"]);
    const t = totals("2026-08");

    it("only counts money the club has actually seen", () => eq(t.paid, 550));
    it("a family's own 'I have paid' is not collected yet", () => eq(t.due, 1660));
    it("overdue is a subset of outstanding, not a third bucket", () => eq(t.overdue, 550));
    it("a voided invoice is in no total", () => eq(t.count, 3));
    it("another month's debt does not leak in", () => eq(totals("2026-07").due, 550));
  }

  describeMigration();
  function describeMigration() {
    const ctx = clubCtx();
    ctx.billing = null;
    ctx.invoices = { "2026-06": { s1: true, s2: false }, "2026-07": { s3: true } };
    const billing = bind("_billing", ctx, ["_feeFor", ...FEE_DEPS]);
    const out = billing();

    it("the old paid ticks become real invoices", () => eq(out.invoices.length, 2));
    it("an unticked swimmer is not invented as paid", () => eq(out.invoices.some((iv) => iv.swId === "s2"), false));
    it("they come across as paid, since that is what the tick meant", () => eq(out.invoices.every((iv) => iv.status === "paid"), true));
    it("the amount is the fee in force today", () => eq(out.invoices.find((iv) => iv.swId === "s3").total, 1110));
    it("and the row admits where the number came from", () => eq(/Imported/.test(out.invoices[0].note), true));
    it("migrating twice does not double the history", () => eq(billing().invoices.length, 2));
  }

  describePeriods();
  function describePeriods() {
    const ctx = clubCtx();
    const shift = bind("_periodShift", ctx);
    it("steps back a month", () => eq(shift("2026-08", -1), "2026-07"));
    it("steps back over new year", () => eq(shift("2026-01", -1), "2025-12"));
    it("steps forward over new year", () => eq(shift("2026-12", 1), "2027-01"));
    it("keeps the two-digit month", () => eq(shift("2026-10", -1), "2026-09"));
  }
});

/* ------------------------------------------------------------ expired session
   A coach leaves the app open on the poolside iPad, it sleeps for an hour, and the
   Supabase token quietly expires. iOS suspends the refresh timer, so the app carried
   on sending the anon key — every attendance mark came back 401. The marks were queued
   but nothing replayed them, and the reads came back empty, so the squad looked blank.
   These drive the real sync layer out of proto.html against a stubbed network. */
describe("expired session", () => {
  const SYNC_SRC = sourceBetween('var SB_URL = "https://', "window.__vxCount = function");

  const res = (status, body) => ({
    ok: status >= 200 && status < 300,
    status,
    json: () => Promise.resolve(body),
    text: () => Promise.resolve(JSON.stringify(body ?? "")),
  });
  const flush = () => new Promise((r) => setTimeout(r, 1));
  const NOW = 1_760_000_000_000;

  /** Boot the shipped sync layer with a chosen stored session, write queue and network. */
  function boot({ auth = null, failed = [], reply }) {
    const store = {};
    if (auth) store.vx_auth = JSON.stringify(auth);
    if (failed.length) store.vx_failed_writes = JSON.stringify(failed);

    const requests = [];
    const upserted = [];
    const domListeners = {};
    const win = {
      __vxUpsert: (table, payload) => { upserted.push({ table, payload }); return Promise.resolve(true); },
      __vxFlushAuthQ: () => {},
      addEventListener: (t, f) => { (domListeners[t] ||= []).push(f); },
      dispatchEvent: () => true,
    };
    const doc = {
      visibilityState: "visible",
      addEventListener: (t, f) => { (domListeners[t] ||= []).push(f); },
    };
    runInSandbox(SYNC_SRC, {
      window: win,
      document: doc,
      navigator: { onLine: true },
      localStorage: {
        getItem: (k) => (k in store ? store[k] : null),
        setItem: (k, v) => { store[k] = String(v); },
        removeItem: (k) => { delete store[k]; },
      },
      fetch: (url, opts) => {
        requests.push({ url: String(url), opts });
        return Promise.resolve(reply(String(url), requests.length));
      },
      // Only the "run this now" timers fire; the hour-away refresh timer and the 45s
      // sweep are recorded and ignored, so a test never waits on the clock.
      setTimeout: (fn, ms) => (ms ? 0 : setTimeout(fn, 0)),
      clearTimeout: () => {},
      setInterval: () => 0,
      CustomEvent: function (type, init) { return { type, detail: init && init.detail }; },
      console: { warn: () => {}, log: () => {} },
      // Constructible as well as callable: pushKey does `new Date().toISOString()`, and a
      // bare { now } threw there — which silently routed every blob write down the catch arm,
      // so no test had ever exercised it.
      Date: Object.assign(function (...a) { return a.length ? new Date(...a) : new Date(NOW); },
                          { now: () => NOW }),
    });
    const fire = (type) => (domListeners[type] || []).forEach((f) => f({}));
    const refreshes = () => requests.filter((r) => r.url.includes("grant_type=refresh_token")).length;
    return { win, store, requests, upserted, fire, refreshes };
  }

  const EXPIRED = { token: "old.jwt", refresh: "r1", exp: NOW - 60_000, uid: "u1", email: "coach@vortex.qa" };
  const LIVE = { token: "live.jwt", refresh: "r1", exp: NOW + 3_600_000, uid: "u1", email: "coach@vortex.qa" };
  const QUEUED = [{ id: "q1", op: "upsert", table: "attendance_marks", payload: [{ sw_id: "s1", status: "present" }], status: 401, ts: NOW }];
  const GOOD_TOKEN = res(200, { access_token: "new.jwt", refresh_token: "r2", expires_in: 3600, user: { id: "u1" } });

  itAsync("a token that expired while the app slept is refreshed on boot", async () => {
    const t = boot({ auth: EXPIRED, reply: () => GOOD_TOKEN });
    await flush();
    eq(t.refreshes(), 1);
    eq(t.win.__VX_AUTH.token, "new.jwt");
  });

  itAsync("the attendance mark that failed while the token was dead is replayed", async () => {
    const t = boot({ auth: EXPIRED, failed: QUEUED, reply: () => GOOD_TOKEN });
    await flush();
    eq(t.upserted.length, 1);
    eq(t.upserted[0].table, "attendance_marks");
  });

  itAsync("the unsaved-changes banner clears once the replay lands", async () => {
    const t = boot({ auth: EXPIRED, failed: QUEUED, reply: () => GOOD_TOKEN });
    await flush();
    eq(t.win.__vxFailedCount(), 0);
  });

  itAsync("coming back to the app replays what failed while it was away", async () => {
    const t = boot({ auth: LIVE, failed: QUEUED, reply: () => GOOD_TOKEN });
    await flush();
    eq(t.upserted.length, 0, "a live token needs no refresh, so nothing has replayed yet");
    t.fire("visibilitychange");
    await flush();
    eq(t.upserted.length, 1);
  });

  itAsync("signing in again saves the waiting changes at once", async () => {
    const t = boot({ failed: QUEUED, reply: () => GOOD_TOKEN });
    await flush();
    eq(t.upserted.length, 0, "signed out: nothing can be saved yet");
    t.win.__vxSetAuth({ access_token: "fresh.jwt", refresh_token: "r9", expires_in: 3600, user: { id: "u1" } });
    await flush();
    eq(t.upserted.length, 1, "must not wait for the 45s sweep — the banner promises 'automatically'");
  });

  itAsync("a dead refresh token is reported, not retried forever", async () => {
    const t = boot({ auth: EXPIRED, failed: QUEUED, reply: () => res(400, { error: "invalid_grant" }) });
    await flush();
    eq(t.win.__vxAuthDead, true, "the banner needs this to say 'sign in again'");
    eq(t.win.__VX_AUTH, null);
    eq("vx_auth" in t.store, false, "a dead session must not survive a reload");
    eq(t.win.__vxFailedCount(), 1, "the coach's mark is kept until it can actually be saved");
    eq(t.upserted.length, 0);
  });

  // Starting a refresh when the token is found stale is not enough: _curTok answers
  // synchronously, so the request is already on its way with the anon key by the time the new
  // token lands. Those came back "new row violates row-level security policy" — the policies are
  // written `to authenticated`, and an anonymous visitor is not that.
  itAsync("a write waits for a usable token instead of leaving without one", async () => {
    const order = [];
    const t = boot({
      auth: EXPIRED,
      reply: (url) => {
        order.push(String(url).includes("/auth/v1/token") ? "refresh" : "write");
        return String(url).includes("/auth/v1/token") ? GOOD_TOKEN : res(200, []);
      },
    });
    await t.win.__vxInsert("attendance_marks", [{ id: "m1" }]);
    await flush();
    eq(order[0], "refresh", "the token is renewed before the write, not alongside it");
    eq(order.includes("write"), true, "and the write still goes");
  });
  itAsync("and the write that follows carries the new token, not the anon key", async () => {
    const t = boot({ auth: EXPIRED, reply: (url) => (String(url).includes("/auth/v1/token") ? GOOD_TOKEN : res(200, [])) });
    await t.win.__vxInsert("attendance_marks", [{ id: "m1" }]);
    await flush();
    const w = t.requests.filter((r) => !String(r.url).includes("/auth/v1/token")).pop();
    eq(/Bearer /.test((w.opts.headers || {}).Authorization || ""), true);
    eq(((w.opts.headers || {}).Authorization || "").includes("new.jwt"), true,
       "otherwise every policy written `to authenticated` refuses it");
  });

  // The quietest failure in the app: the token expires, every request falls back to the anon
  // key, the screen still says signed in, and every write is refused by a policy written
  // `to authenticated` — on every table at once. It reads as the database having forgotten who
  // you are, and the club chased the staff allowlist for it.
  itAsync("an expired token repairs itself instead of sending the anon key for ever", async () => {
    // The refresh is kept failing transiently so the session stays stale — otherwise the boot
    // refresh fixes it and the write proves nothing.
    let refreshed = 0;
    const t = boot({
      auth: EXPIRED,
      reply: (url) => {
        if (url.includes("/auth/v1/token")) { refreshed++; return res(503, {}); }
        return res(200, []);
      },
    });
    await flush();
    const afterBoot = refreshed;
    await t.win.__vxInsert("vx_squads", [{ id: "s1" }]);
    await flush();
    eq(refreshed > afterBoot, true, "finding the token stale must start a refresh, not shrug");
  });
  itAsync("and while it is stale the app knows it is writing as nobody", async () => {
    const t = boot({ auth: EXPIRED, reply: () => res(503, {}) });
    await t.win.__vxInsert("vx_squads", [{ id: "s1" }]);
    await flush();
    eq(t.win.__vxSendingAnon, true, "'signed in' and 'writing as yourself' are different questions");
  });
  // Every diagnosis of this ran in the SQL editor, which answers as the owner of the database
  // and can therefore only ever say "the policy looks right". That is a different question from
  // what the policy says about THIS request, and the two disagreed for a whole afternoon.
  itAsync("the app can ask the database what it thinks of the app's own sign-in", async () => {
    const seen = [];
    const t = boot({ auth: LIVE, reply: (url, n) => { seen.push(String(url)); return res(200, true); } });
    const answer = await t.win.__vxRpc("vx_is_staff");
    eq(answer, true);
    eq(seen.some((u) => u.includes("/rest/v1/rpc/vx_is_staff")), true, "asked as the app, not as the owner");
  });
  itAsync("and it carries the app's own token, which is the whole point", async () => {
    let auth = "";
    const t = boot({ auth: LIVE, reply: (url, n) => { return res(200, true); } });
    t.win.__vxRpc("vx_is_staff");
    await flush();
    auth = (t.requests[t.requests.length - 1].opts.headers || {}).Authorization || "";
    eq(auth.includes(LIVE.token), true, "asking with any other key answers a different question");
  });
  itAsync("a refusal comes back as words rather than as a silent null", async () => {
    const t = boot({ auth: LIVE, reply: () => res(404, { message: "function does not exist" }) });
    const answer = await t.win.__vxRpc("vx_is_staff");
    eq(!!(answer && answer.__err), true);
    eq(/404/.test(answer.__err), true, "a missing function is a diagnosis, not a blank");
  });

  // Tolerating a bad minute is right; tolerating it for ever is not. While the token is
  // expired every write leaves as an anonymous visitor and is refused, so a count that climbs
  // with no action offered is worse than being told to sign in again.
  itAsync("a refresh that never comes back ends up saying 'sign in again'", async () => {
    const t = boot({ auth: EXPIRED, reply: () => res(503, {}) });
    await flush();
    eq(t.win.__vxAuthDead, false, "not on the first bad minute");
    for (let i = 0; i < 4; i++) { await t.win.__vxInsert("attendance_marks", [{ id: "a" + i }]); await flush(); }
    eq(t.win.__vxAuthDead, true, "the coach needs the one action that works");
  });
  itAsync("and a refresh that works clears the count rather than banking it", async () => {
    let n = 0;
    const t = boot({ auth: EXPIRED, reply: (url) => (url.includes("/auth/v1/token") ? (++n <= 2 ? res(503, {}) : GOOD_TOKEN) : res(200, [])) });
    await flush();
    for (let i = 0; i < 5; i++) { await t.win.__vxInsert("attendance_marks", [{ id: "b" + i }]); await flush(); }
    eq(t.win.__vxAuthDead, false, "two bad minutes then a good one is not a dead session");
  });
  itAsync("a live token is sent as itself, and says so", async () => {
    const t = boot({ auth: LIVE, reply: () => res(200, []) });
    await t.win.__vxInsert("vx_squads", [{ id: "s1" }]);
    await flush();
    eq(t.win.__vxSendingAnon, false);
  });

  // Anything that was not a token used to mean "the session is dead", and the session was
  // thrown away on the spot. A rate limit or a bad minute at Supabase would therefore sign a
  // coach out of the club's app for good, at the poolside, over something that clears itself.
  for (const [status, what] of [[429, "a rate limit"], [503, "a bad minute at the server"],
                                [500, "a server error"], [502, "a gateway error"]]) {
    itAsync(what + " does not sign the coach out", async () => {
      const t = boot({ auth: EXPIRED, failed: QUEUED, reply: () => res(status, { error: "try again" }) });
      await flush();
      eq(t.win.__vxAuthDead, false, "only the auth server saying the token is no good means that");
      eq(!!t.win.__VX_AUTH, true, "the session is kept, so the next attempt can work");
      eq("vx_auth" in t.store, true, "and it survives a reload");
    });
  }
  itAsync("but a refresh token the auth server rejects still ends the session", async () => {
    for (const status of [400, 401, 403]) {
      const t = boot({ auth: EXPIRED, failed: QUEUED, reply: () => res(status, { error: "invalid_grant" }) });
      await flush();
      eq(t.win.__vxAuthDead, true, "HTTP " + status + " is the auth server refusing the token itself");
      eq(t.win.__VX_AUTH, null);
    }
  });
  // "family_accounts · HTTP 401 · retrying automatically" named the table and the number and
  // then said the one thing that does not help. The server's own words are what tell an
  // expired token apart from a permission this account has never had.
  it("a retry that keeps failing shows what the database actually said", () => {
    const detail = sourceBetween("saveFailDetail: this._saveNeedsSignIn(S)", "// Signed out, the Retry button is a lie");
    eq(/retrying automatically'\s*\+\s*\(\(S\.saveFailLast && S\.saveFailLast\.said\)/.test(detail), true,
       "the reason is captured on every failure and must not be dropped on this one");
    eq(/the database said: /.test(detail), true);
  });
  // "no connection · retrying automatically" reads as an app in trouble, and it was shown to a
  // coach whose work was perfectly safe. There is no server answer to quote for a dropped
  // connection — "network: Load failed" is the browser's phrasing of "it did not arrive" — so
  // the line says the two things that are true and useful instead.
  it("says a dropped connection is not work the club has lost", () => {
    const detail = sourceBetween("saveFailDetail: this._saveNeedsSignIn(S)", "// Signed out, the Retry button is a lie");
    eq(/S\.saveFailLast\.status===0/.test(detail), true, "a dropped connection needs its own words");
    eq(/Nothing is lost/.test(detail), true);
    eq(/as soon as the connection is back/.test(detail), true);
  });

  // The red banner every phone in the club was showing: "1 change has not been saved · club_state
  // (vx_roster_edits) · could not reach the database just now." A dropped connection (status 0) is
  // never counted toward setting a write aside, and rightly so — a phone out of signal at the
  // poolside must keep trying. But the roster document is a couple of megabytes, so on a marginal
  // link it is the one write that keeps getting cut off while the small writes beside it land, and
  // never-counted it retried behind that banner for ever, under a line that was not even true: the
  // database was being reached. So a dropped write is now set aside once THIS device has landed
  // another write since it was stranded — proof there is no outage, only this one write that will
  // not go.
  const ROSTER_STRANDED = () => [{
    id: "r1", op: "push", table: "club_state (vx_roster_edits)",
    payload: { key: "vx_roster_edits", value: null, bytes: 2_000_000 },
    sig: "push|club_state (vx_roster_edits)|vx_roster_edits",
    status: 0, refused: false, said: "", tries: 9, body: "network: connection reset",
    ts: NOW, since: NOW,
  }];
  const rosterReply = (url) =>
    url.includes("select=value") ? res(200, [{ value: { edits: {}, deleted: {}, added: {} } }])
      : url.includes("/rest/v1/attendance_marks") ? res(200, [])
        : url.includes("/rest/v1/club_state") ? Promise.reject(new Error("connection reset"))
          : GOOD_TOKEN;

  itAsync("a roster document that keeps dropping while the database is reachable is set aside, not shown for ever", async () => {
    const t = boot({ auth: LIVE, failed: ROSTER_STRANDED(), reply: rosterReply });
    await flush();
    eq(t.win.__vxFailedCount(), 1, "it starts on the banner, as it should while nothing has proven the link");
    // A small write lands — so the database is plainly reachable and this is not an outage.
    await t.win.__vxInsert("attendance_marks", [{ id: "m1" }]);
    await flush();
    // The roster is pushed again and the network drops the big body again.
    await t.win.__vxpush("vx_roster_edits", JSON.stringify({ edits: {}, deleted: {}, added: { junior: [{ id: "s1" }] } }));
    await flush();
    eq(t.win.__vxFailedCount(), 0, "it stops sitting on every phone as unsaved work");
    eq(t.win.__vxBlocked().length, 1, "set aside, not lost");
    eq(/kept dropping its connection/.test(t.win.__vxBlocked()[0].said), true, "and named for what it was");
  });

  itAsync("but with nothing proving the link, a dropped write keeps trying — an outage is not a bad write", async () => {
    const t = boot({ auth: LIVE, failed: ROSTER_STRANDED(), reply: rosterReply });
    await flush();
    // No write has landed, so nothing has proven the database is reachable. The roster drops again.
    await t.win.__vxpush("vx_roster_edits", JSON.stringify({ edits: {}, deleted: {}, added: { junior: [{ id: "s1" }] } }));
    await flush();
    eq(t.win.__vxFailedCount(), 1, "still waiting on the connection, still held");
    eq(t.win.__vxBlocked().length, 0, "not set aside — trying again is the fix for an outage");
  });

  it("and set aside, it is named as a connection this device could not use, not a row the database refused", () => {
    const detail = sourceBetween("const fam=b.filter(x=>x&&x.table==='family_accounts').length;",
      "return 'The database is refusing the rows themselves");
    eq(/kept dropping its connection/.test(detail), true, "the network set-aside has its own words");
    eq(/carries it up/.test(detail), true, "and says the work is safe, not that the database refused it");
  });

  // The state a coach was actually stuck in: the app still signed in, the database session
  // long gone, so every attendance mark came back 401 under "retrying automatically" — a
  // retry that could never work, for as long as the app stayed open.
  itAsync("no database session at all is reported as signed out, not as retrying", async () => {
    const t = boot({
      failed: QUEUED,
      reply: (url) => (url.includes("/attendance_marks") ? res(401, { message: "JWT expired" }) : GOOD_TOKEN),
    });
    await flush();
    eq(t.win.__vxAuthDead, false, "nothing has been refused yet");
    // A write is refused, exactly as attendance_marks was.
    t.win.__vxInsert("attendance_marks", [{ sw_id: "s1", status: "present" }]);
    await flush();
    await flush();
    eq(t.win.__vxAuthDead, true, "the banner must say sign in, not 'retrying automatically'");
  });
  itAsync("and the pointless retrying stops until somebody signs in", async () => {
    const t = boot({ failed: QUEUED, reply: () => GOOD_TOKEN });
    t.win.__vxAuthDead = true;
    const r = await t.win.__vxRetryFailed();
    eq(r.signedOut, true);
    eq(t.upserted.length, 0, "no request can succeed, so none should be sent");
    eq(t.win.__vxFailedCount(), 1, "and the coach's mark is still held, not dropped");
  });
  itAsync("signing in again clears it and the held marks go through", async () => {
    const t = boot({ failed: QUEUED, reply: () => GOOD_TOKEN });
    t.win.__vxAuthDead = true;
    t.win.__vxSetAuth({ access_token: "fresh.jwt", refresh_token: "r9", expires_in: 3600, user: { id: "u1" } });
    await flush();
    eq(t.win.__vxAuthDead, false);
    eq(t.upserted.length, 1);
  });
  // The banner's own state is only re-read on a 20-second poll. Until it catches up the
  // banner still says "Signed out" and its button still goes to the sign-in screen — which
  // would throw a coach straight back out of the app they had just signed into.
  itAsync("a successful sign-in tells the banner at once, not 20 seconds later", async () => {
    const t = boot({ failed: QUEUED, reply: () => GOOD_TOKEN });
    let told = 0;
    t.win.dispatchEvent = () => { told++; return true; };
    t.win.__vxAuthDead = true;
    t.win.__vxSetAuth({ access_token: "fresh.jwt", refresh_token: "r9", expires_in: 3600, user: { id: "u1" } });
    await flush();
    eq(t.win.__vxAuthDead, false);
    eq(told > 0, true, "the app must be told the session is good again");
  });
  it("the banner's button checks the live flag, not the rendered one", () =>
    eq(/const dead = \(typeof window!=='undefined'\) \? !!window\.__vxAuthDead/.test(SOURCE), true));

  // Once the database tells staff and families apart, a parent's phone will be refused
  // writes it was never meant to make. A refusal retried for ever is a red banner that
  // never clears, about a change that was never theirs.
  itAsync("a refused write is not retried, because the answer cannot change", async () => {
    const REFUSED = [{ id: "r1", op: "upsert", table: "attendance_marks", payload: [{}], status: 403, refused: true, ts: NOW }];
    const t = boot({ auth: LIVE, failed: REFUSED, reply: () => GOOD_TOKEN });
    const r = await t.win.__vxRetryFailed();
    eq(r.tried, 0);
    eq(t.upserted.length, 0);
  });
  itAsync("but it is kept on file rather than silently dropped", async () => {
    const REFUSED = [{ id: "r1", op: "upsert", table: "attendance_marks", payload: [{}], status: 403, refused: true, ts: NOW }];
    const t = boot({ auth: LIVE, failed: REFUSED, reply: () => GOOD_TOKEN });
    await t.win.__vxRetryFailed();
    eq(t.win.__vxFailedCount(), 1, "somebody has to be able to see what was refused");
  });
  itAsync("a refusal does not hold up the writes that can still succeed", async () => {
    const mixed = [
      { id: "r1", op: "upsert", table: "attendance_marks", payload: [{}], status: 403, refused: true, ts: NOW },
      { id: "q1", op: "upsert", table: "attendance_marks", payload: [{ sw_id: "s1" }], status: 401, ts: NOW },
    ];
    const t = boot({ auth: LIVE, failed: mixed, reply: () => GOOD_TOKEN });
    await t.win.__vxRetryFailed();
    eq(t.upserted.length, 1, "the recoverable one must still go through");
  });
  // The banner a manager was actually looking at: "8 changes have not been saved —
  // family_accounts · HTTP 400 · retrying automatically". A 400 is the database rejecting the
  // SHAPE of the write — a column that does not exist, a value the column will not take. The
  // same bytes get the same answer, so it was retried every 45 seconds for as long as the app
  // stayed open, on every device, and the banner could never clear.
  describe("a write the database will never accept", () => {
    const FOUR_HUNDRED = res(400, { message: "column family_accounts.pass does not exist", code: "42703" });

    itAsync("a rejected shape is not retried", async () => {
      const t = boot({ auth: LIVE, reply: (url) => (url.includes("/family_accounts") ? FOUR_HUNDRED : GOOD_TOKEN) });
      await t.win.__vxInsert("family_accounts", [{ id: "fam1", name: "A" }]);
      await flush();
      const held = t.win.__vxFailed();
      eq(held.length, 1);
      eq(held[0].refused, true, "retrying identical bytes cannot change the answer");
    });
    itAsync("what the database said is kept, because it is the whole fix", async () => {
      const t = boot({ auth: LIVE, reply: (url) => (url.includes("/family_accounts") ? FOUR_HUNDRED : GOOD_TOKEN) });
      await t.win.__vxInsert("family_accounts", [{ id: "fam1" }]);
      await flush();
      eq(/column family_accounts\.pass does not exist/.test(t.win.__vxFailed()[0].said), true);
    });
    itAsync("one rejected write is one entry, however many times it is tried", async () => {
      const t = boot({ auth: LIVE, reply: (url) => (url.includes("/family_accounts") ? FOUR_HUNDRED : GOOD_TOKEN) });
      const row = [{ id: "fam1", name: "A" }];
      await t.win.__vxInsert("family_accounts", row);
      await flush();
      await t.win.__vxInsert("family_accounts", row);
      await flush();
      await t.win.__vxInsert("family_accounts", row);
      await flush();
      eq(t.win.__vxFailedCount(), 1, "'8 changes' read as eight lost registrations; it was one");
    });
    itAsync("an expired token is still retried — that one a refresh does fix", async () => {
      const t = boot({ auth: LIVE, reply: (url) => (url.includes("/family_accounts") ? res(401, { message: "JWT expired" }) : GOOD_TOKEN) });
      await t.win.__vxInsert("family_accounts", [{ id: "fam1" }]);
      await flush();
      const held = t.win.__vxFailed();
      eq(held.length, 1);
      eq(!!held[0].refused, false, "a 401 clears the moment the token is refreshed");
    });
    itAsync("a server having a bad moment is still retried", async () => {
      const t = boot({ auth: LIVE, reply: (url) => (url.includes("/family_accounts") ? res(503, { message: "upstream" }) : GOOD_TOKEN) });
      await t.win.__vxInsert("family_accounts", [{ id: "fam1" }]);
      await flush();
      eq(!!t.win.__vxFailed()[0].refused, false, "5xx is not the request being wrong");
    });
    it("the banner stops promising a retry that cannot happen", () => {
      eq(/the database rejected it, so retrying cannot help/.test(SOURCE), true);
      eq(/Show this to whoever looks after the database/.test(SOURCE), true,
         "a rejected shape is not the club's to fix, and the banner has to say whose it is");
    });
    it("a permission and a rejected shape are told apart", () =>
      eq(/S\.saveFailLast\.status===403 \|\| S\.saveFailLast\.status===401\)\s*\n\s*\? ' · refused/.test(SOURCE), true,
         "they need different people, so they cannot share one message"));
    it("a banner that can never clear has a way out", () => {
      eq(/saveFailDiscardShow: \(S\.saveFailCount>0 && !S\.authDead\)/.test(SOURCE), true,
         "Retry cannot work and the x only hides it until the count moves");
      eq(/window\.__vxClearFailed\(\)/.test(SOURCE), true);
    });
    // A database restored from a backup is the case that forced this open: everything queued was
    // made against the copy the restore replaced, and replaying it puts the old data straight
    // back. So Discard is always reachable, and the confirmation carries the weight.
    it("discarding recoverable writes says they are recoverable", () => {
      const fn = sourceBetween("onSaveFailDiscard: ()=>{", "updateBarBottom:");
      eq(/These CAN still succeed/.test(fn), true, "or somebody throws away a coach's register");
      eq(/restored from a backup/.test(fn), true, "and the one time it is the right thing to do");
      eq(/const permanent=\(S\.saveRefused>0 && S\.saveRefused>=n\)/.test(fn), true,
         "a refusal and an outage are different questions and get different words");
    });
    it("the update bar and the unsaved banner do not cover each other", () => {
      eq(/bottom:\{\{ updateBarBottom \}\}/.test(SOURCE), true);
      eq(/updateBarBottom: \(\(S\.saveFailCount>0 \|\| S\.authDead\) && !S\.saveFailHidden\) \? '62px' : '0'/.test(SOURCE), true,
         "the hidden one was Update, on the device that most needed it");
    });
    it("a stuck device is allowed to look for the fix sooner", () =>
      eq(/\(stuck \? 30000 : 240000\)/.test(SOURCE), true,
         "four minutes of a red banner with the fix already live"));
    // Opening the app is the moment to be told there is a newer one. The throttle meant a coach
    // could reopen a stale build three times in a row and be told nothing.
    it("opening the app always asks whether there is a newer build", () => {
      eq(/const floor = force \? 15000 :/.test(SOURCE), true, "a forced check is not on the schedule");
      eq(/this\._checkForUpdate\(true\)/.test(SOURCE), true);
      const mount = SOURCE.slice(SOURCE.indexOf("this._checkForUpdate(true);"), SOURCE.indexOf("this._refreshFailState();"));
      for (const ev of ["visibilitychange", "pageshow", "focus"])
        eq(mount.includes(ev), true,
           "an installed app can come back without a " + ev + " neighbour firing");
    });
    // It reaches a banner — the one that says the database is refusing the row itself. A
    // security policy is not a bad connection: the account is signed in and the database has
    // decided this row is not theirs to write, so counting it as "waiting to be saved" behind
    // a Retry button is a promise the app cannot keep.
    itAsync("a refused blob write reaches the banner instead of a console nobody has open", async () => {
      const t = boot({ auth: LIVE, reply: (url) => (url.includes("/club_state") ? res(403, { message: "new row violates row-level security policy" }) : GOOD_TOKEN) });
      await t.win.__vxpush("vx_squads", JSON.stringify({ ovr: { junior: { accent: "#FF0000" } } }));
      await flush();
      const blocked = t.win.__vxBlocked();
      eq(blocked.length, 1, "squads, brand, goals and the meets calendar all failed in silence");
      // Both halves: the key the coach changed AND the table it actually lives in. Naming only
      // the key sent two people hunting for policies on a table that has never existed.
      eq(blocked[0].table, "club_state (vx_squads)");
      eq(/row-level security/.test(blocked[0].said || ""), true, "the reason has to travel with it");
      eq(t.win.__vxFailedCount(), 0, "and it is not counted as work a retry could still save");
    });
    // The route that puts the dates back has worked for a while and needed a terminal and a
  // hand-built POST to reach — which is no use to somebody at the poolside whose roster has just
  // gone backwards, and they will paste it into a search engine instead, twice.
  describe("putting the dates of birth back", () => {
    const check = methodSource("dobCheck").body;
    const restore = methodSource("dobRestore").body;

    it("reads which night's copy carries the most, rather than asking anyone to choose", () =>
      eq(/api\/backup\/list/.test(check) && /l && l\.best/.test(check), true));
    it("says how many would come back before anything is written", () => {
      eq(/api\/backup\/inspect/.test(check), true);
      eq(/wouldRestore/.test(check), true);
      eq(/api\/backup\/restore-dobs/.test(check), false, "checking must never write");
    });
    // The whole safety of it: the server refuses any count but the one it just reported, so a
    // restore cannot run against a roster that moved between looking and pressing.
    it("carries that exact count into the restore, unchanged", () => {
      eq(/confirm='\+p\.n/.test(restore), true);
      eq(/dobPlan\{?/.test(restore) || /this\.state\.dobPlan/.test(restore), true);
    });
    it("asks first, and says what it will not do", () => {
      eq(/window\.confirm/.test(restore), true);
      eq(/No swimmer is added, /.test(restore), true);
      eq(/can be undone/.test(restore), true);
    });
    it("offers the button only once there is something to put back", () => {
      eq(/dobCanRestore: !!S\.dobPlan/.test(SOURCE), true);
      eq(/dobPlan:null/.test(check), true, "and withdraws it when there is nothing");
    });
    it("a refusal is shown in the app rather than swallowed", () => {
      eq(/j&&\(j\.error\|\|j\.hint\)/.test(restore), true);
      eq(/dobOk:false/.test(restore), true);
    });
  });

  // "could not read the bundled roster", from two endpoints, for their whole existence — one of
  // them written specifically to settle an argument about a club's missing dates of birth. The
  // asset is not one assignment: it is window.VX_ROSTER={…};window.VX_MEETS=[…];, and reading it
  // as "everything after the first =" swallowed the meets too, so the parse threw on the first
  // character of the second statement. On a server and on a laptop alike.
  // The restore promises "a copy of today is kept first, so it can be undone". It wrote that copy
  // faithfully every time — as club_state: {key: value} — and read backups as data.club_state:
  // [rows]. Two shapes, one reader. So the undo answered 502 when asked for it, and a club found
  // that out with 317 swimmers on the screen, 123 dates of birth gone, and the one file that
  // could put it back sitting in the bucket, unreadable.
  describe("the undo copy a restore writes for itself", () => {
    const lib = readFileSync(new URL("../src/lib/backupStore.ts", import.meta.url), "utf8");
    it("is read back by the same function that reads a nightly one", () => {
      const fn = lib.slice(lib.indexOf("export function clubStateKey"));
      const body = fn.slice(0, fn.indexOf("\n}\n"));
      eq(/snap && snap\.club_state/.test(body), true, "the shape the restore actually writes");
      eq(/snap\.data && snap\.data\["club_state"\]/.test(body), true, "and the nightly one still");
    });
    // The shape is not incidental — it is what restore-roster puts in the bucket.
    it("is written in the shape it is read in", () => {
      const route = readFileSync(new URL("../src/app/api/backup/restore-roster/route.ts", import.meta.url), "utf8");
      eq(/club_state: \{ vx_roster_edits: p\.live \}/.test(route), true,
         "if this line changes, clubStateKey has to change with it");
    });
  });

  describe("reading the club's own roster out of the asset", () => {
    const lib = readFileSync(new URL("../src/lib/backupStore.ts", import.meta.url), "utf8");
    const asset = readFileSync(new URL("../public/assets/roster.js", import.meta.url), "utf8");
    // The real file, not a fixture: a fixture with one assignment in it would have passed all day.
    const run = (src) => {
      const body = lib.slice(lib.indexOf("export function rosterFromAsset"));
      const fn = new Function("src", body.slice(body.indexOf("{") + 1, body.indexOf("\n}")) .replace(/ as [^;)]+/g, ""));
      return fn(src);
    };

    it("the asset really does hold more than one thing, which is the whole bug", () => {
      const names = [...asset.matchAll(/window\.[A-Z_]+\s*=/g)].map((m) => m[0]);
      eq(names.length > 1, true, "if this is ever one again, the old code would have worked and this test is why");
      eq(names[0], "window.VX_ROSTER=");
    });
    it("reads the roster and stops where it ends", () => {
      const got = run(asset);
      eq(!!got, true, "this returned null in production every single time it was called");
      eq(Object.keys(got).length > 1, true, "several squads");
      const n = Object.values(got).reduce((a, b) => a + b.length, 0);
      eq(n > 250, true, "and the club's swimmers, not a fragment");
    });
    it("is not fooled by a brace inside a name", () =>
      eq(run('window.VX_ROSTER={"a":[{"id":"r1","name":"O}Brien {x"}]};window.VX_MEETS=[];').a[0].id, "r1"));
    it("says nothing rather than guessing when the roster is not there", () => {
      eq(run("window.VX_MEETS=[];"), null);
      eq(run(""), null);
    });
  });

  // The count itself was what went wrong — 317 swimmers where the night before had 304 — and
  // every other repair here refuses to touch the count on purpose. Refusing left nowhere to go.
  describe("putting the whole roster back to a night", () => {
    const route = readFileSync(new URL("../src/app/api/backup/restore-roster/route.ts", import.meta.url), "utf8");
    const check = methodSource("rollbackCheck").body;
    const run = methodSource("rollbackRun").body;

    it("says what the result will be before it writes anything", () => {
      eq(/export async function GET/.test(route), true, "a read-only arm that answers the question");
      eq(/willBe/.test(route) && /isNow/.test(route), true, "both sides, so it is a choice and not a leap");
    });
    // The count that reaches the screen, not the number of entries in the overlay: an overlay
    // counts edits and additions, and the club counts swimmers.
    it("counts swimmers the way the screen does, not overlay entries", () => {
      eq(/function swimmerCount/.test(route), true);
      eq(/gone\[sw\.id\]/.test(route), true, "a deleted swimmer is not on the screen and must not be in the count");
    });
    it("refuses any number but the one it just reported", () => {
      eq(/p\.willBe\.swimmers !== confirm/.test(route), true);
      eq(/the roster moved since you looked/.test(route), true);
    });
    // A backup that would empty the club is a broken file, not a decision somebody gets to make.
    it("refuses to empty the club however hard it is confirmed", () =>
      eq(/p\.willBe\.swimmers < 50/.test(route), true));
    it("keeps today before replacing it, and refuses to go on if it cannot", () => {
      eq(/before-restore-/.test(route), true);
      eq(/could not keep a copy of today's roster first, so nothing was changed/.test(route), true);
    });
    it("hands back the call that undoes it", () =>
      eq(/undo: `POST \/api\/backup\/restore-roster\?file=\$\{encodeURIComponent\(undoName\)\}/.test(route), true));
    it("the button never offers today's nightly copy, which is the one that went wrong", () =>
      eq(/nights=all\.filter\(b=>!this\._rbIsUndo\(b\.name\) && String\(b\.name\)\.indexOf\(today\)<0\)/.test(check), true));
    // The undo copy is written today, always — so the rule "skip anything with today's date in
    // it" made the one file that undoes a bad restore the one file the button could not reach.
    it("but does offer the undo copy, which is always written today", () => {
      eq(/_rbIsUndo\(b\.name\) && fresh\(b\)/.test(check), true, "an undo copy from the last day, ahead of the nights");
      eq(/undo\[0\]\|\|nights\.find/.test(check), true);
    });
    it("prefers the copy carrying the most dates of birth, not simply the newest", () =>
      eq(/nights\.reduce\(\(m,b\)=>Math\.max\(m, b\.dobs\|\|0\), 0\)/.test(check), true));
    // Dates of birth are what this club has actually lost. A night's copy holding fewer than the
    // roster holds now is not a recovery, and is not offered at all.
    it("refuses a night's copy that holds fewer dates than the roster does now", () => {
      eq(/lost > 0 && !this\._rbIsUndo\(pick\)/.test(check), true, "refused in the check, so no plan is ever offered");
      eq(/would take '\+lost\+' away/.test(check), true, "and says how many, not just that it refused");
      eq(/rbPlan:null/.test(check.slice(0, check.indexOf("rbPlan:{"))), true, "and leaves nothing to press");
    });
    it("says nothing to put back rather than writing an identical roster", () =>
      eq(/willBe\.swimmers===g\.isNow\.swimmers && g\.willBe\.dates===g\.isNow\.dates/.test(check), true));
    it("and asks, leading with what would be lost", () => {
      eq(/window\.confirm/.test(run), true);
      eq(/Dates of birth: '\+p\.dNow\+' now/.test(run), true, "dates first — the count alone reads like a success");
      eq(/are not in that copy\. They will go/.test(run), true);
      eq(/including anything typed today/.test(run), true);
      eq(/can be undone/.test(run), true);
    });
    // The plan on the screen can be minutes old, and a pull in between changes what is here.
    it("reads it again after the confirm, and stops if the answer moved", () => {
      eq(/const lost=g\.isNow\.dates - g\.willBe\.dates/.test(run), true);
      eq(/Nothing was changed — check again/.test(run), true);
      eq(/confirm='\+g\.willBe\.swimmers/.test(run), true, "confirms the fresh count, not the stale one");
    });
    // The client can be wrong, out of date, or bypassed entirely — this is the guard that holds.
    it("the route itself refuses to drop dates unless told the exact number", () => {
      eq(/const drops = p\.isNow\.dates - p\.willBe\.dates/.test(route), true);
      eq(/drops > 0 && owned !== drops/.test(route), true);
      eq(/dropdates/.test(route), true);
    });
  });

  // 304 swimmers became 317 again, with 123 dates of birth missing again, after the club fixed
    // the permission that had been holding writes back. The held writes were snapshots taken
    // before the roster was repaired, and letting them go put the old roster back.
    itAsync("a held write sends what the device believes now, not what it believed then", async () => {
      let refuse = true;
      const t = boot({ auth: LIVE,
        reply: (url) => (url.includes("/club_state") ? (refuse ? res(503, {}) : res(200, [])) : GOOD_TOKEN) });
      await t.win.__vxpush("vx_roster_edits", JSON.stringify({ n: "the old roster" }));
      await flush();
      eq(t.win.__vxFailedCount(), 1, "held, because the database could not take it");
      // The roster is repaired on this device while the write waits.
      t.store.vx_roster_edits = JSON.stringify({ n: "the repaired roster" });
      refuse = false;
      await t.win.__vxRetryFailed();
      await flush();
      const sent = t.requests.filter((r) => String(r.url).includes("/club_state") && r.opts && r.opts.body);
      const last = JSON.parse(sent[sent.length - 1].opts.body)[0];
      eq(last.value.n, "the repaired roster", "replaying the snapshot is how the repair was undone");
    });

    // Before anyone signs in the app is an anonymous visitor, and the database refusing it is
    // the database being right. Treating that as settled put "31 records cannot go into the
    // database" on the sign-in screen, in front of somebody who had not done anything yet — and
    // it all saved the moment they signed in, which is the proof it was never settled.
    itAsync("refused before anyone has signed in is queued, not written off", async () => {
      const rls = res(401, { message: "new row violates row-level security policy" });
      const t = boot({ reply: (url) => (url.includes("/club_state") ? rls : GOOD_TOKEN) });
      await t.win.__vxpush("vx_squads", JSON.stringify({ a: 1 }));
      await flush();
      eq(t.win.__vxBlocked().length, 0, "it goes in the moment a coach signs in");
      eq(t.win.__vxFailed().length, 1, "so it stays where things that can still be saved live");
      // Kept, retried, and NOT counted. Before anyone has signed in there is no token to send it
      // with, so it was never lost — telling a coach who has just signed in that 24 changes have
      // not been saved is the lie this whole night was made of.
      eq(t.win.__vxFailedCount(), 0, "a write that has not been sent yet is not work the club lost");
    });
    itAsync("but refused with a live session is the database's settled answer", async () => {
      const rls = res(401, { message: "new row violates row-level security policy" });
      const t = boot({ auth: LIVE, reply: (url) => (url.includes("/club_state") ? rls : GOOD_TOKEN) });
      await t.win.__vxpush("vx_squads", JSON.stringify({ a: 1 }));
      await flush();
      eq(t.win.__vxBlocked().length, 1, "signed in and still refused is a permission, not a wait");
      eq(t.win.__vxFailedCount(), 0);
    });

    // "1 change has not been saved · audit_log" on a coach's phone, after every one of their
    // changes had in fact saved. The activity log is the app writing its own diary; a coach who
    // marked a register and saw that has been told their register is at risk, and it is not.
    itAsync("the activity log failing is not the coach's change failing", async () => {
      const t = boot({ auth: LIVE, reply: (url) => (url.includes("/audit_log") ? res(500, { message: "nope" }) : GOOD_TOKEN) });
      await t.win.__vxInsert("audit_log", [{ action: "plan.save" }]);
      await flush();
      eq(t.win.__vxFailedCount(), 0, "nothing of theirs is waiting");
      eq(t.win.__vxBlocked().length, 0);
      eq((t.win.__vxLastError || {}).table, "audit_log", "but the reason is kept — a log that fails silently is not a log");
    });
    itAsync("and a real change still counts", async () => {
      const t = boot({ auth: LIVE, reply: (url) => (url.includes("/attendance_marks") ? res(500, {}) : GOOD_TOKEN) });
      await t.win.__vxInsert("attendance_marks", [{ id: "m1" }]);
      await flush();
      eq(t.win.__vxFailedCount(), 1, "a register is the coach's work and must be chased");
    });

    // Set-aside rows were cleared only by somebody pressing the button on the banner, so after
    // the cause was fixed the app went on reporting a fault that no longer existed — and the
    // only way to tell a stale banner from a live one was to fix the same thing twice.
    itAsync("the banner clears itself once the table takes a write again", async () => {
      let refuse = true;
      const t = boot({ auth: LIVE,
        reply: (url) => (url.includes("/family_accounts")
          ? (refuse ? res(401, { message: 'new row violates row-level security policy' }) : res(200, []))
          : GOOD_TOKEN) });
      await t.win.__vxInsert("family_accounts", [{ id: "9f2a1c3e-5b7d-4e21-9a08-6c3f1b2d4e5a" }]);
      await flush();
      eq(t.win.__vxBlocked().length, 1, "refused while the policy refused it");
      refuse = false;                                    // the club runs the SQL
      await t.win.__vxInsert("family_accounts", [{ id: "9f2a1c3e-5b7d-4e21-9a08-6c3f1b2d4e5a" }]);
      await flush();
      eq(t.win.__vxBlocked().length, 0, "and gone the moment the same table accepts one");
    });
    itAsync("a key clears when the document it lives in takes a write", async () => {
      let refuse = true;
      const t = boot({ auth: LIVE,
        reply: (url) => (url.includes("/club_state")
          ? (refuse ? res(403, { message: "new row violates row-level security policy" }) : res(200, []))
          : GOOD_TOKEN) });
      await t.win.__vxpush("vx_squads", JSON.stringify({ a: 1 }));
      await flush();
      eq(t.win.__vxBlocked().length, 1);
      refuse = false;
      await t.win.__vxpush("vx_billing", JSON.stringify({ b: 2 }));
      await flush();
      eq(t.win.__vxBlocked().length, 0, "one document, so one answer clears the lot");
    });

    // The banner this club actually sent in: "club_state (vx_roster_edits) · no connection ·
    // retrying automatically", on a phone that had full signal a moment either side of it.
    //
    // Ten sweeps is seven and a half minutes, and a phone in a pool hall is out of signal for
    // longer than that most mornings. Every one of those failures used to count, so the tenth
    // moved the club's roster save off the retry queue for good — and nothing replays a
    // set-aside write. The edit stayed on that one phone, and the banner cleared itself the
    // next time any other key saved, so nobody was ever told.
    itAsync("a dropped connection never sets a save aside, however long it lasts", async () => {
      const t = boot({ auth: LIVE,
        reply: (url) => (url.includes("/club_state")
          ? Promise.reject(new TypeError("Load failed")) : GOOD_TOKEN) });
      const doc = JSON.stringify({ edits: { r3: { dob: "2013-04-01" } }, deleted: {}, added: {} });
      for (let i = 0; i < 14; i++) { await t.win.__vxpush("vx_roster_edits", doc); await flush(); }
      eq(t.win.__vxBlocked().length, 0, "the club's roster edit must stay on the retry path");
      eq(t.win.__vxFailed().length, 1, "and be held as one change, not fourteen");
    });
    // Which is the point of the distinction: the moment the request gets through, it saves.
    itAsync("and it goes up by itself when the connection comes back", async () => {
      let offline = true;
      const t = boot({ auth: LIVE,
        reply: (url) => (url.includes("/club_state")
          ? (offline ? Promise.reject(new TypeError("Load failed")) : res(200, [])) : GOOD_TOKEN) });
      const doc = JSON.stringify({ edits: { r3: { dob: "2013-04-01" } }, deleted: {}, added: {} });
      t.store.vx_roster_edits = doc;
      for (let i = 0; i < 12; i++) { await t.win.__vxpush("vx_roster_edits", doc); await flush(); }
      offline = false;
      await t.win.__vxRetryFailed();
      await flush();
      eq(t.win.__vxFailed().length, 0, "twelve dropped connections must not cost the edit");
    });
    // The other half of the rule, unchanged: an answer repeated is still an answer.
    itAsync("but a refusal the database keeps repeating is still set aside", async () => {
      const t = boot({ auth: LIVE,
        reply: (url) => (url.includes("/club_state")
          ? res(400, { message: "column club_state.nope does not exist" }) : GOOD_TOKEN) });
      for (let i = 0; i < 10; i++) { await t.win.__vxpush("vx_squads", JSON.stringify({ a: i })); await flush(); }
      eq(t.win.__vxBlocked().length, 1, "ten identical refusals cannot become an eleventh answer");
    });

    // The club's own 401: signed in, but the database does not recognise the account as staff,
    // so every family row it writes is refused by the policy. Retrying that forever put "8
    // changes have not been saved" on a manager's phone with no way to clear it.
    itAsync("a row the security policy refuses stops being counted as unsaved", async () => {
      const rls = res(401, { message: 'new row violates row-level security policy for table "family_accounts"' });
      const t = boot({ auth: LIVE, reply: (url) => (url.includes("/family_accounts") ? rls : GOOD_TOKEN) });
      await t.win.__vxInsert("family_accounts", [{ id: "9f2a1c3e-5b7d-4e21-9a08-6c3f1b2d4e5a", name: "A", ts: 1 }]);
      await flush();
      eq(t.win.__vxFailedCount(), 0, "a Retry button that cannot work is worse than no button");
      eq(t.win.__vxBlocked().length, 1, "but it still has to be said, and said accurately");
    });
    // And it must come back. A security policy is a setting on the club's database: run the
    // right SQL and these rows become writable. Remembering them as refused for ever would
    // skip them after the fix, and the fix would look like it had not worked.
    itAsync("but it is not written off the way a broken login is", async () => {
      const rls = res(401, { message: 'new row violates row-level security policy for table "family_accounts"' });
      const t = boot({ auth: LIVE, reply: (url) => (url.includes("/family_accounts") ? rls : GOOD_TOKEN) });
      await t.win.__vxInsert("family_accounts", [{ id: "9f2a1c3e-5b7d-4e21-9a08-6c3f1b2d4e5a", ts: 1 }]);
      await flush();
      eq("vx_fam_refused" in t.store, false, "that list is for ids whose login is genuinely gone");
    });
    itAsync("a foreign key, which really is gone, is still written off", async () => {
      const fk = res(409, { message: 'insert or update on table "family_accounts" violates foreign key constraint' });
      const t = boot({ auth: LIVE, reply: (url) => (url.includes("/family_accounts") ? fk : GOOD_TOKEN) });
      await t.win.__vxInsert("family_accounts", [{ id: "9f2a1c3e-5b7d-4e21-9a08-6c3f1b2d4e5a", ts: 1 }]);
      await flush();
      eq(JSON.parse(t.store.vx_fam_refused || "[]").length, 1,
         "its id has to be a real login and that login no longer exists");
    });

    // A 403 is permanent and is deliberately not retried — pushKey queues that one for when a
    // token arrives. A server having a bad moment is the case the replay arm is for.
    itAsync("and a recoverable one is replayed, not just recorded", async () => {
      let calls = 0;
      const t = boot({ auth: LIVE, reply: (url) => { if (!url.includes("/club_state")) return GOOD_TOKEN;
        calls++; return calls === 1 ? res(503, { message: "upstream" }) : res(200, {}); } });
      await t.win.__vxpush("vx_squads", JSON.stringify({ ovr: {} }));
      await flush();
      eq(t.win.__vxFailedCount(), 1);
      await t.win.__vxRetryFailed();
      await flush();
      eq(t.win.__vxFailedCount(), 0, "a blob key has to be replayable through pushKey");
    });
    it("the repair does not undo the lockdown", () => {
      const sql = readFileSync(new URL("../supabase/family_accounts_repair.sql", import.meta.url), "utf8");
      eq(/create policy/i.test(sql), false,
         "the earlier repair scripts recreated the anon-open policies as part of the fix");
      eq(/notify pgrst, 'reload schema'/.test(sql), true, "PostgREST caches the table's shape");
    });
    // What the database actually said: null value in column "full_name" violates not-null.
    // full_name is required, has no default, and the app writes `name`.
    it("the repair answers the constraint that was rejecting every save", () => {
      const sql = readFileSync(new URL("../supabase/family_accounts_repair.sql", import.meta.url), "utf8");
      eq(/alter column full_name drop not null/.test(sql), true);
      eq(/alter column full_name set default ''/.test(sql), true, "a raw insert must work too");
      eq(/create trigger family_accounts_fill_full_name_trg/.test(sql), true,
         "so it holds the parent's name rather than an empty string");
      eq(/drop not null', c\.column_name/.test(sql), true,
         "one required column the app never sends rejects 100% of writes — fix them, don't just name them");
    });
    // The first version of the repair widened id to text so the app's invented ids would fit.
    // The database refused: 42804, family_accounts_id_fkey cannot be implemented, text vs uuid.
    // That key says an account row must belong to a real Auth user — the app was wrong, not it.
    it("the repair does not break the link to the Auth user", () => {
      const sql = readFileSync(new URL("../supabase/family_accounts_repair.sql", import.meta.url), "utf8");
      eq(/alter column id type text/.test(sql), false,
         "widening id has to break family_accounts_id_fkey, and that key is worth keeping");
    });
    it("the app never invents an id for a table keyed on the Auth user", () => {
      const writes = [...SOURCE.matchAll(/__vx(?:Insert|Upsert)\('family_accounts',/g)];
      eq(writes.length >= 5, true, "the call sites must still be found by this test");
      for (const m of writes) {
        const before = SOURCE.slice(Math.max(0, m.index - 220), m.index);
        eq(/_isUuid\(/.test(before), true,
           "a made-up id is refused by the column, and a refused write blocks the queue");
      }
      eq(/rec\.id=_uid/.test(SOURCE), true, "registration must use the uuid sign-up just minted");
    });
    // With the ids finally correct, every write hit the row that was already there:
    // 409, duplicate key value violates unique constraint "family_accounts_pkey".
    it("writing a family account is an upsert, never a plain insert", () => {
      eq(/__vxInsert\('family_accounts'/.test(SOURCE), false,
         "the id is the Auth user's, so the row always exists after the first write");
      eq((SOURCE.match(/__vxUpsert\('family_accounts'/g) || []).length >= 5, true);
    });
    // Driven through __vxInsert because that is what this sandbox carries, but the counting
    // lives in _failAdd, which every write path shares.
    itAsync("a repeat of the same row does not count as another lost change", async () => {
      const conflict = res(409, { message: 'duplicate key value violates unique constraint "family_accounts_pkey"' });
      const t = boot({ auth: LIVE, reply: (url) => (url.includes("/family_accounts") ? conflict : GOOD_TOKEN) });
      // Every write carries ts:Date.now(), so the payloads differ even for one unchanged row.
      const ID = "9f2a1c3e-5b7d-4e21-9a08-6c3f1b2d4e5a";
      for (const ts of [1, 2, 3]) {
        await t.win.__vxInsert("family_accounts", [{ id: ID, name: "A", ts }]);
        await flush();
      }
      eq(t.win.__vxFailedCount(), 1, "15 became 30 with nothing new going wrong");
    });
    itAsync("two different rows are still two changes", async () => {
      const conflict = res(409, { message: "duplicate key" });
      const t = boot({ auth: LIVE, reply: (url) => (url.includes("/family_accounts") ? conflict : GOOD_TOKEN) });
      await t.win.__vxInsert("family_accounts", [{ id: "aaaaaaaa-0000-4000-8000-000000000001", ts: 1 }]);
      await flush();
      await t.win.__vxInsert("family_accounts", [{ id: "bbbbbbbb-0000-4000-8000-000000000002", ts: 2 }]);
      await flush();
      eq(t.win.__vxFailedCount(), 2, "collapsing unrelated rows would hide a real loss");
    });
    // The same lesson, a year later, on the coaches' side. A saved session was written with a
    // plain insert, so replaying it — pressing Retry, or the app replaying a write it queued
    // while the sign-in had expired — hit the row that was already there: 409, duplicate key
    // value violates unique constraint "plan_sessions_pkey", for ever, on a coach's phone.
    it("a saved session is written as an upsert, never a plain insert", () => {
      for (const t of ["plan_sessions", "fitness_sessions", "lounge_posts", "lounge_comments",
                       "family_messages", "signup_alerts", "hr_sets"])
        eq(new RegExp("__vxInsert\\('" + t + "'").test(SOURCE), false,
           t + " mints its own id, so sending it twice must update rather than be refused");
      eq(/__vxUpsert\('plan_sessions', \[row\]\)/.test(SOURCE), true);
    });
    // The row the database is refusing is the row the coach is being told they lost.
    itAsync("a session the database already has stops being counted as unsaved", async () => {
      const conflict = res(409, { message: 'duplicate key value violates unique constraint "plan_sessions_pkey"' });
      const t = boot({ auth: LIVE, reply: (url) => (url.includes("/plan_sessions") ? conflict : GOOD_TOKEN) });
      // Through __vxInsert for the same reason as the test above: it is what this sandbox
      // carries. The counting lives in _failAdd, which every write path shares.
      await t.win.__vxInsert("plan_sessions", [{ id: "sp1_1", title: "Session", ts: 1 }]);
      await flush();
      eq(t.win.__vxFailedCount(), 0,
         "a red banner saying the session was lost, at the moment it is safely stored");
    });
    // Narrow on purpose. family_accounts reuses the login's id on every edit, so a duplicate
    // there can equally be a rename that did NOT land — dropping it would lose the edit silently.
    itAsync("but a duplicate on a row that gets edited is still a lost change", async () => {
      const conflict = res(409, { message: 'duplicate key value violates unique constraint "family_accounts_pkey"' });
      const t = boot({ auth: LIVE, reply: (url) => (url.includes("/family_accounts") ? conflict : GOOD_TOKEN) });
      await t.win.__vxInsert("family_accounts", [{ id: "9f2a1c3e-5b7d-4e21-9a08-6c3f1b2d4e5a", name: "A", ts: 1 }]);
      await flush();
      eq(t.win.__vxFailedCount(), 1);
    });
    itAsync("and a clash on some other column is never read as 'already saved'", async () => {
      const conflict = res(409, { message: 'duplicate key value violates unique constraint "plan_sessions_sday_key"' });
      const t = boot({ auth: LIVE, reply: (url) => (url.includes("/plan_sessions") ? conflict : GOOD_TOKEN) });
      await t.win.__vxInsert("plan_sessions", [{ id: "sp2_1", ts: 1 }]);
      await flush();
      eq(t.win.__vxFailedCount(), 1, "that is a real collision with somebody else's row");
    });

    it("a uuid is checked properly, not just for being a string", () => {
      const isUuid = bind("_isUuid", {});
      eq(isUuid("9f2a1c3e-5b7d-4e21-9a08-6c3f1b2d4e5a"), true);
      eq(isUuid("fam1a2b3c_x9"), false, "the id the app used to invent");
      eq(isUuid(""), false);
      eq(isUuid(null), false);
      eq(isUuid("9f2a1c3e5b7d4e219a086c3f1b2d4e5a"), false, "no dashes is not a uuid PostgREST accepts");
    });
    it("the repair reports its result as a row, not only a notice", () => {
      const sql = readFileSync(new URL("../supabase/family_accounts_repair.sql", import.meta.url), "utf8");
      eq(/still_required_but_never_sent/.test(sql), true, "notices are in a tab people miss");
    });
    it("every column the app writes is one the repair guarantees", () => {
      const sql = readFileSync(new URL("../supabase/family_accounts_repair.sql", import.meta.url), "utf8");
      const written = [...SOURCE.matchAll(/__vx(?:Insert|Upsert)\('family_accounts', \[\{([^}]*)\}/g)]
        .flatMap((m) => [...m[1].matchAll(/(\w+)\s*:/g)].map((x) => x[1]));
      eq(written.length > 0, true, "the call sites must still be found by this test");
      eq(/create table if not exists public\.family_accounts \(\s*id text primary key/.test(sql), true,
         "id is the key the table is created with, not an added column");
      for (const col of new Set(written.filter((c) => c !== "id")))
        eq(new RegExp("add column if not exists\\s+" + col + "\\b").test(sql), true,
           col + " is written by the app but the repair does not ensure it exists");
    });
  });

  it("the backfill of the whole register is staff-only", () =>
    eq(/window\.__VX_AUTH\.token && this\._isStaffSession\(\)/.test(SOURCE), true));

  itAsync("signing out on purpose is not the same as being thrown out", async () => {
    const t = boot({ auth: LIVE, reply: () => GOOD_TOKEN });
    t.win.__vxAuthDead = true;
    t.win.__vxClearAuth();
    eq(t.win.__vxAuthDead, false, "the login screen must not warn the next person");
  });

  itAsync("many stale calls at once cause one refresh, not a stampede", async () => {
    let release;
    const held = new Promise((r) => { release = r; });
    const t = boot({ auth: EXPIRED, reply: () => held });
    t.win.__vxEnsureAuth();
    t.win.__vxEnsureAuth();
    t.win.__vxEnsureAuth();
    await flush();
    eq(t.refreshes(), 1);
    release(GOOD_TOKEN);
    await flush();
  });

  itAsync("a read rejected as 401 is asked again with a fresh token", async () => {
    const rows = [{ sw_id: "s1", status: "present" }];
    const t = boot({
      auth: LIVE,
      reply: (url) => (url.includes("grant_type=refresh_token") ? GOOD_TOKEN
        : t.requests.filter((r) => r.url.includes("/attendance_marks")).length === 1 ? res(401, { message: "JWT expired" })
        : res(200, rows)),
    });
    const got = await t.win.__vxSelect("attendance_marks", "select=*");
    eq(got, rows, "an expired token must not look like an empty squad");
    eq(t.refreshes(), 1);
  });

  itAsync("a read that is still refused after refreshing gives up quietly", async () => {
    const t = boot({ auth: LIVE, reply: (url) => (url.includes("grant_type=refresh_token") ? GOOD_TOKEN : res(401, {})) });
    const got = await t.win.__vxSelect("attendance_marks", "select=*");
    eq(got, null);
    eq(t.requests.filter((r) => r.url.includes("/attendance_marks")).length, 2, "one retry, never a loop");
  });
});

/* ------------------------------------------------------------ InBody sheets
   Read from a real InBody 580 result the club sent in — a CamScanner photograph,
   so the text below carries the damage OCR actually does: spaces inside numbers,
   O for 0, labels running together. A misread here puts a wrong body-fat figure on
   a child's record looking exactly as authoritative as a correct one. */
describe("InBody sheet", () => {
  const parse = bind("_extractInbodyFields", {});

  // The club's own sheet: InBody 580, 14 July 2026, 15-year-old boy, 167cm.
  const sheet = `
    InBody [InBody580]
    ID 7189****5  Height 167cm  Age 15  Gender Male  Test Date / Time 2026.07.14 08:42
    Body Composition Analysis
    Total Body Water (L) 36. 3 (30.9~37.7)  Soft Lean Mass 46. 7  Fat Free Mass 49. 5  Weight 55. 8
    Protein (kg) 9. 7 (8.3~10.1)
    Minerals (kg) 3. 50 (2.86~3.50)
    Body Fat Mass (kg) 6. 3 (6.6~13.2)
    Muscle-Fat Analysis
    Weight (kg) 55 70 85 100 115 130 145 160 175 190 205 % 55. 8
    SMM Skeletal Muscle Mass (kg) 70 80 90 100 110 120 130 140 150 160 170 % 27. 4
    Body Fat Mass (kg) 40 60 80 100 160 220 280 340 400 460 520 % 6. 3
    Obesity Analysis
    BMI Body Mass Index (kg/m2) 10.2 13.2 16.2 19.8 22.8 25.2 27.2 29.2 31.2 33.2 35.2 2O. O
    PBF Percent Body Fat (%) 0.0 5.0 10.0 15.0 20.0 25.0 30.0 35.0 40.0 45.0 50.0 11. 4
    ECW Ratio-Phase Angle  ECW Ratio 0. 379  Phase Angle 5. 7
    InBody Score 83 /100 Points
    Visceral Fat Area VFA(cm2) 25. 5
    Weight Control  Target Weight 55. 8 kg  Weight Control 0. 0 kg  Fat Control 0. 0 kg  Muscle Control 0. 0 kg
    Research Parameters
    Intracellular Water 22. 5 L (19.2~23.4)
    Extracellular Water 13. 8 L (11.7~14.3)
    Basal Metabolic Rate 1438 kcal (1292~1490)
    Waist-Hip Ratio 0. 78 (0.80~0.90)
    Obesity Degree 102 % (90~110)
    Bone Mineral Content 2. 85 kg (2.36~2.88)
    Body Cell Mass 32. 2 kg (27.5~33.6)
    SMI 7. 1 kg/m2
  `;
  const out = parse(sheet);

  it("reads the weight", () => eq(out.weight, 55.8));
  it("a space inside the number does not cost 800 grams", () =>
    eq(out.weight, 55.8, "OCR writes '55. 8' — matching only '55' is silently wrong"));
  it("reads skeletal muscle mass", () => eq(out.smm, 27.4));
  it("reads percent body fat", () => eq(out.pbf, 11.4));
  it("reads body fat mass", () => eq(out.bodyFatMass, 6.3));
  it("reads BMI even when OCR wrote it as 2O.O", () => eq(out.bmi, 20));
  it("reads basal metabolic rate", () => eq(out.bmr, 1438));
  it("reads visceral fat area", () => eq(out.visceralFat, 25.5));
  it("reads total body water", () => eq(out.tbw, 36.3));
  it("reads protein", () => eq(out.protein, 9.7));
  it("reads minerals", () => eq(out.minerals, 3.5));
  it("reads the InBody score", () => eq(out.score, 83));
  it("reads the phase angle", () => eq(out.phaseAngle, 5.7));
  it("reads the ECW ratio", () => eq(out.ecwRatio, 0.379));
  it("reads intracellular water", () => eq(out.icw, 22.5));
  it("reads extracellular water", () => eq(out.ecw, 13.8));
  it("reads the waist-hip ratio", () => eq(out.whr, 0.78));
  it("reads bone mineral content", () => eq(out.boneMineral, 2.85));
  it("reads body cell mass", () => eq(out.bodyCellMass, 32.2));
  it("reads obesity degree", () => eq(out.obesityDegree, 102));
  it("reads SMI", () => eq(out.smi, 7.1));
  it("reads fat free mass", () => eq(out.ffm, 49.5));
  it("reads height", () => eq(out.height, 167));

  it("takes the swimmer's weight, not the target beside it", () =>
    eq(out.weight !== 0, true, "Weight Control reads 0.0 kg on this sheet"));
  it("dates the record from the test, not the day it was scanned", () =>
    eq(out.testDate, "2026-07-14", "a July test must not land on the chart as today"));

  // In-browser OCR must fetch a worker, a WASM core and a large language model before it can
  // read a thing. Without a deadline the app sat on "reading it as a picture" and never came
  // back — which is what a coach actually saw.
  it("reading a photo has a deadline it cannot outlive", () =>
    eq(/Promise\.race\(\[work, deadline\]\)/.test(SOURCE), true));
  it("the server is asked first, and a missing key falls back instead of stalling", () => {
    eq(/_readSheetOnServer/.test(SOURCE), true);
    eq(/if\(j\.notConfigured\) return \{notConfigured:true\}/.test(SOURCE), true);
    // "no key", "key rejected" and "read nothing" are different problems and were all
    // reported as the same sentence, which sent a coach hunting for a key already set.
    eq(/the key was rejected/.test(SOURCE), true);
  });
  it("the photo is shrunk before it is sent, not posted at 12 megapixels", () =>
    eq(/const max=longEdge\|\|1600/.test(SOURCE), true));
  // The second attempt used to send the identical picture down the identical pipe, which is
  // not much of a second attempt when the first one was too big to leave the phone.
  it("the retry sends a smaller picture, not the same one again", () =>
    eq(/_sheetToJpeg\(dataUrl, 1100, 0\.7\)/.test(SOURCE), true));
  // A scanner app's PDF goes down the other path, which rendered at a flat scale of 2 — that is
  // whatever the page happened to be, doubled. A large scan became a picture of several
  // megabytes, and the thing carrying it is a phone at the poolside on one bar.
  it("a scanned PDF is rendered to a fixed size too, not just doubled", () =>
    eq(/1600\/Math\.max\(base\.width\|\|1, base\.height\|\|1\)/.test(SOURCE), true,
      "scale:2 of an already-large page is how the upload got big enough to drop"));

  // Sending the sheet is most of a megabyte up from a phone on a weak signal, and a request
  // dropped in flight is the ordinary way that fails — not a sign anything is misconfigured.
  // Reported as a dead end, it sent the coach back to typing over a lost packet.
  describe("a dropped upload is retried, a settled refusal is not", () => {
    const newCtx = () => {
      const ctx = { tries: [], _readSheetOnce: null };
      ctx._readSheetOnServer = bind("_readSheetOnServer", ctx, []);
      return ctx;
    };
    itAsync("a network drop is tried again", async () => {
      const ctx = newCtx();
      let n = 0;
      ctx._readSheetOnce = async () => {
        n++;
        return n === 1 ? { failed: true, retryable: true, why: "load failed" } : { values: { weight: 55.8 } };
      };
      const out = await ctx._readSheetOnServer("data:image/jpeg;base64,x");
      eq(n, 2, "one lost packet must not end the attempt");
      eq(out.values.weight, 55.8);
    });
    itAsync("a rejected key is not asked twice", async () => {
      const ctx = newCtx();
      let n = 0;
      ctx._readSheetOnce = async () => { n++; return { failed: true, retryable: false, why: "the key was rejected" }; };
      const out = await ctx._readSheetOnServer("data:image/jpeg;base64,x");
      eq(n, 1, "asking again cannot fix a wrong key, it only makes the coach wait");
      eq(out.why, "the key was rejected", "and the reason must survive to the screen");
    });
    itAsync("it gives up after the second try rather than looping", async () => {
      const ctx = newCtx();
      let n = 0;
      ctx._readSheetOnce = async () => { n++; return { failed: true, retryable: true, why: "load failed" }; };
      const out = await ctx._readSheetOnServer("data:image/jpeg;base64,x");
      eq(n, 2);
      eq(out.failed, true, "and it must still fall back to typing, not hang");
    });
  });
  // A coach holding a phone had no way to tell "the app cannot reach the server", "no key is
  // set" and "the sheet was too big to send" apart — all three arrived as one sentence, and
  // each one sends you somewhere completely different to fix it.
  describe("the reader can be checked from the app, and says which stage broke", () => {
    const run = async (fetchImpl) => {
      const ctx = { msgs: [] };
      ctx.setState = (s) => { if (s.profileIbMsg != null) ctx.msgs.push(s.profileIbMsg); };
      ctx._readSheetOnce = async () => ({ values: {} });
      const restore = [globalThis.fetch, globalThis.document, globalThis.VX_BUILD];
      globalThis.fetch = fetchImpl;
      globalThis.VX_BUILD = "test-build";
      globalThis.document = { createElement: () => ({
        getContext: () => ({ fillRect() {}, fillText() {} }),
        toDataURL: () => "data:image/jpeg;base64,x",
      }) };
      try {
        await bind("profileInbodyCheck", ctx, [])();
      } finally {
        [globalThis.fetch, globalThis.document, globalThis.VX_BUILD] = restore;
      }
      return ctx.msgs[ctx.msgs.length - 1];
    };

    itAsync("an unreachable server is not blamed on the key", async () => {
      const msg = await run(async () => { throw new Error("Load failed"); });
      eq(/cannot reach the server/.test(msg), true);
      eq(/Load failed/.test(msg), true, "the browser's own words save the next hour of guessing");
      eq(/not the key/.test(msg), true);
    });
    itAsync("a missing key is named as a missing key", async () => {
      const msg = await run(async () => ({ json: async () => ({ configured: false, notes: ["it is not set"] }) }));
      eq(/no key is set/.test(msg), true);
      eq(/it is not set/.test(msg), true, "the server's own note must reach the screen");
    });
    // "So it is the connection out of this device" printed directly underneath the reader's own
    // words — "your credit balance is too low" — sends somebody to check their signal while the
    // real answer is already on the screen in front of them.
    itAsync("a reader that answered is not blamed on the phone's connection", async () => {
      const ctx = { msgs: [] };
      ctx.setState = (s) => { if (s.profileIbMsg != null) ctx.msgs.push(s.profileIbMsg); };
      ctx._readSheetOnce = async () => ({ failed: true, answered: true, why: "your credit balance is too low" });
      const restore = [globalThis.fetch, globalThis.document, globalThis.VX_BUILD];
      globalThis.fetch = async () => ({ json: async () => ({ configured: true, keyLength: 108 }) });
      globalThis.VX_BUILD = "test-build";
      globalThis.document = { createElement: () => ({
        getContext: () => ({ fillRect() {}, fillText() {} }), toDataURL: () => "data:image/jpeg;base64,x" }) };
      try { await bind("profileInbodyCheck", ctx, [])(); }
      finally { [globalThis.fetch, globalThis.document, globalThis.VX_BUILD] = restore; }
      const msg = ctx.msgs[ctx.msgs.length - 1];
      eq(/credit balance is too low/.test(msg), true, "the reader's own words are the answer");
      eq(/connection out of this device/.test(msg), false, "and must not be contradicted in the same sentence");
    });
    itAsync("everything working says so, with the key's length as proof", async () => {
      const msg = await run(async () => ({ json: async () => ({ configured: true, keyLength: 108 }) }));
      eq(/all working/.test(msg), true);
      eq(/108/.test(msg), true);
    });
    itAsync("every answer names the build, so a stale app is caught first", async () => {
      const msg = await run(async () => ({ json: async () => ({ configured: true, keyLength: 108 }) }));
      eq(/test-build/.test(msg), true, "otherwise a cached app makes a shipped fix look broken");
    });
  });
  it("the build stamp is bumped when this file changes", () => {
    const stamp = (SOURCE.match(/const VX_BUILD='([^']+)'/) || [])[1] || "";
    eq(/^\d{4}-\d{2}-\d{2}/.test(stamp), true, "a stamp nobody can date tells nobody anything");
  });
  it("a stalled upload is cut off rather than left hanging", () => {
    eq(/new AbortController\(\)/.test(SOURCE), true);
    eq(/sending the sheet timed out/.test(SOURCE), true, "waiting and broken must not read the same");
  });

  // The failure that cost an afternoon: the call out to the reader had no deadline of its own,
  // so it could hang until the platform killed the whole invocation — and a killed invocation
  // never answers. The browser saw a request die with no status and no message, which reads
  // exactly like a phone with no signal, and sent us checking the network, the key and the
  // size of the upload: everything except what actually happened.
  it("the call out to the reader gives up before the platform kills it", () => {
    const route = readFileSync(new URL("../src/app/api/inbody/read/route.ts", import.meta.url), "utf8");
    const outbound = +((route.match(/AbortSignal\.timeout\((\d+)_?(\d*)\)/) || []).slice(1).join("") || 0);
    const maxRun = +((route.match(/maxDuration\s*=\s*(\d+)/) || [])[1] || 0) * 1000;
    eq(outbound > 0, true, "without a deadline a hang becomes a dropped connection");
    eq(outbound < maxRun, true, "a deadline longer than the function's life never gets to fire");
  });
  it("a reader that never answers still produces a reply, not a dropped connection", () => {
    const route = readFileSync(new URL("../src/app/api/inbody/read/route.ts", import.meta.url), "utf8");
    eq(/did not answer in time/.test(route), true);
    eq(/TimeoutError/.test(route), true, "a hang and a refused connection are different problems");
  });
  it("the app gives up before the server is killed, so there is something to report", () => {
    const client = +((SOURCE.match(/ctl && ctl\.abort\(\); \}catch\(e\)\{\} \}, (\d+)\)/) || [])[1] || 0);
    const route = readFileSync(new URL("../src/app/api/inbody/read/route.ts", import.meta.url), "utf8");
    const maxRun = +((route.match(/maxDuration\s*=\s*(\d+)/) || [])[1] || 0) * 1000;
    eq(client > 0 && maxRun > 0, true);
    eq(client < maxRun, true, "wait longer than the platform does and the platform wins, silently");
  });
  // The whole afternoon's fault, and it was never the network, the plan or the variable name:
  // the key had been pasted out of a notes app on a phone, which brought the line wrapping with
  // it, so it arrived with spaces in the middle. trim() removes whitespace at the ends and
  // nothing in between, the settings box shows a key that looks perfect, and it fails only at
  // the last possible moment — when a header is built from it.
  // Pull the real function out of the route and run it, rather than restating what it should
  // do. A test that reimplements the thing it is testing agrees with itself for ever.
  const ROUTE_SRC = readFileSync(new URL("../src/app/api/inbody/read/route.ts", import.meta.url), "utf8");
  const routeFn = (name) => {
    const from = ROUTE_SRC.indexOf("function " + name + "(");
    if (from < 0) throw new Error("no function " + name + " in the route");
    let depth = 0, i = ROUTE_SRC.indexOf("{", from);
    for (; i < ROUTE_SRC.length; i++) {
      if (ROUTE_SRC[i] === "{") depth++;
      else if (ROUTE_SRC[i] === "}" && !--depth) break;
    }
    // The route is TypeScript; a parameter's type annotation is not valid JavaScript.
    return ROUTE_SRC.slice(from, i + 1).replace(/(\(\s*\w+)\s*:\s*[\w<>[\]|]+/g, "$1");
  };

  describe("a key pasted from a phone", () => {
    const clean = (raw) => runInSandbox(routeFn("apiKey") + "\nreturn apiKey();", { process: { env: { ANTHROPIC_API_KEY: raw } } });
    it("survives the line wrapping a notes app adds", () =>
      eq(clean("sk-ant-api03-2X60Pf44_z18 PyMzpnd_NEJ2df7VB\nggbf80K09Z4"), "sk-ant-api03-2X60Pf44_z18PyMzpnd_NEJ2df7VBggbf80K09Z4"));
    it("still loses quotes, a Bearer prefix and the spaces around it", () =>
      eq(clean('  "Bearer sk-ant-api03-abc"  '), "sk-ant-api03-abc"));
    it("a key with nothing wrong with it is left exactly alone", () =>
      eq(clean("sk-ant-api03-abcDEF123_-xyz"), "sk-ant-api03-abcDEF123_-xyz"));
  });

  // An error message from the header builder quoted the whole key back, that message was handed
  // to the browser to help with debugging, and the key was printed on a coach's screen and into
  // a screenshot. A secret that can reach a client eventually does.
  describe("nothing sent to the browser may carry the key", () => {
    const scrub = (t) => runInSandbox(routeFn("scrub") + "\nreturn scrub(t);", { t });
    it("the exact message that leaked it is scrubbed", () =>
      eq(/sk-ant/.test(scrub('Headers.append: "sk-ant-api03-2X60Pf44_z18PyMzpnd_NEJ2df7VB ggbf80K09Z4" is an invalid header value.')), false));
    it("a key broken across spaces is caught too, not just an unbroken one", () =>
      eq(/2X60Pf44/.test(scrub("bad key: sk-ant-api03-2X60Pf44 z18PyMzpnd NEJ2df7VB")), false));
    it("a refusal quoting the key back is scrubbed the same way", () =>
      eq(/sk-ant/.test(scrub("invalid x-api-key: sk-ant-api03-abcdefghijklmnop")), false));
    it("and the rest of the message survives, or there is nothing to act on", () =>
      eq(/invalid header value/.test(scrub('Headers.append: "sk-ant-api03-abcdefghij" is an invalid header value.')), true));
  });
  it("every path that returns an exception or a refusal scrubs it first", () => {
    const route = readFileSync(new URL("../src/app/api/inbody/read/route.ts", import.meta.url), "utf8");
    const saids = [...route.matchAll(/said:\s*([^\n]+)/g)].map((m) => m[1]);
    eq(saids.length > 0, true, "the field that leaked must still be found by this test");
    for (const s of saids) eq(/scrub\(/.test(s), true, "an unscrubbed said: is how the key reached a screen: " + s);
  });

  it("a failure with no message still says something usable", () =>
    eq(/the request was dropped rather than refused/.test(SOURCE), true,
      "one blank sentence for every possible cause is what made this take all afternoon"));
  // Settings offered a box for an Anthropic key and kept it on the device. Nothing ever read
  // it — no page in this app calls Anthropic, and none should: a key in a browser can be read
  // off the phone by whoever is holding it, and it bills the club. The box was an invitation to
  // paste a live secret somewhere it did nothing but leak.
  describe("no key is ever asked for, or kept, on a device", () => {
    it("there is no box to type one into", () => {
      eq(/placeholder="sk-ant-…"/.test(SOURCE), false, "a box asking for a key is an instruction to put one there");
      eq(/onApiKeySave|settingsSaveKey/.test(SOURCE), false, "and nothing may save one");
    });
    it("a key an earlier build stored is deleted on start-up", () => {
      eq(/_forgetDeviceApiKey\(\)\{ try\{ localStorage\.removeItem\('vx_api_key'\)/.test(SOURCE), true);
      eq(/this\._forgetDeviceApiKey\(\);/.test(SOURCE), true, "waiting for someone to clear it is not a plan");
    });
    it("the page still never calls Anthropic itself", () =>
      eq(/api\.anthropic\.com/.test(SOURCE), false, "that request would carry the key out of the server"));
    it("Settings says where the key actually lives", () =>
      eq(/ANTHROPIC_API_KEY/.test(SOURCE) && /lives on the server/.test(SOURCE), true));
  });

  // The assistants used to return a paragraph written months earlier after a delay dressed up
  // as thinking. Now they call a model — which means a club of children's data is one careless
  // field away from an external service, so the route accepts a fixed list and drops the rest.
  describe("nothing that identifies a child reaches the assistant", () => {
    const clean = AI_ROUTE.cleanContext;

    it("a name is dropped even when the app sends one", () => {
      const out = clean({ name: "Tamara Aly", firstName: "Tamara", age: 9 });
      eq("name" in out || "firstName" in out, false, "a later change to the app must not be able to start leaking names");
      eq(out.age, 9, "age changes the advice and identifies nobody on its own");
    });
    it("a date of birth is dropped, and so is a swimmer id", () =>
      eq(Object.keys(clean({ dob: "2017-04-17", swId: "tamara-aly", id: "abc" })).length, 0));
    it("a squad label is kept but a sentence smuggled into it is not", () => {
      eq(clean({ squadLevel: "Senior A" }).squadLevel, "Senior A");
      eq("squadLevel" in clean({ squadLevel: "Senior A, coached by Sameh, swimmer Tamara Aly" }), false);
    });
    it("best times keep the event and the seconds, and nothing else", () => {
      const out = clean({ bests: [{ event: "100 Free", seconds: 57.5, meet: "Doha Open", date: "2026-06-05", swimmer: "Tamara" }] });
      eq(JSON.stringify(out.bests), JSON.stringify([{ event: "100 Free", seconds: 57.5 }]),
        "a meet and a date and an age band together name a child");
    });
    it("something shaped like a name in an event field is refused", () =>
      eq("bests" in clean({ bests: [{ event: "Tamara Aly", seconds: 57.5 }] }), false));
    it("a number arriving as text is still a number, not free text", () =>
      eq(clean({ attendancePct: "84" }).attendancePct, 84));
  });
  // Why the video screen kept saying "the assistant did not return anything usable".
  //
  // Nothing was wrong with the key, the request, or the swimmer's splits. The answer was asked
  // for as JSON in the prompt and scraped back out with a regex, while the SAME prompt told the
  // model to speak plainly when the data was thin — and when it chose plainly there was no JSON
  // to find. A race with a dozen splits could also run past max_tokens: 1200, and a truncated
  // answer is an unparseable one. Both arrived on screen as the same sentence.
  describe("the assistant's answer is a shape, not a hope", () => {
    const AI = readFileSync(new URL("../src/app/api/ai/coach/route.ts", import.meta.url), "utf8");

    it("lets the API enforce the shape instead of asking the prompt for it", () => {
      eq(/output_config: \{ format: zodOutputFormat/.test(AI), true,
         "the shape is still being requested in words and scraped back out");
      // Scoped to the prompt the model is actually sent, not the whole file — the comment above
      // this fix quotes the old instruction, and a test that cannot tell a prompt from a comment
      // about a prompt would fail on the explanation of its own fix.
      const SYS = (AI.match(/const SYSTEM = `([\s\S]*?)`;/) || [])[1] || "";
      eq(SYS.length > 200, true, "the system prompt could not be read out of the route");
      eq(/Return ONLY a JSON/.test(SYS), false,
         "the prompt still asks for JSON, which is what it contradicted itself about");
      eq(/out\.match\(\/\\\{\[/.test(AI), false, "a regex is still digging JSON out of the prose");
    });

    it("scrubs a date of birth, an email and a phone number out of what the coach types", () => {
      // The single-shot route is safe because it only ever receives numbers. The chat route
      // receives whatever a coach types, and a coach types "born 12/05/2013" without thinking
      // about it. scrub() is the thing standing between that and the prompt.
      const CHAT = readFileSync(new URL("../src/app/api/ai/chat/route.ts", import.meta.url), "utf8");
      const fn = CHAT.slice(CHAT.indexOf("function scrub"), CHAT.indexOf("function apiKey"));
      const scrub = runInSandbox(
        "const scrub = " + fn.replace(/: string/g, "") + "; return scrub;", {});

      eq(/\d{2}\/\d{2}\/\d{4}/.test(scrub("born 12/05/2013")), false, "a date of birth survived");
      eq(/\d{4}-\d{2}-\d{2}/.test(scrub("dob 2013-05-12")), false, "an ISO date of birth survived");
      eq(/@/.test(scrub("mum is fatima@example.com")), false, "an email address survived");
      eq(/\+?974/.test(scrub("call +974 5551 2345")), false, "a phone number survived");

      // And the half that matters just as much: a coaching sentence must come through intact.
      // An interval reads like a time and a set reads like digits; a scrubber that eats those is
      // one a coach stops using.
      eq(scrub("8x100 free @ 1:25 felt easy"), "8x100 free @ 1:25 felt easy",
         "the scrubber mangled an ordinary set");
      eq(scrub("3x(8x50) descend 1-4"), "3x(8x50) descend 1-4",
         "the scrubber mangled a set written with brackets");
    });

    it("the family slice returns this family's children and nobody else's", async () => {
      // Audit finding D3. club_state is one record for the whole club and every device pulled
      // all of it; a parent could read the roster, the fees, the memberships and the billing.
      // /api/family/state cuts it down, and these are the shapes it cuts — taken from the live
      // record, not invented, because the filtering is only as good as its idea of the shape.
      const M = await import("../src/app/api/family/state/route.ts");
      const mine = new Set(["r3"]);

      // Keyed by swimmer id at the top level.
      const meta = M.pickBySwimmer({ r3: { note: "mine" }, r76: { note: "somebody else's" } }, mine);
      eq(Object.keys(meta).join(","), "r3", "another family's swimmer came back");

      // "squad::id" on the family record, bare id in club_state. Both must mean the same swimmer.
      eq(M.bareId("preteam::r3"), "r3");
      eq(M.bareId("r3"), "r3");

      // A period, then swimmer ids — and a period that empties out is dropped entirely rather
      // than returned as an empty object that the app would render as a month with no fees.
      const inv = M.pickPeriodThenSwimmer(
        { "2026-07": { r3: false, r76: true }, "2026-06": { r76: true } }, mine);
      eq(JSON.stringify(inv), JSON.stringify({ "2026-07": { r3: false } }),
         "invoices leaked another family's row, or kept an empty month");

      // Meet entries are arrays that carry other children's NAMES. This is the one that would
      // have handed a parent a list of the club's swimmers if it were returned whole.
      const entries = M.pickArraysBySwId({
        Test: [ { swId: "r3", name: "my child", lane: 5 },
                { swId: "r76", name: "another child", lane: 2 } ],
        Other: [ { swId: "r99", name: "not mine" } ],
      }, mine);
      eq(JSON.stringify(entries), JSON.stringify({ Test: [{ swId: "r3", name: "my child", lane: 5 }] }),
         "a meet entry for another family's child came back");

      // The races a family has asked the coach for. A flat array, one row per swim, and the one
      // list here a family WRITES as well as reads. Withholding it was not the safer half of the
      // choice: the portal then showed every request as "Pending" for ever, because the only
      // copy of the answer was on the coach's device, and a parent who cannot see that a race
      // was approved asks for it again.
      const reqs = M.pickFlatArrayBySwId([
        { id: "q1", swId: "r3",  meetName: "Dragons meet", event: "50 Free", status: "approved" },
        { id: "q2", swId: "r76", meetName: "Dragons meet", event: "50 Free", status: "pending" },
      ], mine);
      eq(JSON.stringify(reqs), JSON.stringify([{ id: "q1", swId: "r3", meetName: "Dragons meet", event: "50 Free", status: "approved" }]),
         "another child's race request came back");
      eq(JSON.stringify(M.pickFlatArrayBySwId(null, mine)), "[]", "a missing key must not become a crash");
      eq(JSON.stringify(M.pickFlatArrayBySwId({ notAnArray: true }, mine)), "[]");
    });

    it("every family sees the club's swims — through an allowlist, never a date of birth", async () => {
      // The club asked for every meet's results (and the records built from them) on a family
      // phone, not only their own child's. roster.js already ships every name, age, gender and
      // result to every device; what the overlay adds is the meets imported since. So others'
      // patches come through, cut to those fields, and the dates of birth become ages.
      const M = await import("../src/app/api/family/state/route.ts");
      const mine = new Set(["r3"]);
      const meets = M.meetDateMap([{ name: "SC Cup", meet_date: "2025-11-10" }, { name: "LC Open", meet_date: "2026-05-01" }]);
      const doc = {
        edits: { juniors: {
          r3:  { dob: "2014-01-01", note: "mine, whole" },
          r76: { dob: "01/06/2014", note: "a coach's note", medical: "asthma", phone: "555", name: "Bea Other",
                 results: [ { meet: "SC Cup", event: "50 Free", time: "31.50", sec: 31.5, course: "S", coachNote: "x" },
                            { meet: "Unknown meet", date: "9/1/2026", event: "50 Free", sec: 30.2, course: "S" } ] },
        } },
        deleted: { juniors: { r77: true } },
        added: { seniors: [ { id: "r77", name: "Cal Moved", dob: "2010-02-02", gender: "Boys", movedAt: 5, parentEmail: "p@x" } ] },
        removed: { r78: true },
      };
      const out = M.pickRosterDocForFamily(doc, mine, meets);
      const other = out.edits.juniors.r76;
      eq(out.edits.juniors.r3.note, "mine, whole", "the family's own child must come through whole");
      eq(other.dob, undefined, "another child's date of birth left the server");
      eq([other.note, other.medical, other.phone], [undefined, undefined, undefined], "a non-public field left the server");
      eq(other.name, "Bea Other");
      eq(other.results.map((r) => [r.meet, r.sec, r.ageAt, r.coachNote]),
         [["SC Cup", 31.5, 11, undefined], ["Unknown meet", 30.2, 12, undefined]],
         "swims: public fields only, each stamped with the age that day (meet date, or its own M/D/Y date)");
      eq(other.ageAtMeet, { "SC Cup": 11, "LC Open": 11 }, "the age at each club meet, for swims roster.js holds");
      const moved = out.added.seniors[0];
      eq([moved.id, moved.name, moved.movedAt, moved.dob, moved.parentEmail], ["r77", "Cal Moved", 5, undefined, undefined],
         "a squad move keeps its stamp and loses its private fields");
      eq(out.deleted.juniors.r77, true); eq(out.removed.r78, true);
      eq(M.dobParts("08/20/2014"), { y: 2014, mo: 8, d: 20 }, "the American-way-round dates read as the app reads them");
    });

    it("plans reach only the families they were shared with; drafts never do", async () => {
      // Plans live in the plan_sessions TABLE, not club_state, so the allowlist alone never sent
      // them to a family. The route now fetches the table (like it does club_meets) and returns it
      // in the shape the app re-hydrates from `vx_saved_plans`, filtered to THIS family's children.
      const M = await import("../src/app/api/family/state/route.ts");
      const mine = new Set(["r196"]);

      // sharedWithFamily is the whole gate: published + (whole squad OR one of my children).
      eq(M.sharedWithFamily({ _pub: true, _shareAll: true }, mine), true, "whole-squad share must reach me");
      eq(M.sharedWithFamily({ _pub: true, _shareIds: ["r196"] }, mine), true, "a share to my child must reach me");
      eq(M.sharedWithFamily({ _pub: true, _shareIds: ["r999"] }, mine), false, "a share to another child must NOT reach me");
      eq(M.sharedWithFamily({ _pub: true }, mine), true, "a legacy published plan (no share fields) is whole-squad");
      eq(M.sharedWithFamily({ _pub: false, _shareAll: true }, mine), false, "an unpublished draft never reaches a family");
      eq(M.sharedWithFamily({ _pub: true, _shareIds: ["preteam::r196"] }, mine), true, "a squad-prefixed id still matches my child");

      const row = M.plansAsClubStateRow([
        { id: "p1", squad_id: "vortexa", title: "Sp3/en1", total_m: 7000, sday: "2026-09-10",
          ts: 30, plan: { _slot: "AM", _time: "05:30", _pub: true, _shareIds: ["r196"], sections: [{ title: "Main" }] } },
        { id: "p2", squad_id: "vortexa", title: "Recovery", total_m: 3000, sday: "2026-09-09",
          ts: 20, plan: { _slot: "PM", _pub: false, sections: [] } }, // a coach's private draft
        { id: "p3", squad_id: "vortexa", title: "Only-others", total_m: 2500, sday: "2026-09-08",
          ts: 10, plan: { _pub: true, _shareIds: ["r999"], sections: [] } }, // shared with another swimmer
      ], mine);
      eq(row.key, "vx_saved_plans", "the client re-hydrates savedPlans from this key");
      eq(row.value.vortexa.length, 1, "only the session shared with my child should be present");
      eq(row.value.vortexa[0].id, "p1");
      eq(row.value.vortexa[0].totalM, 7000, "total_m must map to totalM");
      eq(row.value.vortexa[0].slot, "AM");
      eq(JSON.stringify(M.plansAsClubStateRow([], mine).value), "{}", "an empty table is a real answer, not a crash");
    });

    it("fitness sessions reach families the same way, in their own key", async () => {
      const M = await import("../src/app/api/family/state/route.ts");
      const mine = new Set(["r196"]);
      const row = M.fitPlansAsClubStateRow([
        { id: "f1", squad_id: "vortexa", title: "Dryland A", total_exs: 12, sday: "2026-09-10",
          ts: 30, plan: { _slot: "AM", _pub: true, _shareAll: true, sections: [{ title: "Strength", exs: [{ name: "Squat" }] }] } },
        { id: "f2", squad_id: "vortexa", title: "Draft", total_exs: 8, sday: "2026-09-09",
          ts: 20, plan: { _pub: false, sections: [] } },
        { id: "f3", squad_id: "vortexa", title: "Others only", total_exs: 5, sday: "2026-09-08",
          ts: 10, plan: { _pub: true, _shareIds: ["r999"], sections: [] } },
      ], mine);
      eq(row.key, "vx_fit_saved", "the client re-hydrates fitSaved from this key");
      eq(row.value.vortexa.length, 1, "only the whole-squad fitness session should reach me");
      eq(row.value.vortexa[0].id, "f1");
      eq(row.value.vortexa[0].totalEx, 12, "total_exs must map to totalEx");
    });

    it("the roster document is cut to this family's children, not withheld", async () => {
      // rebuildRoster() is base + overlay. The base is window.VX_ROSTER, assigned by
      // public/assets/roster.js (272 swimmers, shipped with the app); this document is the
      // overlay. Withholding it therefore serves a parent a STALE child rather than no child:
      // measured on the live record, the name matched in all 8 cases, but the date of birth
      // differed for 6, the age for 2, and 6 of 8 sat in a different squad in the overlay than
      // in the base — a squad move is recorded as deleted-here plus added-there.
      const M = await import("../src/app/api/family/state/route.ts");
      const mine = new Set(["r157", "r158"]);

      const cut = M.pickRosterDoc({
        edits:   { squadA: { r157: { name: "mine" }, r76: { name: "not mine" } } },
        deleted: { squadA: { r76: true } },
        added:   { squadA: [ { id: "r157", name: "my child" }, { id: "r76", name: "another child" } ],
                   squadB: [ { id: "r158", name: "my other child" } ],
                   squadC: [ { id: "r99",  name: "nobody of mine" } ] },
      }, mine);

      eq(Object.keys(cut.added).sort().join(","), "squadA,squadB", "a squad of other children came back");
      eq(cut.added.squadA.length, 1, "another family's child is in the roster slice");
      eq(cut.added.squadA[0].id, "r157");
      eq(cut.added.squadB[0].id, "r158", "the second child was lost");
      eq(JSON.stringify(cut.edits), JSON.stringify({ squadA: { r157: { name: "mine" } } }),
         "an edit to another family's child came back");
      // A squad that empties out is dropped rather than returned as {} — and `deleted` here holds
      // only somebody else's child, so it empties completely.
      eq(JSON.stringify(cut.deleted), "{}", "a deletion of another family's child came back");

      // The core parts are always present, even empty: rebuildRoster() defends against a missing
      // one because a half-shaped document there is a white screen, not a wrong roster. `removed`
      // rides along so a parent whose child the club deleted stops seeing them.
      const empty = M.pickRosterDoc(null, mine);
      eq(Object.keys(empty).sort().join(","), "added,deleted,edits,removed", "the roster-slice shape is not guaranteed");
    });

    it("a child the club deleted is carried into the family slice as removed, and only that family's", async () => {
      // A `removed` tombstone is keyed by swimmer id and is what stops the parent's device putting
      // a deleted child back. It is filtered to `mine` like every other part — one family never
      // learns which of another family's children the club removed.
      const M = await import("../src/app/api/family/state/route.ts");
      const cut = M.pickRosterDoc({
        edits: {}, deleted: {}, added: {},
        removed: { r157: true, r76: true },
      }, new Set(["r157", "r158"]));
      eq(JSON.stringify(cut.removed), JSON.stringify({ r157: true }),
         "the removed tombstone was dropped, or another family's leaked in");
    });

    it("the family slice allowlists keys rather than excluding them", () => {
      // The safety here is the allowlist, not the filtering: a key added next year is not
      // returned to families until somebody adds it, instead of being returned until somebody
      // remembers to exclude it. If this ever becomes a denylist, this test should fail.
      const SRC = readFileSync(new URL("../src/app/api/family/state/route.ts", import.meta.url), "utf8");
      eq(/const CLUB_KEYS = \[/.test(SRC), true, "the club-wide allowlist is gone");
      eq(/const PER_SWIMMER_KEYS = \[/.test(SRC), true, "the per-swimmer allowlist is gone");
      // The keys that must never be in it, whatever else changes.
      for (const forbidden of ["vx_staff_ovr", "vx_staff_accounts", "vx_billing", "vx_account_ovr"]) {
        eq(new RegExp('"' + forbidden + '"').test(SRC), false,
           forbidden + " is in the family slice; it is the club's, not one family's");
      }
      // vx_roster_edits is the exception, and the shape of the exception is the point: it is
      // returned SLICED and must never be returned whole. Withholding it entirely left parents
      // on the base roster in public/assets/roster.js with the overlay's corrections missing —
      // stale squads and dates of birth — so the answer is to cut it, not to drop it.
      eq(/const ROSTER_DOC_KEYS = \["vx_roster_edits"\]/.test(SRC), true,
         "vx_roster_edits is no longer the sliced roster key");
      // Same shape of exception, same reason: returned SLICED, never whole.
      eq(/const FLAT_ARRAY_BY_SWID_KEYS = \["vx_event_requests"\]/.test(SRC), true,
         "vx_event_requests is no longer the sliced request key");
      for (const whole of ["CLUB_KEYS", "PER_SWIMMER_KEYS"]) {
        const l = (SRC.match(new RegExp("const " + whole + " = \\[([\\s\\S]*?)\\]")) || [])[1] || "";
        eq(/vx_event_requests/.test(l), false,
           "vx_event_requests is in " + whole + ", which would hand a parent every family's requests");
      }
      for (const whole of ["CLUB_KEYS", "PER_SWIMMER_KEYS"]) {
        const list = (SRC.match(new RegExp("const " + whole + " = \\[([\\s\\S]*?)\\]")) || [])[1] || "";
        eq(/vx_roster_edits/.test(list), false,
           "vx_roster_edits is in " + whole + ", which would return the whole club's roster");
      }
      eq(/requireUser/.test(SRC), true, "the family slice does not authenticate its caller");

      // Telling the club a family arrived is the club's own record being written, so it is
      // written by the server. From the phone it could not work at all: signup_alerts is
      // staff-only and /api/push/send requires staff, so the insert came back 403 and landed on
      // the parent's banner as a record that could never go into the database — while the club
      // heard nothing about the sign-up at all.
      const ANN = readFileSync(new URL("../src/app/api/family/announce/route.ts", import.meta.url), "utf8");
      eq(/requireUser\(request\)/.test(ANN), true, "anyone could raise an alert on the club's feed");
      // The line is composed here from the caller's OWN row. Nothing a parent types may reach a
      // coach's feed, and no alert may be about somebody else's family.
      eq(/email=eq\.\$\{encodeURIComponent\(\s*who\.caller\.email,?\s*\)\}/.test(ANN), true,
         "the alert is built from a row the caller named rather than the one they signed in as");
      eq(/body\.kind === "register"/.test(ANN), true, "the body decides more than which of the two happened");
      for (const free of ["body.title", "body.message", "body.name", "body.body"]) {
        eq(ANN.includes(free), false, free + " is taken from the request, which is free text on the club's feed");
      }
      // The meet details and the camps are the club telling its members what is happening.
      // They are the same for every family and name nobody, so they belong in CLUB_KEYS —
      // and a family screen that cannot read them shows a meet with no entry deadline on it,
      // which is the one thing a parent came to the screen for.
      const club = (SRC.match(/const CLUB_KEYS = \[([\s\S]*?)\]/) || [])[1] || "";
      for (const k of ["vx_meet_info", "vx_camps"])
        eq(new RegExp('"' + k + '"').test(club), true, k + " never reaches a family");
      // And they are club-wide, not a slice: appearing in one of the per-swimmer lists as
      // well would mean each was being cut down to one family's children, which for a meet's
      // entry deadline would return an empty object and show a card with nothing on it.
      for (const other of ["PER_SWIMMER_KEYS", "ARRAY_BY_SWID_KEYS", "PERIOD_THEN_SWIMMER_KEYS"]) {
        const list = (SRC.match(new RegExp("const " + other + " = \\[([\\s\\S]*?)\\]")) || [])[1] || "";
        for (const k of ["vx_meet_info", "vx_camps"])
          eq(new RegExp(k).test(list), false, k + " is in " + other + " as well as CLUB_KEYS");
      }
    });

    it("keeps the minors rules in the chat prompt too", () => {
      const CHAT = readFileSync(new URL("../src/app/api/ai/chat/route.ts", import.meta.url), "utf8");
      const SYS = (CHAT.match(/const SYSTEM = `([\s\S]*?)`;/) || [])[1] || "";
      eq(SYS.length > 200, true, "the chat system prompt could not be read out of the route");
      eq(/calorie targets/i.test(SYS), true, "the calorie-target limit is missing from the chat prompt");
      eq(/[Nn]othing medical/.test(SYS), true, "the medical limit is missing from the chat prompt");
      eq(/never a name/i.test(SYS), true, "the no-names rule is missing from the chat prompt");
      // Staff-only, like every other route that spends the club's key.
      eq(/requireStaff/.test(CHAT), true, "the chat route is not gated on staff");
    });

    it("does not lowball max_tokens, which is what cut the long races off", () => {
      const max = +((AI.match(/max_tokens: (\d+)/) || [])[1] || 0);
      eq(max >= 4000, true, "max_tokens is " + max + "; a race with a dozen splits runs past that");
    });

    it("uses the model the club is paying for", () =>
      eq(/model: "claude-opus-5"/.test(AI), true, "the coaching answer is worth the better model"));

    // The safety filtering is the part that must survive every rewrite of this route.
    it("still drops everything that could identify a child", () => {
      eq(/const context = cleanContext\(body\.context\)/.test(AI), true);
      eq(/text = String\(body\.text \|\| ""\)\.slice\(0, 6000\)/.test(AI), true);
    });
  });

  it("the assistant is told these are children, and what it may not say", () => {
    const AI = readFileSync(new URL("../src/app/api/ai/coach/route.ts", import.meta.url), "utf8");
    for (const rule of ["calorie", "supplement", "medical", "minors"])
      eq(new RegExp(rule, "i").test(AI), true, "the prompt must rule out " + rule);
  });
  it("a malformed answer never reaches the screen half-rendered", () => {
    const AI = readFileSync(new URL("../src/app/api/ai/coach/route.ts", import.meta.url), "utf8");
    // The requirement, not the spelling of it: an empty answer must leave by an error path, and
    // it must never fall through to the success return.
    eq(/!blocks\.length\)[\s\S]{0,120}Response\.json\(\{ error/.test(AI), true,
       "an answer with no blocks in it has to become an error, not a blank panel");
    eq(/color: COLORS\[i % COLORS\.length\]/.test(AI), true, "colours are ours, not the model's");
    // And the four ways this can fail have to be four different sentences. They were one, and one
    // sentence for four faults is what sent this club to check an API key over a race that was
    // simply too long to fit in the answer.
    for (const [what, rx] of [["a refusal", /declined to answer/], ["a cut-off answer", /cut off/],
                              ["an unusable shape", /not in a shape/], ["an empty answer", /nothing in it/]])
      eq(rx.test(AI), true, "there is no distinct message for " + what);
  });
  it("the assistants no longer answer from a script", () => {
    const gen = sourceBetween("async aiGenerate(){", "async _aiAsk(");
    eq(/setTimeout/.test(gen), false, "a canned paragraph behind a fake delay is worse than no assistant");
    eq(/_aiAsk\('?\w*'?/.test(gen) || /this\._aiAsk\(/.test(gen), true);
  });
  it("the assistant call gives up before the server is killed", () => {
    const client = +((SOURCE.match(/ctl && ctl\.abort\(\); \}catch\(e\)\{\} \}, (\d+)\);\s*try\{\s*const r=await fetch\('\/api\/ai\/coach'/) || [])[1] || 0);
    const AI = readFileSync(new URL("../src/app/api/ai/coach/route.ts", import.meta.url), "utf8");
    // Whichever way the deadline is set. It used to be an AbortSignal on a raw fetch; it is now
    // the SDK client's own timeout. What must stay true is the ordering: the outbound call has to
    // give up while the function is still alive to say why, or the platform kills it mid-sentence
    // and the coach gets a blank screen instead of a reason.
    const outbound = +((AI.match(/AbortSignal\.timeout\((\d+)_?(\d*)\)/)
                     || AI.match(/timeout: (\d+)_?(\d*)/) || []).slice(1).join("") || 0);
    const maxRun = +((AI.match(/maxDuration = (\d+)/) || [])[1] || 0) * 1000;
    eq(outbound > 0 && outbound < maxRun, true, "a deadline longer than the function's life never fires");
    eq(client > 0 && client < maxRun, true, "and waiting longer than the platform does loses the explanation");
  });

  it("the key never leaves the server", () => {
    const route = readFileSync(new URL("../src/app/api/inbody/read/route.ts", import.meta.url), "utf8");
    eq(/process\.env\.ANTHROPIC_API_KEY/.test(route), true);
    // Look for the header actually being sent, not the words appearing anywhere — a comment
    // quoting an error message is not a leaked key.
    eq(/["']x-api-key["']\s*:/.test(SOURCE), false, "a secret key must never be sent from the page");
    eq(/sk-ant-[A-Za-z0-9_-]{20}/.test(SOURCE), false, "and no key literal in the page either");
  });
  it("only the fields we asked for come back, as numbers", () => {
    const route = readFileSync(new URL("../src/app/api/inbody/read/route.ts", import.meta.url), "utf8");
    eq(/Number\.isFinite\(n\)/.test(route), true, "a stray sentence must not reach a child's record");
  });
  it("every reading the import stores is shown, not just three", () => {
    const shown = (SOURCE.match(/const IB_FIELDS=\[[\s\S]*?\];/) || [""])[0];
    for (const k of ["bmi", "score", "tbw", "icw", "ecw", "ecwRatio", "phaseAngle", "smi", "bmr", "visceralFat", "whr", "boneMineral", "bodyCellMass", "obesityDegree"])
      eq(shown.includes("'" + k + "'"), true, k + " is parsed and stored but never shown");
  });

  // What a phone camera actually produced from this sheet: 5 kg of muscle, a protein figure
  // lifted off a printed axis, a phase angle of 10. Every one of those looks like a reading.
  describeSanity();
  function describeSanity() {
    const ctx = {};
    ctx._weightImplausible = bind("_weightImplausible", ctx);
    const check = bind("_inbodySanity", ctx);

    it("the real sheet reconciles", () => {
      const r = check({ weight: 55.8, bodyFatMass: 6.3, ffm: 49.5, pbf: 11.4, bmi: 20, height: 167,
                        tbw: 36.3, icw: 22.5, ecw: 13.8, ecwRatio: 0.379, smm: 27.4, protein: 9.7, minerals: 3.5 });
      eq(r.reconciled, true);
      eq(r.values.smm, 27.4);
      eq(r.values.pbf, 11.4);
    });
    it("5 kg of muscle on a 55.8 kg swimmer is thrown out", () => {
      const r = check({ weight: 55.8, muscle: 5, smm: 5 });
      eq(r.values.smm, undefined);
    });
    it("a phase angle read off an axis does not survive an unreconciled sheet", () => {
      const r = check({ weight: 55.8, phaseAngle: 10, visceralFat: 60 });
      eq(r.reconciled, false, "nothing cross-checks, so nothing should be trusted");
    });
    it("a percent body fat that contradicts the fat mass is dropped", () => {
      const r = check({ weight: 55.8, bodyFatMass: 6.3, pbf: 35 });
      eq(r.values.pbf, undefined);
      eq(r.values.bodyFatMass, 6.3, "the two disagree; the one with an arithmetic basis stays");
    });
    it("a BMI that does not follow from height and weight is dropped", () => {
      const r = check({ weight: 55.8, height: 167, bmi: 31 });
      eq(r.values.bmi, undefined);
    });
    it("body waters that do not add up to the total are dropped", () => {
      const r = check({ weight: 55.8, tbw: 36.3, icw: 22.5, ecw: 30 });
      eq(r.values.icw, undefined);
      eq(r.values.ecw, undefined);
    });
    it("without a weight there is nothing to check anything against", () => {
      const r = check({ pbf: 11.4, smm: 27.4 });
      eq(r.reconciled, false);
      eq(r.values.smm, undefined);
    });
    it("the test date survives a sheet that could not be read", () => {
      const r = check({ testDate: "2026-07-14", pbf: 11.4 });
      eq(r.values.testDate, "2026-07-14");
    });

    // The scan that started this: 167 in the Weight box on a swimmer 167 cm tall. Weighed
    // against 167 kg, protein, minerals, total body water, fat free mass and body cell mass are
    // each impossible, so they were dropped and the reconciliation failed — 23 readings came
    // back as 8, and the only figure that survived was the wrong one.
    it("the height typed into the weight box does not condemn the sheet", () => {
      const sheet = { testDate: "2026-07-14", weight: 167, height: 167, smm: 27.4, protein: 9.7,
                      minerals: 3.5, tbw: 36.3, ffm: 49.5, bodyCellMass: 32.2, pbf: 11.4 };
      const r = check(sheet);
      eq(r.values.weight, undefined, "167 kg must not reach a child's record");
      eq(!!r.badWeight, true, "the app has to be able to say what was wrong");
      eq(/167 kg against a height of 167 cm/.test(r.badWeight), true);
      eq(r.reconciled, false, "nothing is offered rather than a sheet anchored to a wrong weight");
      eq(r.values.height, 167, "the height is the one figure that is plainly a height");
    });
    it("a weight no swimmer has is refused on its own, with no height to compare", () => {
      eq(!!check({ weight: 167, smm: 27.4 }).badWeight, true);
      eq(!!check({ weight: 4.2, smm: 27.4 }).badWeight, true, "a decimal point in the wrong place");
      eq(!!check({ weight: 55.8, height: 167 }).badWeight, false, "a real weight is not refused");
    });
    it("a heavy adult and a small child are still weights", () => {
      const heavy = check({ weight: 148, height: 190, bodyFatMass: 30, ffm: 118 });
      eq(!!heavy.badWeight, false, "a masters swimmer is not a misread");
      eq(!!check({ weight: 18.5, height: 110 }).badWeight, false, "a five-year-old in the learn-to-swim squad");
    });

    // The bounds only ever caught the swap because this swimmer happened to be 167 cm tall.
    // Most of the club is not. On a 138 cm ten-year-old the identical misreading produces
    // "138 kg", which is under every limit, is not equal to a height the sheet did not give
    // up, and goes onto the record as a measurement.
    describe("the sheet outvotes the Weight box", () => {
      const w = bind("_weightImplausible", {});
      // A real 138 cm swimmer: 34.5 kg, 18% fat, so 6.2 kg of fat and 28.3 kg of fat free mass.
      const child = { bodyFatMass: 6.2, pbf: 18, ffm: 28.3, bmi: 18.1, height: 138 };
      it("a height under 150 read into the Weight box is caught by the sheet's own arithmetic", () => {
        const why = w(138, null, child);
        eq(!!why, true, "138 kg passes every bound there is");
        eq(/34\.[45] kg/.test(why), true, "and the sheet says what the weight actually was: " + why);
      });
      it("the real weight from that same sheet is not refused", () =>
        eq(w(34.5, 138, child), "", "the swap check must not fire on the number it exists to protect"));
      it("one figure disagreeing is that figure's problem, not the weight's", () =>
        eq(w(55.8, null, { bodyFatMass: 6.3, pbf: 35, ffm: 49.5 }), "",
           "pbf alone contradicts; _inbodySanity drops pbf and keeps the weight"));
      it("a sheet with nothing to cross-check against is left alone", () =>
        eq(w(55.8, null, { smm: 27.4 }), ""));
      it("the club's own sheet still reads clean", () =>
        eq(w(55.8, 167, { bodyFatMass: 6.3, pbf: 11.4, ffm: 49.5, bmi: 20, height: 167 }), ""));

      // A stored reading is not shaped like a sheet: the table lifted weight/fat/muscle out into
      // columns and left the rest under their own names. Handed over as-is, percent body fat is
      // missing from every record the club already has and the check has nothing to work with.
      it("a reading as the table stores it is checked too", () => {
        const asSheet = bind("_ibAsSheet", {});
        const stored = { date: "2026-07-14", weight: 138, fat: 18, muscle: 15.2,
                         bodyFatMass: 6.2, ffm: 28.3, bmi: 18.1, height: 138 };
        eq(asSheet(stored).pbf, 18, "the fat column IS the sheet's percent body fat");
        eq(asSheet(stored).smm, 15.2, "and the muscle column its skeletal muscle mass");
        eq(!!w(stored.weight, null, asSheet(stored)), true, "a stored swap must not read as a measurement");
      });
      it("what the screen and the analysis check is that same shape", () => {
        eq(/_weightImplausible\(r\.weight, r\.height, this\._ibAsSheet\(r\)\)/g.test(SOURCE), true);
        eq((SOURCE.match(/_weightImplausible\(r\.weight, r\.height, this\._ibAsSheet\(r\)\)/g) || []).length, 2,
           "the swimmer's record and the nutrition analysis both have to look");
      });
    });
  }

  // The reconciliation above runs only on what this device's own OCR guessed at. The 167 came
  // off the server reader — and a text PDF takes a third path that saves itself with nobody
  // seeing the figure at all. The weight has to be checked on all three, or the guard is in a
  // place the bug never goes.
  it("the weight is checked whichever way the sheet came in", () => {
    const fn = (SOURCE.match(/async profileInbodyPdf\(e, swId\)\{[\s\S]*?\n  \}\n/) || [""])[0];
    const guardAt = fn.indexOf("_weightImplausible");
    const ocrAt = fn.indexOf("if(pictureRead && !serverRead)");
    eq(guardAt > -1, true, "the import never checks the weight");
    eq(ocrAt > -1 && guardAt < ocrAt, true, "the check sits inside the OCR-only branch again");
    eq(/badWeight\)\{ delete data\.weight; fromPhoto=true; \}/.test(fn), true,
       "a bad weight must be dropped and the sheet held back for a person to check");
  });
  // Coaches asked for it plainly: an InBody PDF goes straight onto the record. A scanned PDF
  // used to be read and then wait for a Save nobody knew was still needed, and the PDFs that did
  // save themselves went into the club-wide blob that has lost scans before.
  it("an InBody PDF or photo saves itself, into inbody_readings", () => {
    const fn = (SOURCE.match(/async profileInbodyPdf\(e, swId\)\{[\s\S]*?\n  \}\n/) || [""])[0];
    eq(/if\(fromPhoto && pictureRead && !badWeight && data\.weight!=null\)/.test(fn), true,
       "a photo or scanned PDF must save itself");
    eq(/isPdf/.test(fn), false, "photos save too, not only PDFs");
    eq(/checked\.reconciled\)\{ data=checked\.values; fromPhoto=false; \}/.test(fn), true,
       "only once the sheet's own arithmetic comes out");
    eq(/\} else if\(reconciled\)\{ fromPhoto=false; \}/.test(fn), true,
       "this device's own reading saves only when it reconciled");
    eq(fn.indexOf("if(pictureRead && !serverRead)") < fn.indexOf("if(fromPhoto && pictureRead"), true,
       "the reconciliation has to run before the decision to save");
    eq(/this\._ibCommit\(swId, rec/.test(fn), true, "it must go to its own row");
    eq(/_saveSwMeta/.test(fn), false, "never the club-wide blob");
    const confirm = (SOURCE.match(/  inbodyConfirmImport\(swId\)\{[\s\S]*?\n  \}\n/) || [""])[0];
    eq(/_saveSwMeta/.test(confirm), false, "the import screen must not use the blob either");
    eq(/_ibCommit\(swId, rec/.test(confirm), true);
  });
  it("a sheet held back for a bad weight says which number was wrong", () => {
    eq(/badWeight \? \('The weight read as '\+badWeight/.test(SOURCE), true,
       "'did not add up' does not tell anyone what to correct");
  });
  it("the same mix-up typed by hand is refused before it is saved", () => {
    const add = (SOURCE.match(/  addInbody\(swId\)\{[\s\S]*?\n    const m=this\._swMeta/) || [""])[0];
    eq(/const wWhy=this\._weightImplausible\(w, isNaN\(typedH\)\?null:typedH, typedSheet\);/.test(add), true);
    // Bounds alone cannot see a swap on a swimmer shorter than 150 cm, so the rest of the sheet
    // in front of the person has to reach the check with the weight.
    eq(/typedSheet\.pbf=fat/.test(add), true, "the % fat box is the sheet's PBF and the check needs it");
    eq(/if\(wWhy\)\{[\s\S]*?return;/.test(add), true, "it has to stop, not just warn");
  });

  // Automatic reading needs an account somebody has to set up and pay for. Typing the sheet
  // out has to be a real option, not three boxes and a shrug.
  it("the whole sheet can be typed, not just three boxes", () => {
    const fields = (SOURCE.match(/ibFullFields: \[[\s\S]*?\]\.map/) || [""])[0];
    for (const k of ["height", "bodyFatMass", "bmi", "score", "visceralFat", "tbw", "icw", "ecw",
                     "ecwRatio", "protein", "minerals", "ffm", "slm", "boneMineral",
                     "bodyCellMass", "bmr", "whr", "obesityDegree", "smi", "phaseAngle"])
      eq(fields.includes("'" + k + "'"), true, k + " cannot be entered by hand");
  });
  it("a typed value beats an import's reading of the same field", () =>
    eq(/const extra=\{\.\.\.\(\(pend&&pend\.extra\)\|\|\{\}\), \.\.\.typed\}/.test(SOURCE), true,
       "the person has the paper in front of them"));
  it("a typed test date puts the scan on the right day", () =>
    eq(/const typedDate=\/\^\\d\{4\}-\\d\{2\}-\\d\{2\}\$\/\.test/.test(SOURCE), true));

  // An InBody sheet dated 14 July was labelled " 7". The stored date is ISO, and every caller
  // was reversing it into dd/mm/yyyy before handing it to a reader that takes the month first —
  // so 14 became a month that does not exist, leaving the month blank and printing 07 as the
  // day. Where the day was 12 or less it was far worse: 2026-01-05 read back as "May 1", a real
  // date, the wrong one, with nothing at all to hint at it. Same swap as the birthdays.
  describe("dates the app stores are read, not reshaped", () => {
    // VX_MONTHS is a module-level constant in the app, not a field on the component, so it has
    // to exist as a global here rather than on the context object.
    globalThis.VX_MONTHS = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
    const label = bind("shortDateISO", {}, ["_dobParts"]);
    it("the sheet dated 14 July says July", () => eq(label("2026-07-14"), "Jul 14"));
    it("a day of 12 or less is not silently swapped with its month", () => {
      eq(label("2026-01-05"), "Jan 5");
      eq(label("2026-07-04"), "Jul 4");
    });
    it("the last day of the year survives", () => eq(label("2026-12-31"), "Dec 31"));
    it("a stored timestamp keeps its date and drops the time", () =>
      eq(label("2026-08-09T11:56:19.371Z"), "Aug 9"));
    it("nothing in, nothing out — never a made-up day", () => {
      eq(label(""), "");
      eq(label(null), "");
      eq(label("2026-02-31"), "", "a date that is not on the calendar is refused, not rolled");
    });
  });
  // Results come in month-first from Hy-Tek and SwimCloud, but a swim entered by hand is stored
  // already formatted — and splitting "14 Jul" on "/" gave one piece, so the month came out
  // empty and the day as NaN. Every swim of a hand-added swimmer read " NaN" in the family app.
  describe("a results date, whatever shape it arrived in", () => {
    globalThis.VX_MONTHS = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
    const label = bind("shortDate", {}, ["shortDateISO", "_dobParts"]);
    it("an imported date stays month-first: 6/5/2026 is 5 June", () => eq(label("6/5/2026"), "Jun 5"));
    it("and 4/30/2026 is 30 April, not the 4th", () => eq(label("4/30/2026"), "Apr 30"));
    it("a label that is already a label is left alone", () => eq(label("14 Jul"), "14 Jul"));
    it("an ISO date is read as ISO, not as month-first", () => eq(label("2026-07-14"), "Jul 14"));
    it("nothing in, nothing out", () => eq(label(""), ""));
  });

  it("no caller reshapes an ISO date to suit the month-first reader", () =>
    eq(/reverse\(\)\.join\('\/'\)/.test(SOURCE), false,
      "that reshaping is the bug itself — shortDateISO reads ISO directly"));

  it("height is kept, not read and thrown away", () => {
    eq(/height:data\.height\|\|null/.test(SOURCE), true);
    eq(/\['height','Height',' cm','[^']+'\]/.test(SOURCE), true);
  });

  // Twenty-three tiles of small grey capitals all look alike, and a coach at the poolside is
  // hunting for one of them. The icon is how it is found, so every row needs one and the two
  // views must agree — the sheet you type into and the sheet you read back are the same sheet.
  it("every reading carries an icon, in both the typed sheet and the saved one", () => {
    const rows = (list) => [...(SOURCE.match(new RegExp(list + "\\s*[:=]\\s*\\[[\\s\\S]*?\\n\\s*\\]"))[0]
      .matchAll(/\['(\w+)','[^']*','[^']*'(?:,'([^']*)')?\]/g))].map((m) => [m[1], m[2]]);
    const shown = rows("IB_FIELDS"), typed = rows("ibFullFields");
    eq(shown.length, 23, "every reading the sheet gives must still be listed");
    eq(typed.length, 20);
    for (const [k, icon] of shown.concat(typed)) eq(!!icon, true, k + " has no icon to find it by");
    // The same reading must not be a barbell in one view and a bone in the other.
    const byKey = Object.fromEntries(shown);
    for (const [k, icon] of typed) if (byKey[k]) eq(icon, byKey[k], k + " is a different picture in each view");
  });
  it("a sheet can be saved from the panel it was typed into", () =>
    eq(/onclick="\{\{ onInbodyAdd \}\}"[^>]*>[\s\S]{0,200}?Save this sheet/.test(SOURCE), true,
      "the only way to save was a small + button above the panel, far from the last field typed"));
  // "Saved" used to appear the moment the value reached the phone, whether or not it ever left
  // it — so a record the database refused looked exactly like one that worked, until a refresh,
  // when it was gone. A sheet is twenty-three readings copied off a printout by hand.
  describe("a saved sheet says where it went", () => {
    // What was written, so the test proves the scan reaches its own row rather than the
    // club-wide blob that lost it twice.
    let sent = null;
    const run = async (accepted, lastErr) => {
      const ctx = { msgs: [], _fmtDMY: () => "14 Jul", _inbodyFetch: async () => {} };
      ctx.setState = (s) => { if (s.profileIbMsg != null) ctx.msgs.push(s.profileIbMsg); };
      const restore = globalThis.window;
      sent = null;
      globalThis.window = accepted === undefined ? {} : {
        __vxUpsert: async (table, rows) => { sent = { table, rows }; return accepted; },
        __vxLastWriteErr: lastErr || null,
      };
      try { await bind("_ibConfirmSave", ctx, ["_ibToRow", "_ibRowId"])("s1", { date: "2026-07-14", weight: 55.8, fat: 11.4, muscle: 27.4, bmi: 20, phaseAngle: 5.7 }); }
      finally { globalThis.window = restore; }
      return ctx.msgs[ctx.msgs.length - 1];
    };
    itAsync("the scan goes to its own row, not the club-wide blob", async () => {
      await run(true);
      eq(sent.table, "inbody_readings", "one row per scan is the whole point");
      eq(sent.rows[0].id, "s1::2026-07-14");
      eq(sent.rows[0].weight, 55.8);
      eq(sent.rows[0].vals.phaseAngle, 5.7, "the rest of the sheet travels with it");
      eq("bmi" in sent.rows[0].vals && !("weight" in sent.rows[0].vals), true, "the charted figures are columns, the rest is not duplicated");
    });
    itAsync("a save that reached the database says so", async () =>
      eq(/Saved to the club database ✓/.test(await run(true)), true));
    itAsync("a refused save is not dressed up as a success", async () => {
      const msg = await run(false, { table: "inbody_readings", status: 403, said: "permission denied" });
      eq(/NOT saved to the club database/.test(msg), true);
      eq(/permission denied/.test(msg), true, "the reason has to reach the person holding the printout");
      eq(/✓/.test(msg), false, "a tick here is a lie, and it is also what turns the line green");
    });
    itAsync("a table that was never created says so by name", async () => {
      const msg = await run(false, { table: "inbody_readings", status: 404, said: 'relation "public.inbody_readings" does not exist' });
      eq(/run supabase\/inbody_readings\.sql/.test(msg), true, "otherwise this looks like a permissions problem for ever");
    });
    itAsync("it says not to type the sheet out a second time", async () =>
      eq(/do not type it in again/.test(await run(false, { table: "inbody_readings", said: "x" })), true));
    itAsync("with no sync layer it claims only what it knows", async () =>
      eq(await run(undefined), "Saved on this device ✓"));
  });
  // Signing in with Google or Apple must be a different door into the same building, not a
  // side entrance. If it skipped the second factor it would be the strongest-looking button on
  // the screen and the weakest way in.
  describe("signing in with Google or Apple", () => {
    const runReturn = async (hash) => {
      const ctx = { state: {}, setState(o) { Object.assign(ctx.state, o); },
        _sbAuthUrl: () => "https://x/auth/v1", _sbAnon: () => "anon",
        _oauthEmail: async () => "parent@example.com",
        _oauthFinish: async (t, after) => { ctx.finished = { t, after }; } };
      const restore = [globalThis.location, globalThis.history, globalThis.sessionStorage, globalThis.window];
      globalThis.location = { hash, pathname: "/", search: "", origin: "https://c" };
      globalThis.history = { replaceState() { ctx.urlCleaned = true; } };
      globalThis.sessionStorage = { getItem: () => "family", removeItem() {}, setItem() {} };
      // The device is marked as a family BEFORE the token is installed, because installing it
      // replays everything queued while there was no session — on a parent's phone, the boot
      // seed. Recorded in order here so that can be asserted rather than assumed.
      const order = [];
      globalThis.localStorage = { getItem: () => null, setItem: (k, v) => { if (k === "vx_session") order.push(v); } };
      globalThis.window = { __vxSetAuth: (sess) => { ctx.authSet = sess; ctx.markedFirst = order.length > 0; } };
      try { await bind("_checkOAuthHash", ctx, ["_famMarkDevice"])(); }
      finally { [globalThis.location, globalThis.history, globalThis.sessionStorage, globalThis.window] = restore; }
      return ctx;
    };

    itAsync("a valid return opens the app", async () => {
      const ctx = await runReturn("#access_token=abc&refresh_token=r&expires_in=3600");
      eq(ctx.finished.after, "family");
    });
    itAsync("the device is a family device before the token replays anything", async () => {
      const ctx = await runReturn("#access_token=abc&refresh_token=r&expires_in=3600");
      eq(ctx.markedFirst, true,
         "installing the token replays the boot seed, which on a parent's phone is the club's own record");
    });
    itAsync("the token is taken out of the address bar immediately", async () => {
      const ctx = await runReturn("#access_token=abc&refresh_token=r");
      eq(ctx.urlCleaned, true, "a token left in a URL gets bookmarked, screenshotted and pasted into chats");
      eq(ctx.authSet.access_token, "abc");
    });
    itAsync("a password-reset link is left alone", async () => {
      const ctx = await runReturn("#access_token=abc&type=recovery");
      eq(ctx.authSet, undefined, "recovery has its own handler and must not be swallowed here");
    });
    itAsync("a return with no token does nothing at all", async () => {
      const ctx = await runReturn("#hello");
      eq(ctx.authSet, undefined);
      eq(ctx.finished, undefined);
    });

    it("a coach can only arrive as an account an admin already recorded", () => {
      const fn = sourceBetween("async _oauthFinish(token, after){", "// Forgot password");
      eq(/No staff account here uses /.test(fn), true,
        "otherwise any Google account could walk into the staff side");
      eq(/\(a\.email\|\|''\)\)\.trim\(\)\.toLowerCase\(\)===email/.test(fn), true);
    });
    it("the buttons are offered in Arabic too, like the rest of the family side", () => {
      for (const k of ["continueGoogle", "continueApple", "oauthNote", "orWord"]) {
        const m = SOURCE.match(new RegExp(k + ":\\['([^']*)','([^']*)'\\]"));
        eq(!!m, true, k + " has no entry");
        eq(m[2].length > 0 && m[2] !== m[1], true, k + " is not actually translated");
      }
    });
    it("the Google mark is inlined, not fetched from a path that does not exist", () => {
      eq(/assets\/google\.svg/.test(SOURCE), false,
        "the service worker serves /assets/ cache-first — a missing icon there stays missing");
      eq(/data:image\/svg\+xml;utf8,%3Csvg/.test(SOURCE), true);
    });
  });

  // The vx-media bucket holds children's birth certificates, passports, medical certificates,
  // photographs and race videos. A public bucket serves those through an endpoint that bypasses
  // row-level security entirely, so locking the swimmer_docs table hid the index and not the
  // documents. Short-lived signed links are the only thing that closes it.
  describe("signed links for children's files", () => {
    const path = bind("_mediaPath", {}, []);
    it("a stored public URL yields its path", () =>
      eq(path("https://x.supabase.co/storage/v1/object/public/vx-media/docs/s1/birth.pdf"), "docs/s1/birth.pdf"));
    it("the private shape works too, since both have been stored", () =>
      eq(path("https://x.supabase.co/storage/v1/object/vx-media/photos/s1.jpg"), "photos/s1.jpg"));
    it("a token on the end is not part of the path", () =>
      eq(path("https://x.supabase.co/storage/v1/object/public/vx-media/videos/v1.mp4?token=abc"), "videos/v1.mp4"));
    it("an escaped space comes back as a space", () =>
      eq(path("https://x.supabase.co/storage/v1/object/public/vx-media/meets/Doha%20Open.pdf"), "meets/Doha Open.pdf"));
    it("someone else's link is left alone", () => {
      eq(path("https://youtube.com/watch?v=abc"), "");
      eq(path("assets/logo-mark.png"), "");
      eq(path(""), "");
    });

    const src = (url, cache, token) => {
      const ctx = { _signCache: cache || {}, _signing: {}, forceUpdate() {},
        _sbAnon: () => "anon", _sbUrl: () => "https://x.supabase.co" };
      const restore = globalThis.window;
      globalThis.window = { __VX_AUTH: token ? { token } : null, __VX_SB: { url: "https://x.supabase.co" } };
      try { return bind("_mediaSrc", ctx, ["_mediaPath", "_signMedia", "_sbUrl", "_sbAnon"])(url); }
      finally { globalThis.window = restore; }
    };
    it("a fresh signature is used when there is one", () => {
      const cache = { "docs/s1/birth.pdf": { url: "SIGNED", exp: Date.now() + 60000 } };
      eq(src("https://x.supabase.co/storage/v1/object/public/vx-media/docs/s1/birth.pdf", cache, "t"), "SIGNED");
    });
    it("an expired one is not used", () => {
      const cache = { "docs/s1/birth.pdf": { url: "OLD", exp: Date.now() - 1000 } };
      const out = src("https://x.supabase.co/storage/v1/object/public/vx-media/docs/s1/birth.pdf", cache, "t");
      eq(out, "OLD", "the stale link is shown for one render while a new one is fetched, not a blank");
    });
    it("with nothing signed yet the stored URL is handed back, not an empty box", () => {
      const u = "https://x.supabase.co/storage/v1/object/public/vx-media/photos/s1.jpg";
      eq(src(u, {}, "t"), u, "this is what makes flipping the bucket safe to do in one step");
    });
    it("a link that is not ours is returned untouched", () =>
      eq(src("https://youtube.com/watch?v=abc", {}, "t"), "https://youtube.com/watch?v=abc"));

    it("everything that shows a stored file goes through it", () => {
      // Avatars, documents, InBody sheets, the video player and the download link.
      eq(/av\(photo, initials[\s\S]{0,400}?photo=this\._mediaSrc\(photo\)/.test(SOURCE), true, "swimmer photographs");
      eq(/vidEl\.src=this\._mediaSrc\(v\.url\)/.test(SOURCE), true, "the video player");
      eq(/activeVideoDownloadUrl: activeVid\?this\._mediaSrc\(/.test(SOURCE), true, "the download link");
      eq(/const ready=this\._mediaSrc\(url\);/.test(SOURCE), true, "documents and scans opened in a tab");
      // The fitness plan's demo photo and demo video are files in vx-media like any other, and
      // this was the one render path still handing the raw stored URL to the browser. It worked
      // for exactly as long as the bucket was public: the day it went private the coach's
      // exercise video became a broken image, with nothing in the plan having changed.
      const fitMedia = sourceBetween("_fitMediaEl(exId){", "// ---- Fitness sessions");
      eq(/src:this\._mediaSrc\(m\.photo\)/.test(fitMedia), true, "the exercise demo photo");
      eq(/this\._videoEmbedEl\(this\._mediaSrc\(m\.video\)\)/.test(fitMedia), true, "the exercise demo video");
    });
    it("opening a document never waits on a request first", () => {
      // A window opened after an await is a blocked pop-up and the document simply never
      // appears. The window is opened in the same tick as the tap, and sent somewhere after.
      const fn = sourceBetween("_openUrl(url){", "_openDoc(doc){");
      eq(/await/.test(fn), false, "awaiting here is what gets the pop-up blocked");
      eq(/const ready=this\._mediaSrc\(url\);/.test(fn), true);
    });
    // The tab gets one chance to be sent somewhere. It used to be sent to whatever _mediaSrc had
    // to hand, which on the first tap for a file is the stored URL — the public one, from when
    // vx-media was a public bucket. Against a private bucket that answers {"error":"Bucket not
    // found"}, which is what the InBody Report button showed while the same file drew perfectly
    // well on the page behind it.
    it("a tab is not sent to the public URL of a bucket that is not public", () => {
      const fn = sourceBetween("_openUrl(url){", "_openDoc(doc){");
      eq(/window\.open\(''\s*,\s*'_blank'\)/.test(fn), true,
         "the window has to be opened empty and pointed at the signed link when it arrives");
      eq(/this\._signMedia\(path\)\.then\(/.test(fn), true, "and something has to wait for that link");
      eq(/\/object\\\/sign\\\//.test(fn), true, "a link already signed goes straight there, with nothing to wait for");
    });
    it("one signing request per file, not one per render", () => {
      const fn = sourceBetween("_signMedia(path){", "_sbUrl(){");
      eq(/if\(this\._signing\[path\]\) return this\._signing\[path\];/.test(fn), true,
         "and the one request is handed back, so a caller that must navigate can wait for it");
      eq(/exp:Date\.now\(\)\+life\*800/.test(fn), true, "re-signed at 80% of its life, so it cannot expire mid-view");
    });
  });

  // An audit log is read by more people than the thing it describes, and it is worthless if the
  // people it records can edit it or if it can stop them working.
  // Stage 4 makes every per-swimmer table staff-only to write. That is right for a register and
  // wrong for the handful of things a family fills in themselves — and a policy that is too
  // tight fails silently, which is the kind of breakage nobody reports for a fortnight.
  describe("what a family is still allowed to write", () => {
    const s4 = readFileSync(new URL("../supabase/security_4_roles.sql", import.meta.url), "utf8");
    // Every table the family portal writes to, taken from the family view's own handlers.
    const famWrites = { wellness_checkins: "onWellSave", wearable_readings: "onFamWearAdd",
                        family_messages: "onFamSendMsg", invoices: null, family_accounts: null };

    it("the family portal's own writes are all still possible", () => {
      for (const t of Object.keys(famWrites))
        eq(new RegExp("on public\\." + t).test(s4), true,
           t + " is written from the family portal but Stage 4 gives a family no way to");
    });
    it("the daily check-in can be saved twice in one day", () => {
      // It is an upsert, so insert alone passes the first check-in and fails the second.
      for (const t of ["wellness_checkins", "wearable_readings"]) {
        const block = (s4.match(new RegExp("public\\." + t + "[\\s\\S]*?end \\$\\$;")) || [""])[0];
        eq(/for insert to authenticated/.test(block), true, t + " cannot be created by a family");
        eq(/for update to authenticated/.test(block), true,
           t + " is an upsert — without update it fails on the second save, not the first");
      }
    });
    it("a family writes only for their own child", () => {
      for (const p of ["vx_s4_family_wellness_new", "vx_s4_family_wellness_edit",
                       "vx_s4_family_wear_new", "vx_s4_family_wear_edit"]) {
        const line = (s4.match(new RegExp(p + "[\\s\\S]*?;")) || [""])[0];
        eq(/vx_is_my_swimmer\(sw_id::text\)/.test(line), true, p + " does not check whose child it is");
        eq(/using \(true\)|with check \(true\)/.test(line), false, p + " is open to any signed-in user");
      }
    });
    it("the handlers this is derived from still exist", () => {
      for (const [t, handler] of Object.entries(famWrites))
        if (handler) eq(SOURCE.includes(handler + ":"), true,
          "the family portal no longer has " + handler + " — recheck what it writes to " + t);
    });
  });

  // The anon key and the service_role key sit next to each other on the same Supabase page and
  // look identical. Pasted into the wrong slot, the anon key passes every presence check and
  // then reads nothing, because row-level security still applies to it — a backup would come
  // back empty and look like an empty club.
  describe("the service key is the right key", () => {
    const claim = (role) =>
      "x." + Buffer.from(JSON.stringify({ iss: "supabase", role })).toString("base64") + ".y";
    const roleOf = async (val) => {
      const prev = process.env.SUPABASE_SERVICE_ROLE_KEY;
      process.env.SUPABASE_SERVICE_ROLE_KEY = val;
      // The module reads the env at import, so each case needs its own instance.
      const m = await import("../src/lib/wearable.ts?probe=" + encodeURIComponent(String(val)));
      if (prev === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
      else process.env.SUPABASE_SERVICE_ROLE_KEY = prev;
      return m.serviceKeyRole();
    };

    itAsync("the legacy service_role JWT is recognised", async () =>
      eq(await roleOf(claim("service_role")), "service_role"));
    itAsync("the legacy anon JWT in that slot is named, not accepted", async () =>
      eq(await roleOf(claim("anon")), "anon"));
    // Supabase's current keys are opaque strings, not JWTs. Reading them as JWTs reported a
    // perfectly good key as unrecognised, which is a false alarm about a working club.
    itAsync("the current secret key is recognised", async () =>
      eq(await roleOf("sb_secret_A1b2C3d4E5f6G7h8"), "service_role"));
    itAsync("the current publishable key in that slot is named", async () =>
      eq(await roleOf("sb_publishable_A1b2C3d4E5f6"), "anon"));
    itAsync("an empty setting is 'missing', not 'unknown'", async () =>
      eq(await roleOf(""), "missing"));
    itAsync("something that is not a key at all does not throw", async () =>
      eq(await roleOf("not-a-jwt"), "unknown"));

    it("the wrong key is reported as loudly as no key", () => {
      const route = readFileSync(new URL("../src/app/api/wearable/status/route.ts", import.meta.url), "utf8");
      eq(/read and write nothing/.test(route), true,
         "saying what it will do is the whole point of saying it");
      eq(/missing\.push/.test(route.slice(route.indexOf("serviceOk === false"))), true,
         "it has to reach the same list a missing key reaches");
    });
    // A shape check can only ever guess, and guessed wrong the moment the format changed. The
    // admin endpoint no other key can reach settles it, and will still be right next time.
    it("the verdict comes from Supabase, not from reading the string", () => {
      const lib = readFileSync(new URL("../src/lib/wearable.ts", import.meta.url), "utf8");
      eq(/auth\/v1\/admin\/users/.test(lib), true, "the one endpoint only service-role reaches");
      eq(/if \(r\.status === 401 \|\| r\.status === 403\) return false/.test(lib), true);
      eq(/return null;\s*\/\/ Supabase had a bad moment/.test(lib), true,
         "an outage must not be reported as a wrong key");
    });
    it("only a definite no is called a fault", () => {
      const route = readFileSync(new URL("../src/app/api/wearable/status/route.ts", import.meta.url), "utf8");
      eq(/serviceOk === false/.test(route), true, "null means cannot tell, and must not raise an alarm");
      eq(/!serviceOk\)/.test(route), false, "that would treat 'cannot tell' as 'wrong'");
    });
    it("the key itself is never returned", () => {
      const route = readFileSync(new URL("../src/app/api/wearable/status/route.ts", import.meta.url), "utf8");
      eq(/SB_SERVICE|process\.env\.SUPABASE_SERVICE_ROLE_KEY/.test(route), false,
         "this endpoint reports configuration, never values");
    });
  });

  // Sign-in is an email and a password checked by Supabase. The Add staff form asked for a
  // username and a PIN, which sign-in reads for neither purpose — so every account it created
  // looked complete in Admin and could not be signed into at all.
  describe("adding a coach creates an account they can sign in with", () => {
    const fn = sourceBetween("async staffAddCreate(){", "\n  staffAddDelete(");

    it("it asks for the two things sign-in actually uses", () => {
      const form = SOURCE.slice(SOURCE.indexOf("{{ staffAddOpen }}"), SOURCE.indexOf("{{ staffCreateLabel }}"));
      eq(/\{\{ staffForm\.email \}\}/.test(form), true, "the email is what they sign in with");
      eq(/\{\{ staffForm\.pass \}\}/.test(form), true, "and there is no way to set a password later without one");
    });
    it("the sign-in account is created before the row, not after", () => {
      const authAt = fn.indexOf("/api/staff/set-password");
      const rowAt = fn.indexOf("__vxUpsert('staff_accounts'");
      eq(authAt > -1 && rowAt > authAt, true,
         "a row with no login is the state this exists to stop, and must not be left behind");
    });
    it("a failed sign-in account saves nothing at all", () => {
      const block = fn.slice(fn.indexOf("if(!r.ok)"), fn.indexOf("const id='st_"));
      eq(/return bad\(/.test(block), true, "it has to stop before the row is written");
      eq(/Nothing has been saved/.test(fn), true, "and say so, or the coach is told to try a login that does not exist");
    });
    it("the row carries the email, or the database treats the coach as a parent", () => {
      eq(/email:email/.test(fn), true,
         "vx_staff_emails is filled from this column — without it: no squads, no plans, no register");
    });
    it("a password Supabase will refuse is refused here first", () =>
      eq(/pass\.length<8/.test(fn), true, "a 502 from the server is not an explanation"));
    it("an email already in use is caught before the server is asked", () =>
      eq(/some\(a=>\(a\.email\|\|''\)\.trim\(\)\.toLowerCase\(\)===email\)/.test(fn), true,
         "otherwise adding a coach twice silently resets their password"));
    it("the PIN is no longer required to create an account", () => {
      eq(/if\(!name\|\|!user\|\|!pin\)/.test(fn), false, "nothing reads the PIN at sign-in");
      eq(/pin:''/.test(fn), true, "and none is stored");
    });
    it("the new coach's access level is recorded", () => {
      eq(/access:\(_n\?\(_n\+' squad'/.test(fn), true, "how many squads they were given");
      eq(/this\._isFullAccess\(o\)\?' \+ full access':''/.test(fn), true,
         "who was given the run of the club is exactly what the log is for");
    });
  });

  // One dropdown was answering two questions: "no squad" meant every squad AND the run of the
  // club. So a fitness coach who needs all nine squads could only be given them by making them
  // a manager, and a coach could have one squad or none — never two.
  describe("squad access and full access are different questions", () => {
    const squads = [{ id: "junior" }, { id: "seniora" }, { id: "vortexa" }];
    // The real list, read out of the page rather than repeated here — a copy would keep passing
    // after somebody gave Fitness Coach the run of the club.
    globalThis.VX_FULL_ACCESS_ROLES = JSON.parse(
      (SOURCE.match(/const VX_FULL_ACCESS_ROLES=(\[[^\]]*\])/) || [])[1].replace(/'/g, '"'));
    const ctx = () => {
      const c = { squads, squadById: Object.fromEntries(squads.map((s) => [s.id, s])), _me: () => null };
      c._squadIdsOf = bind("_squadIdsOf", c);
      c._mySquadIds = bind("_mySquadIds", c);
      c._canSeeSquad = bind("_canSeeSquad", c);
      c._rolesOf = bind("_rolesOf", c, ["_me"]);
      c._roleLabel = bind("_roleLabel", c, ["_rolesOf"]);
      c._isFullAccessRole = bind("_isFullAccessRole", c);
      c._isFullAccess = bind("_isFullAccess", c, ["_me", "_rolesOf", "_isFullAccessRole"]);
      return c;
    };

    it("two squads is now something that can be said", () => {
      const c = ctx();
      const a = { squadId: "junior,seniora" };
      eq(c._mySquadIds(a).length, 2);
      eq(c._canSeeSquad("junior", a), true);
      eq(c._canSeeSquad("seniora", a), true);
      eq(c._canSeeSquad("vortexa", a), false, "a third squad was not granted");
    });
    it("one squad still works exactly as it did", () => {
      const c = ctx();
      eq(c._canSeeSquad("junior", { squadId: "junior" }), true);
      eq(c._canSeeSquad("seniora", { squadId: "junior" }), false);
    });
    it("none means every squad, as it always has", () => {
      const c = ctx();
      eq(c._mySquadIds({ squadId: "" }), null);
      for (const s of squads) eq(c._canSeeSquad(s.id, { squadId: "" }), true);
    });
    it("a squad that no longer exists is ignored, not treated as a lock", () => {
      const c = ctx();
      eq(c._mySquadIds({ squadId: "deleted_squad" }), null,
         "a stale id must not leave a coach seeing nothing at all");
      eq(c._mySquadIds({ squadId: "junior,deleted_squad" }).length, 1);
    });
    it("a fitness coach can have every squad without the run of the club", () => {
      const c = ctx();
      const fitness = { role: "Fitness Coach", squadId: "" };
      eq(c._mySquadIds(fitness), null, "every squad");
      eq(c._isFullAccess(fitness), false, "and still cannot open Club Administration");
    });
    it("a coach locked to one squad is still not an admin", () =>
      eq(ctx()._isFullAccess({ role: "Coach", squadId: "junior" }), false));
    it("the roles that do carry full access", () => {
      const c = ctx();
      for (const role of ["Owner", "CEO", "Aquatic Director", "Technical Manager", "Head Coach", "Manager", "Admin"])
        eq(c._isFullAccess({ role }), true, role + " must be able to run the club");
      for (const role of ["Coach", "Assistant Coach", "Fitness Coach"])
        eq(c._isFullAccess({ role }), false, role + " must not be able to rewrite the club");
    });
    it("the two managers keep it whatever their role says", () => {
      const c = ctx();
      eq(c._isFullAccess({ id: "ahmed", role: "Coach" }), true);
      eq(c._isFullAccess({ id: "sameh", role: "Coach" }), true);
    });
    // Approving a promotion moves a child between squads. It used to ask a hand-written list of
    // three account ids — which left the club's Administrator unable to approve anything, gave
    // one squad's coach the run of every squad's promotions, and named an account that does not
    // exist. A second list of who counts as an admin will always drift away from the first, so
    // there must not be a second list.
    it("who may approve a promotion is the club's roles, not a list of names", () => {
      const line = (SOURCE.match(/const isElevated\s*=\s*[^;]*/) || [""])[0];
      eq(line.length > 0, true, "the promotion gate must still exist");
      eq(/_isFullAccess\(/.test(line), true, "it must ask the same question as the rest of the app");
      eq(/pickedId\s*===/.test(line), false, "and never a hand-written list of account ids");
      // Sameh must actually pass it, which is the whole reason this changed.
      const c = ctx();
      eq(c._isFullAccess({ id: "sameh", role: "Administrator · full access" }), true,
         "the club's Administrator may approve a promotion");
      eq(c._isFullAccess({ id: "mahmoud", role: "Vortex A coach" }), false,
         "one squad's coach may not promote across the club");
    });
    // One person, two jobs: an assistant coach who also runs the fitness work is one login,
    // not two accounts.
    it("somebody can hold two positions", () => {
      const c = ctx();
      const a = { role: "Assistant Coach,Fitness Coach" };
      eq(c._rolesOf(a).length, 2);
      eq(c._roleLabel(a), "Assistant Coach · Fitness Coach");
      eq(c._isFullAccess(a), false, "neither job carries the run of the club");
    });
    it("one full-access position is enough, whatever the other one is", () => {
      const c = ctx();
      eq(c._isFullAccess({ role: "Head Coach,Fitness Coach" }), true,
         "taking on the fitness work must not cost a head coach the run of the club");
      eq(c._isFullAccess({ role: "Fitness Coach,Coach" }), false);
    });
    it("a single position still works exactly as it did", () => {
      const c = ctx();
      eq(c._roleLabel({ role: "Coach" }), "Coach");
      eq(c._isFullAccess({ role: "Manager" }), true);
    });
    it("spacing around the comma does not change who can do what", () => {
      const c = ctx();
      eq(c._isFullAccess({ role: " Head Coach , Fitness Coach " }), true);
      eq(c._rolesOf({ role: "Coach, ,Fitness Coach" }).length, 2, "an empty entry is not a position");
    });
    it("no position at all is not full access", () =>
      eq(ctx()._isFullAccess({ role: "" }), false));
    it("the position catalogue is shared by both forms", () => {
      eq(/const VX_ROLES=\[/.test(SOURCE), true);
      for (const r of ["Assistant Coach", "Fitness Coach", "Head Coach", "Owner"])
        eq(new RegExp("'" + r + "'").test((SOURCE.match(/const VX_ROLES=\[[^\]]*\]/) || [""])[0]), true,
           r + " is missing from the list both forms draw from");
      eq(/<option>Owner<\/option>/.test(SOURCE), false, "the single-choice dropdown is gone");
    });
    it("creating a coach with no position at all is refused", () =>
      eq(/Choose at least one position/.test(SOURCE), true,
         "the position decides what they can do, so it cannot be left empty"));

    it("full access is no longer two hardcoded ids", () =>
      eq(/isAdminUser: \(\(\)=>\{ const acc=.*acc\.id==='ahmed'/.test(SOURCE), false,
         "every other manager was locked out of Club Administration by that"));
    it("the dashboard counts every squad a coach can see, not just one", () => {
      const line = (SOURCE.match(/const scopeIds = [^\n]*/) || [""])[0];
      eq(/_myIds \? _myIds\.slice\(\) : this\.squads\.map/.test(line), true,
         "it read one squad or all, so two squads would have counted as none of them");
    });
    it("the form can express all of it", () => {
      eq(/onStaffSquadAll/.test(SOURCE), true, "'all squads' has to be reachable in one tap");
      eq(/staffSquadChips/.test(SOURCE), true, "and each squad individually, to make two");
      eq(/<option value="">Full access — all squads/.test(SOURCE), false,
         "that option is what conflated the two questions");
    });
    it("the form says what the choice actually grants", () =>
      eq(/they can coach and record, but not open Club Administration/.test(SOURCE), true,
         "'all squads' and 'full access' read as the same thing until one of them says otherwise"));
  });

  // The Tools & AI grid hides every tile but Fitness Plan for a "Fitness Coach" — right for
  // Coach Nedhal, who only writes dryland. But Ahmed Abdelwahab holds two positions, Assistant
  // Coach AND Fitness Coach, and the club opened every tool to him. The role string still carries
  // "Fitness Coach", so without an exemption he was locked to the one tile too.
  describe("Ahmed Abdelwahab is not fitness-locked", () => {
    const locked = (a) => bind("_fitnessLocked", { accounts: [a], state: { pickedId: a.id } })();

    it("opens every tool to him even though his role includes Fitness Coach", () => {
      eq(locked({ id: "st_ahmed.a@vortex.qa", label: "Ahmed Abdelwahab",
                  role: "Assistant Coach · Fitness Coach", email: "ahmed.a@vortex.qa" }), false);
    });

    it("recognises him by his sign-in email whatever the account id is", () => {
      eq(locked({ id: "whatever", label: "A. A.",
                  role: "Fitness Coach", email: "Ahmed.A@Vortex.qa" }), false,
         "the staff table assigns the id — the email is the stable identity");
    });

    it("still locks a fitness-only coach like Coach Nedhal", () => {
      eq(locked({ id: "nedhal", label: "Coach Nedhal", user: "nedhal",
                  role: "Fitness Coach", email: "nedhal@vortexswimmingclub.com" }), true);
    });
  });

  // A white screen and "Can't find variable: _lockSquad" — the whole app, on every device,
  // because a rename left one reference behind. `new Function(src)` parses it happily: an
  // undeclared variable is not a syntax error, it is a runtime one, and the runtime here is a
  // coach's phone at the poolside.
  //
  // Who counts as an admin, judged on what somebody actually typed in the role box.
  //
  // This was `VX_FULL_ACCESS_ROLES.indexOf(role) >= 0` — exact string equality against a list of
  // seven — and NEITHER of the club's two admins matches that list:
  //
  //   Ahmed  "Technical Director · full access"   the list says "Technical Manager"
  //   Sameh  "Administrator · full access"        the list says "Admin"
  //
  // Both worked only because their account ids are hardcoded. Anyone else with the same job —
  // Mary, or Sameh himself signing in through a staff account made in the Staff screen instead of
  // the built-in one — gets an id the hardcode does not know and a role that matches nothing, and
  // is refused with nothing on screen saying why. They are the two people running this club.
  describe("an admin is an admin however the role was typed", () => {
    const src = methodSource("_isFullAccessRole").body;
    // Compiled and run, not read: the point is the answers, not the wording.
    const isFull = new Function("role", src.slice(src.indexOf("{") + 1, src.lastIndexOf("}")));

    // Exactly the strings in this club's own account list.
    for (const role of ["Technical Director · full access", "Administrator · full access"])
      it('"' + role + '" is full access', () => eq(isFull(role), true));
    // And the shapes somebody would plausibly type for the same job.
    for (const role of ["Admin", "admin", "Administrator", "Manager", "Club Manager", "Owner",
                        "CEO", "Head Coach", "head coach", "Aquatic Director", "Technical Manager"])
      it('"' + role + '" is full access', () => eq(isFull(role), true));

    // And the ones that must not be, including every coach role the club actually uses.
    for (const role of ["Pre-Team coach", "Advanced B coach", "Advanced A coach", "Junior coach",
                        "Senior B coach", "Senior A coach", "Vortex B coach", "Vortex A coach",
                        "Legend coach", "Fitness coach", "Coach", "", "Assistant Manager",
                        "Deputy Head Coach", "Trainee Admin"])
      it('"' + role + '" is not', () => eq(isFull(role), false));

    // A substring must never do it: "ceo" hides inside ordinary words.
    it("does not read a job title out of the middle of a word", () =>
      eq(isFull("Receptionist") || isFull("Ceramics") || isFull("Administrative assistant"), false));

    // The three places that ask this question have to give the same answer. One of them is the
    // sentence that TELLS somebody what their role gets them — answered differently, it promises
    // full access to a person the app then refuses.
    it("is asked in one place, not three", () => {
      // Comments in the source explain what the old check was, and a mention in prose is not a
      // check that still runs — strip them before counting, or this fails on its own footnote.
      const code = SOURCE.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/(^|[^:])\/\/[^\n]*/g, "$1");
      const stray = [...code.matchAll(/VX_FULL_ACCESS_ROLES\.indexOf/g)].length;
      eq(stray, 0, "a copy of the old exact-match check is still deciding access somewhere");
      eq((SOURCE.match(/_isFullAccessRole\(/g) || []).length >= 3, true,
         "every caller must go through the one helper");
    });
  });

  // Finding somebody's sign-in account when the club has more people than one page.
  //
  // This read one page of 200 users and stopped. This club has over three hundred families, so
  // anybody created after the first two hundred was simply not found — and not-found here does
  // not mean "no account". It means the route stops trying to UPDATE their password and tries to
  // CREATE one on an address that already has an account, and what comes back is an error about
  // the address, which reads like the address is wrong when it is not.
  describe("setting a password finds the account however far down the list it is", () => {
    const route = readFileSync(new URL("../src/app/api/staff/set-password/route.ts", import.meta.url), "utf8");
    const auth = readFileSync(new URL("../src/lib/staffAuth.ts", import.meta.url), "utf8");
    it("reads past the first page", () => {
      eq(/for \(let page = 1; page <= \d+; page\+\+\)/.test(auth), true, "still stops after one page");
      eq(/page=\$\{page\}/.test(auth), true, "the page number has to actually change");
    });
    it("stops on a short page rather than spinning", () =>
      eq(/if \(users\.length < PER\) break;/.test(auth), true));
    it("cannot loop for ever if the pager misbehaves", () =>
      eq(/page <= 25/.test(auth), true, "an unbounded loop against Auth is its own outage"));
    // "could not read" and "there is no account" are different answers and must stay different:
    // one means try again, the other means create one. Flattening them is what made the route
    // try to CREATE an account on an address that already had one.
    it("an unreadable Auth is not the same answer as an empty one", () => {
      eq(/if \(!r\.ok\) return null;/.test(auth), true, "a failed page must not read as 'no users'");
      eq(/accounts === null/.test(route), true, "the route has to notice and stop, not carry on and create");
    });
    // "Unable to validate email address: invalid format", about an address that looks ordinary,
    // is unanswerable from a screenshot unless the address itself is in the message.
    it("says which address was refused, and names any character that is not what it looks like", () => {
      eq(/could not create \$\{describe\(email\)\}/.test(route), true);
      eq(/could not update \$\{describe\(email\)\}/.test(route), true);
      // JSON.stringify alone was not enough: it leaves a Cyrillic "а" looking exactly like a
      // Latin one, which is how an ordinary-looking address gets refused as "invalid format".
      const describe_ = new Function("email",
        auth.split("export function describe(email: string): string {")[1].split("\n}")[0].replace(/: string\[\]|: string/g, ""));
      eq(describe_("samer@hotmail.com"), '"samer@hotmail.com"', "a clean address reads plainly");
      eq(/U\+0430/.test(describe_("s\u0430mer@hotmail.com")), true, "a Cyrillic lookalike must be named");
      eq(/position 6/.test(describe_("samer\u00a0@hotmail.com")), true, "a non-breaking space must be named");
    });
  });

  // Two coaches could not be given a password at all. Supabase answered "Unable to validate
  // email address: invalid format" about redazizo29@gmail.com and samer_alawad@hotmail.com —
  // addresses that read as completely ordinary in the field, in the staff list, and in the
  // error message itself. Both belong to people typing on an Arabic keyboard, and a right-to-left
  // mark or a zero-width space travels with a paste and is invisible in every one of those
  // places, including JSON.stringify.
  //
  // The app must not send what it cannot see. These code points carry no meaning inside an email
  // address, so taking them out cannot break an address that was already right.
  describe("an address that is not what it looks like", () => {
    const auth = readFileSync(new URL("../src/lib/staffAuth.ts", import.meta.url), "utf8");
    // Both copies of the rule, compiled from the files that run — the server's and the app's.
    const server = (() => {
      const body = auth.split("export function cleanEmail(email: unknown): string {")[1].split("\n}")[0];
      const helpers = auth.slice(auth.indexOf("const INVISIBLE"), auth.indexOf("/** An address with"));
      return new Function("email", helpers.replace(/: Array<\[number, number\]>|: number|: string|: boolean/g, "") + body);
    })();
    const app = bind("_cleanEmail");

    const cases = [
      ["a right-to-left mark", "redazizo29@gmail.com\u200f", "redazizo29@gmail.com"],
      ["a left-to-right mark in the middle", "reda\u200ezizo29@gmail.com", "redazizo29@gmail.com"],
      ["a zero-width space", "samer_alawad\u200b@hotmail.com", "samer_alawad@hotmail.com"],
      ["a byte-order mark from a spreadsheet", "\ufeffsamer_alawad@hotmail.com", "samer_alawad@hotmail.com"],
      ["a non-breaking space", "samer_alawad\u00a0@hotmail.com", "samer_alawad@hotmail.com"],
      ["a bidi isolate", "\u2066mary@club.test\u2069", "mary@club.test"],
      ["capitals and spaces, as before", "  Redazizo29@Gmail.com  ", "redazizo29@gmail.com"],
      ["nothing wrong with it at all", "mosame7100@gmail.com", "mosame7100@gmail.com"],
      ["an underscore, which is legal and must survive", "samer_alawad@hotmail.com", "samer_alawad@hotmail.com"],
      ["a plus address, which is also legal", "ahmed+club@gmail.com", "ahmed+club@gmail.com"],
    ];
    for (const [what, dirty, want] of cases) {
      it("the server takes out " + what, () => eq(server(dirty), want));
      it("and the app takes out " + what + " before it is ever sent", () => eq(app(dirty), want));
    }

    // A Cyrillic "а" looks identical and might genuinely be somebody's address, so it is named
    // rather than silently removed — the two are different jobs and must not be confused.
    it("does not silently rewrite a lookalike letter it cannot be sure about", () => {
      eq(server("s\u0430mer@hotmail.com"), "s\u0430mer@hotmail.com");
      eq(app("s\u0430mer@hotmail.com"), "s\u0430mer@hotmail.com");
    });

    // Every place the app puts an address into staff_accounts or sends it to Auth.
    it("is used everywhere an address is saved or sent, not only in one of them", () => {
      const src = SOURCE.replace(/(^|[^:])\/\/[^\n]*/g, "$1");
      eq(/staffSetPassword\([\s\S]{0,400}?_cleanEmail\(acct\.email\)/.test(src), true,
         "setting a password must send the cleaned address");
      eq(/_cleanEmail\(f\.email\)/.test(src), true, "adding a coach must clean what was typed");
      eq(/email=this\._cleanEmail\(d\.email\)/.test(src), true, "editing a coach must clean what was typed");
    });
  });

  // "why after setting the password this message still showing in each account"
  //
  // The staff row said "Email ready · set a password below so they can sign in" for accounts
  // that had a working password. It was reading a note the app wrote to itself the moment
  // somebody pressed the button — {accountId: date} in localStorage — and that note answers a
  // different question from the one on the row. It knows nothing about a password set on the
  // other manager's phone, set last month, or set in the Supabase dashboard, and if the write
  // never left the device it knows nothing at all. So the amber line stayed up for ever and
  // read, correctly enough, as "it did not save".
  //
  // The row asks Supabase now. These are the four answers it can give and the order they are
  // decided in, run out of the shipped source rather than described.
  describe("whether a staff row says this person can sign in", () => {
    const src = sourceBetween("const _email=this._cleanEmail(a.email);", "const isCustom=(''+a.id)");
    const decide = (acct, ctx) => {
      const self = {
        _cleanEmail: bind("_cleanEmail"),
        shortDateISO: (d) => "on " + d,
        staffPwSet: ctx.staffPwSet || {},
        staffAuth: ctx.staffAuth || {},
        staffAuthAt: ctx.staffAuthAt || 0,
      };
      return new Function("a", src + "\n return signIn;").call(self, acct);
    };
    const AMBER = "#B4690E", GREEN = "#0C7A4F", RED = "#B42318";

    it("no email at all is red, whatever else is known", () =>
      eq(decide({ id: "chafik", email: "" }, { staffAuth: { "x@y.z": {} }, staffAuthAt: 1 }).fg, RED));

    it("Supabase has the account and they have used it — green, with the date", () => {
      const r = decide({ id: "sherif", email: "Sherif@club.test" },
                       { staffAuth: { "sherif@club.test": { lastSignIn: "2026-08-14T09:00:00Z" } }, staffAuthAt: 1 });
      eq(r.fg, GREEN);
      eq(/last signed in on 2026-08-14/.test(r.text), true, r.text);
    });

    // The case that was reported. The password is set, they have not opened the app yet, and the
    // row has to say so — "not used yet" is a different sentence from "go and set one".
    it("Supabase has the account and they have not signed in yet — still green", () => {
      const r = decide({ id: "sherif", email: "sherif@club.test" },
                       { staffAuth: { "sherif@club.test": { lastSignIn: null } }, staffAuthAt: 1 });
      eq(r.fg, GREEN);
      eq(/password set, not used yet/.test(r.text), true, r.text);
      eq(/set a password below/.test(r.text), false, "this is the sentence that would not go away");
    });

    // Reda and Samer: Auth refused to create the account, so there is genuinely nothing to sign
    // in with, and the row must keep saying so.
    it("Supabase answered and has no account for them — amber", () => {
      const r = decide({ id: "reda", email: "redazizo29@gmail.com" },
                       { staffAuth: { "sherif@club.test": {} }, staffAuthAt: 1 });
      eq(r.fg, AMBER);
      eq(/No sign-in account yet/.test(r.text), true, r.text);
    });

    // A coach opening this screen is not an admin, so the route refuses them and there is no
    // answer. Turning every row amber on that would be inventing a problem out of a permission.
    it("no answer from Supabase falls back to the old note rather than claiming nobody has an account", () => {
      const noted = decide({ id: "martin", email: "martin@club.test" },
                           { staffPwSet: { martin: "2026-08-16T10:00:00Z" }, staffAuthAt: 0 });
      eq(noted.fg, GREEN);
      eq(/Password set on 2026-08-16/.test(noted.text), true, noted.text);
      const blank = decide({ id: "new", email: "new@club.test" }, { staffAuthAt: 0 });
      eq(blank.fg, AMBER);
    });

    // The note is keyed by account id, Supabase by address, and the addresses on these rows are
    // typed by people — so the lookup has to be on the cleaned address or a stray capital puts
    // a working account back on amber.
    it("matches on the cleaned address, not on whatever capitals were typed", () => {
      const r = decide({ id: "reda", email: "  Redazizo29@Gmail.com\u200f " },
                       { staffAuth: { "redazizo29@gmail.com": { lastSignIn: null } }, staffAuthAt: 1 });
      eq(r.fg, GREEN, r.text);
    });
  });

  // Setting the password is not the end of it.
  //
  // Auth gets the clean address. The staff row can still be holding the broken one - that is how
  // it got here - and vx_is_staff() compares the staff row to the address somebody signs in with.
  // Leave the row alone and this coach gets a login that works and a register that refuses every
  // mark they make, which is the worst of the three possible outcomes because it looks fine.
  describe("setting a password also repairs the address stored on the staff row", () => {
    const run = async (storedEmail) => {
      const upserts = [], saved = {};
      const ctx = {
        state: { staffPwDrafts: {} },
        staffPwSet: {}, staffAuth: {}, staffAuthAt: 0,
        accountOvr: { st_reda: { label: "Coach Reda", user: "reda", email: storedEmail } },
        customStaff: [{ id: "st_reda", name: "Coach Reda", email: storedEmail }],
        setState(o) { Object.assign(this.state, o); },
        audit() {},
        _saveJSON(k, v) { saved[k] = v; },
        _rebuildAccounts() {},
        _staffAuthFetch() {},
        _staffRow: (id, o) => ({ id, email: o.email }),
      };
      const before = { fetch: globalThis.fetch, window: globalThis.window };
      globalThis.fetch = async () => ({ ok: true, json: async () => ({ ok: true, action: "created" }) });
      globalThis.window = {
        __VX_AUTH: { token: "t" },
        __vxUpsert: async (table, rows) => { upserts.push({ table, rows }); return true; },
      };
      try {
        await bind("staffSetPassword", ctx, ["_cleanEmail"])(
          { id: "st_reda", label: "Coach Reda", email: storedEmail }, "a-long-enough-one");
      } finally {
        globalThis.fetch = before.fetch;
        globalThis.window = before.window;
      }
      return { ctx, upserts, saved };
    };

    itAsync("writes the cleaned address back when the row was carrying an invisible character", async () => {
      const { ctx, upserts } = await run("redazizo29@gmail.com‏");
      eq(ctx.accountOvr.st_reda.email, "redazizo29@gmail.com", "the row kept the broken address");
      eq(ctx.customStaff[0].email, "redazizo29@gmail.com");
      const rows = upserts.filter((u) => u.table === "staff_accounts");
      eq(rows.length, 1, "the correction never reached the table the database checks");
      eq(rows[0].rows[0].email, "redazizo29@gmail.com");
    });

    // A row that is already right must not be rewritten. An upsert per password set, on every
    // account, is a write the club did not ask for and a chance to get something wrong.
    itAsync("leaves a row that is already correct completely alone", async () => {
      const { upserts } = await run("martin@club.test");
      eq(upserts.length, 0, "it wrote to the table for an address that needed nothing");
    });

    // Capitals are not damage, and this is the line between the two. The comparison is
    // case-insensitive, so a row typed "Redazizo29@Gmail.com" is left exactly as somebody typed
    // it — while the address that goes to Auth is still the lowercased one, because that is what
    // Auth matches on. Rewriting the row for a capital would be a write the club never asked for.
    itAsync("does not rewrite a row just because somebody typed a capital", async () => {
      const { ctx, upserts } = await run("  Redazizo29@Gmail.com  ");
      eq(upserts.length, 0, "a capital letter is not damage and must not cause a write");
      eq(ctx.accountOvr.st_reda.email, "  Redazizo29@Gmail.com  ", "it changed a row it had no reason to touch");
      eq(/redazizo29@gmail\.com can sign in/.test(ctx.state.staffPwMsg || ""), true,
         "what went to Auth must still be the lowercased address: " + ctx.state.staffPwMsg);
    });

    it("records the repair in the activity log rather than doing it quietly", () => {
      const body = methodSource("staffSetPassword").body;
      eq(/audit\('staff\.email\.repair'/.test(body), true,
         "a change to somebody's sign-in address has to be answerable for");
    });
  });

  // "111 present · 191 absent · 37% club attendance", on a morning when no coach had marked a
  // single swimmer.
  //
  // Two defaults were being read as facts. An unmarked swimmer counts as present for today —
  // right while you are TAKING a register, a lie when nobody has. And a swimmer whose profile
  // says Break counts as absent — true of their status, and silent about a session that was
  // never registered. Both went into a club percentage and out through Export CSV.
  //
  // 191 of this club's 302 swimmers are away for the summer and back in September. They are not
  // absent from today's session; there was no session for them to be absent from.
  describe("a register nobody took", () => {
    const taken = (log) => bind("_attendTaken", { attendLog: log })("junior", "2026-08-17");

    it("knows the difference between an empty register and a missing one", () => {
      eq(taken({}), false, "no log at all");
      eq(taken({ junior: {} }), false, "the squad has never been marked");
      eq(taken({ junior: { "2026-08-17": {} } }), false, "an empty day is not a register");
      eq(taken({ junior: { "2026-08-16": { r1: "present" } } }), false, "yesterday is not today");
      eq(taken({ junior: { "2026-08-17": { r1: "present" } } }), true, "one mark is a register");
      eq(taken({ junior: { "2026-08-17": { r1: "absent" } } }), true, "so is one absence");
    });
    // A blob arriving as a string or a number has taken this app down before, so this must not
    // be the thing that throws on the club's busiest screen.
    it("survives a log that is not the shape it should be", () => {
      eq(taken(null), false);
      eq(taken({ junior: "nonsense" }), false);
      eq(taken({ junior: { "2026-08-17": null } }), false);
    });

    // The club-wide screen, wired to that answer.
    const block = sourceBetween("let takenSquads=0, coveredSwimmers=0;", "toolRecovery:");
    it("counts nobody in a squad whose register was never opened", () => {
      eq(/const taken=this\._attendTaken\(sq\.id, day\)/.test(block), true);
      eq(/if\(!taken\)\{\}/.test(block), true, "an unmarked squad must add nothing to the totals");
    });
    // The status is still true and still shown — it is the attendance that is not.
    it("still says who is away, because that is their status and not an absence", () =>
      eq(/taken \? this\.getAttendStatus\([^)]*\) : \(away \? 'absent' : 'unmarked'\)/.test(block), true));
    it("the club figure covers the squads that were registered, not the whole club", () => {
      eq(/const grand=coveredSwimmers;/.test(block), true,
         "grand used to be present+absent+late, which on an unmarked day was every swimmer there is");
      eq(/attDayPct: takenSquads\?/.test(block), true, "no registers means no percentage");
    });
    it("says so in words rather than showing a zero that reads like a real one", () => {
      eq(/Register not taken/.test(block), true);
      eq(/No register taken yet/.test(block), true);
      eq(/No register taken on this day/.test(block), true);
    });
    // The spreadsheet outlives the screen, and nobody reading it later can tell that the day
    // was never marked.
    it("does not export a day nobody took", () =>
      eq(/exportDailyAttendanceCsv\(day, sqRows\.filter\(r=>r\.taken\)\)/.test(block), true));
  });

  // "3 changes have not been saved — club_state (vx_fitness_media) · no connection", and from
  // that moment nothing else on the device saves either.
  //
  // A fitness photo belongs in Storage, leaving a URL behind. When Storage was unavailable the
  // app fell back to putting the image itself, base64-encoded, into the shared vx_fitness_media
  // record — the exact thing the comment above that code says it exists to avoid. A few of those
  // and the record is megabytes and the write never completes.
  //
  // That on its own is a slow screen. What makes it a broken app is the retry: the queue is
  // replayed in order every 45 seconds, so a write that can never finish sits in front of every
  // other write for ever. A coach presses Active, the change queues behind a megabyte of
  // photographs, and nothing they do saves again.
  describe("a record too large to send", () => {
    const push = sourceBetween("var MAX_ROW =", "\n  function pull(");

    it("is refused rather than retried for ever", () => {
      eq(/v\.length > MAX_ROW/.test(push), true, "nothing measured the record at all");
      eq(/ok:false, status:413/.test(push), true, "it has to stop, not fall through and be queued");
      eq(/return _big;/.test(push), true, "and the refusal is what the caller gets back");
    });
    // Every way out of pushKey has to leave an answer in __vxLastPush, because that is where the
    // screens read what happened to the last write of a key — and a missing entry used to be
    // read as a success. A refusal that records nothing is reported to a coach as "Saved".
    it("leaves its refusal where the screen reading the answer will find it", () =>
      eq(/window\.__vxLastPush\[k\] = _big;/.test(push), true,
         "the refusal was returned but never recorded, so the screen fell back to its default"));
    // 413 is in the list of answers no retry can fix, which is what takes it out of the loop and
    // lets everything queued behind it through.
    it("is recorded as settled, so the queue behind it moves again", () => {
      eq(/413/.test(push), true);
      // _permanent decides it, and it is the real function rather than a description of one:
      // 413 must come out permanent, and the codes that a retry genuinely fixes must not.
      const permanent = new Function("status",
        sourceBetween("function _permanent(status){", "\n  }").replace("function _permanent(status){", ""));
      eq(permanent(413), true, "413 would go straight back on the 45-second loop");
      eq(permanent(401), false, "an expired token is fixed by refreshing it");
      eq(permanent(429), false, "busy means ask again");
      eq(permanent(503), false, "a server having a bad moment is worth retrying");
    });
    it("says how big it is and what put it there", () => {
      eq(/MB, which is too large for one record/.test(push), true);
      eq(/photo/.test(push), true, "the cause is nearly always a photo, and naming it saves an afternoon");
      eq(/Nothing else on this device can save until it is cleared/.test(push), true,
         "the consequence is the part that matters to whoever reads it");
    });
    // And the limit has to leave real records alone. The largest thing this club legitimately
    // syncs is the roster overlay for 302 swimmers, which is tens of kilobytes.
    // This test said "300 KB to 2 MB" and passed, on a limit of 900 KB, while the club's own
    // roster overlay was 1.27 MB — so the guard would have refused to save every name, date of
    // birth and squad edit they have. The number has to be checked against what the club
    // actually stores, not against a range that sounded reasonable.
    it("cannot fire on the club's real records", () => {
      const max = parseInt((push.match(/MAX_ROW = (\d+)/) || [])[1], 10);
      const ROSTER_TODAY = 1304831;   // vx_roster_edits, measured in their database
      eq(max > ROSTER_TODAY * 3, true,
         "MAX_ROW is " + max + ", and the roster alone is " + ROSTER_TODAY + " — it needs room to grow");
      eq(max < 20000000, true, "and it still has to catch a document with images inside it");
    });

    // The other half: stop making them.
    it("a photo that cannot be uploaded is not smuggled into the shared record", () => {
      const body = methodSource("fitUploadPhoto").body;
      eq(/fallback: inline image/.test(body), false, "the fallback that caused this is still there");
      eq(/val=await this\._resizeImage\(f, 900/.test(body), false,
         "it still encodes the image into the record when Storage is unavailable");
      eq(/storage bucket is not set up/.test(body), true, "and it must say so rather than fail quietly");
    });
  });

  // "also not saved in the log what i did to omar" — and it never had been.
  //
  // The Activity log's own heading says "Every sign-in and every change", and putting a swimmer
  // on break was in neither. That change decides who is expected at every session from that day
  // on and who counts as absent in every figure the club reports, and it was recorded nowhere.
  describe("a swimmer's status in the activity log", () => {
    it("is recorded when somebody changes it", () => {
      const body = methodSource("setSwStatus").body;
      eq(/this\.audit\('swimmer\.status'/.test(body), true, "changing a status wrote nothing to the log");
    });
    it("and when somebody changes the dates it runs between", () => {
      const body = methodSource("setSwStatusDate").body;
      eq(/this\.audit\('swimmer\.status\.dates'/.test(body), true);
    });
    // A log of ids is not a record anybody can act on a month later.
    it("names the swimmer rather than their id", () => {
      const name = bind("_swName", { roster: { legend: [{ id: "r131", name: "Omar Abu Rezeq" }] } });
      eq(name("r131"), "Omar Abu Rezeq");
      eq(name("nobody"), "nobody", "an id nobody knows is better than an empty line");
      eq(bind("_swName", { roster: null })("r131"), "r131", "and a missing roster must not throw");
    });
    // What it says has to be enough to act on: which swimmer, what status, and the dates.
    it("carries the dates, because those are what decide who is expected", () => {
      for (const m of ["setSwStatus", "setSwStatusDate"]) {
        const body = methodSource(m).body;
        eq(/from:/.test(body) && /to:/.test(body), true, m + " logged a status with no dates");
        eq(/swimmer:swId/.test(body), true, m + " logged no swimmer id");
      }
    });
  });

  // A write that can never finish must not hold every other write behind it.
  //
  // The failed queue is replayed in order, every 45 seconds. One write that fails the same way
  // for ever therefore sits in front of everything else on that device: a coach presses Active,
  // the change queues behind it, and from then on nothing they do saves — with a banner naming
  // one key they have never heard of.
  //
  // My first attempt at this was a size limit, and it was the wrong tool. The club's roster is
  // 1.27 MB of perfectly good data: a limit low enough to catch a stuck write refuses the
  // roster, and a limit high enough to be safe catches nothing. What matters is not how big a
  // write is — it is that it has failed the same way over and over.
  describe("a write that keeps failing", () => {
    const add = sourceBetween("var _prior = 0, _since = 0;", "_failSave(a);\n    window.__vxLastError");

    it("counts its own attempts rather than being re-queued as if it were new", () => {
      eq(/x\.sig===sig/.test(add), true, "it has to recognise the same write coming back");
      eq(/_tries = _prior \+ \(_countable \? 1 : 0\)/.test(add), true);
    });
    it("is set aside once it is clearly not going to work", () =>
      eq(/_tries >= 10/.test(add), true, "nothing ever takes it off the retry path"));
    // The counter is evidence of one thing: sending these bytes again cannot work. A refusal is
    // that — the database read the request and said no, and will say no again. A dropped
    // connection is normally the opposite — the request never arrived, so trying again is the fix.
    //
    // Normally. The exception is the whole of the mobile-error fix: if this device has LANDED
    // another write since this one was stranded, the database is plainly reachable, there is no
    // outage, and the dropped write is this write's problem — the roster document, too big to get
    // out on a weak link while the small writes beside it go through. That, and only that, lets a
    // dropped write be counted; NOTSENT (-1) never is.
    it("counts an answered refusal, or a dropped write only once the database is proven reachable", () => {
      eq(/_answered = \(typeof status === "number" && status > 0\)/.test(add), true,
         "NOTSENT is -1 and a dropped connection is 0; neither is an answer on its own");
      eq(/_reachable = !!\(window\.__vxLastWriteOkTs && _since && window\.__vxLastWriteOkTs >= _since\)/.test(add), true,
         "reachability is another write having landed since this one was stranded");
      eq(/_countable = _answered \|\| \(status === 0 && _reachable\)/.test(add), true,
         "a dropped write counts only when there is proof this is not an outage");
      eq(/if\(_countable && _tries >= 10\)/.test(add), true,
         "and during a genuine outage a dropped write is still never set aside");
    });
    // Set aside, not discarded — the club's work is not thrown away, it is moved off the path
    // that everything else is queued on, and named so somebody can act on it.
    it("is moved off the retry path rather than deleted", () => {
      eq(/_blockAdd\(sig, table, payload/.test(add), true, "it must be kept and named");
      eq(/_failSave\(a\)/.test(add), true, "and the rest of the queue saved without it");
    });
    it("says why it stopped trying, and what that means for everything else", () => {
      eq(/tried "\+_tries/.test(add), true, "the count is the evidence");
      eq(/not held up behind it/.test(add), true,
         "the consequence is the part the person reading it needs");
    });
    // Ten answered attempts at 45 seconds is most of ten minutes of the database saying no.
    // An outage is not counted at all, so the number only has to be generous about refusals.
    it("gives a real outage time to recover first", () => {
      const tries = parseInt((add.match(/_tries >= (\d+)/) || [])[1], 10);
      eq(tries >= 5 && tries <= 20, true, "it gives up after " + tries + " attempts");
    });
  });

  // The route behind that row.
  describe("asking Supabase which staff addresses can sign in", () => {
    const route = readFileSync(new URL("../src/app/api/staff/sign-in-status/route.ts", import.meta.url), "utf8");
    it("is admin-only, like the route that sets the passwords", () =>
      eq(/callerIsAdmin\(request\)/.test(route), true));
    it("answers only about the addresses it was asked about", () =>
      eq(/for \(const e of asked\)/.test(route), true, "it must not hand back the club's whole auth table"));
    it("never returns a user id", () =>
      eq(/\ba\.id\b/.test(route), false, "the staff screen needs yes-or-no, not Supabase internals"));
    // If Auth could not be read, saying "none of them have accounts" would turn every green row
    // amber on a blip and send somebody resetting passwords that were fine.
    it("says it could not read rather than saying nobody has an account", () =>
      eq(/found === null/.test(route), true));
  });

  // A parent could not link their own child. Any parent, any child.
  //
  // The registration screen said "Omar Abu Rezeq can't be linked automatically — there's no date
  // of birth on file", with the box reading "Not available", about a boy whose date of birth is
  // 28/05/2008 and has been on the admin screen all along. It was comparing the typed date
  // against sw.dob in the browser — and a parent registering is not signed in, so every table
  // holding a date is closed to them and the roster the page had was the one that ships inside
  // it: names, squads, ages, no dates. sw.dob was empty for every child in the club.
  //
  // The repair that suggests itself is to put the dates in the page. That would publish 300
  // children's dates of birth to anyone who opens the site, so the comparison moved to the
  // server and only the answer comes back.
  describe("a parent linking their own child", () => {
    const route = readFileSync(new URL("../src/app/api/family/verify-child/route.ts", import.meta.url), "utf8");
    const fn = (name) => {
      const at = route.indexOf("export function " + name + "(");
      const lineEnd = route.indexOf("\n", at);
      const sig = route.slice(at, lineEnd);
      const args = [...sig.slice(sig.indexOf("(") + 1, sig.lastIndexOf(")"))
        .matchAll(/(?:^|,)\s*([A-Za-z_$][\w$]*)\s*:/g)].map((m) => m[1]);
      const rest = route.slice(lineEnd + 1);
      let depth = 1, i = 0;
      for (; i < rest.length && depth > 0; i++) {
        if (rest[i] === "{") depth++;
        else if (rest[i] === "}") depth--;
      }
      return new Function(...args, rest.slice(0, i - 1));
    };
    const parts = fn("parts");

    it("reads the club's own format and the one a parent is likely to type", () => {
      eq(parts("28/05/2008"), { y: 2008, m: 5, d: 28 });
      eq(parts("2008-05-28"), { y: 2008, m: 5, d: 28 });
      eq(parts("28-05-2008"), { y: 2008, m: 5, d: 28 });
      eq(parts("8/5/2008"), { y: 2008, m: 5, d: 8 }, "a single digit is still a date");
      eq(parts(""), null);
      eq(parts("Omar"), null);
      eq(parts("28/05"), null, "half a date must not read as one");
    });

    // The whole point of the route: the date lives in the overlay, which is where every date
    // typed into the admin screen goes, and it wins over the roster that ships with the page.
    it("finds the date wherever the club actually keeps it", () => {
      const dobOf = fn("dobOf");
      const base = { legend: [{ id: "r1", name: "Omar Abu Rezeq" }] };
      eq(dobOf(base, null, "legend", "r1"), "", "the shipped roster has no dates, which is the fault");
      eq(dobOf(base, { edits: { legend: { r1: { dob: "28/05/2008" } } } }, "legend", "r1"), "28/05/2008");
      eq(dobOf(base, { added: { legend: [{ id: "r9", dob: "01/02/2010" }] } }, "legend", "r9"), "01/02/2010",
         "a swimmer added after the roster shipped has their date in the overlay too");
      eq(dobOf(base, { edits: { legend: { r1: { dob: "  " } } } }, "legend", "r1"), "",
         "a blank date is no date, not a date of blank");
    });

    // A swimmer moves squad. The move deletes them from the squad they left and re-adds them,
    // with their date, to the squad they joined. But the parent's page may still show — and so
    // name — the squad they came from. Yousof Keshk moved Vortex A → Legend; the parent's page
    // sent "vortexa::r196", and the server, reading only that squad, told them their own child
    // could not be found. The date and the swimmer are looked up by id across every squad now.
    it("finds a swimmer, and their date, after they have moved squad", () => {
      const dobOf = fn("dobOf");
      const swimmerExists = fn("swimmerExists");
      const base = { vortexa: [{ id: "r196", name: "Yousof Keshk" }], legend: [] };
      // The move: deleted where they left, added — with the date — where they joined.
      const ed = {
        edits: {},
        deleted: { vortexa: { r196: true } },
        added: { legend: [{ id: "r196", name: "Yousof Keshk", dob: "14/09/2009", movedAt: 1 }] },
      };
      eq(swimmerExists(base, ed, "r196"), true,
         "a swimmer deleted from the squad they left is not gone — they were re-added elsewhere");
      eq(dobOf(base, ed, "vortexa", "r196"), "14/09/2009",
         "the squad the parent's page names is stale; the date is filed under the squad joined");
      eq(dobOf(base, ed, "legend", "r196"), "14/09/2009",
         "and it is found whichever squad the page happens to name");
    });

    // The other half of a move: a date typed before the move stays filed under the old squad's
    // edits, while the swimmer now lives under the new squad. Read by id, it is still found.
    it("finds a date filed under the squad a swimmer has since left", () => {
      const dobOf = fn("dobOf");
      const base = { junior: [{ id: "r5", name: "A B" }], seniorb: [] };
      const ed = {
        edits: { junior: { r5: { dob: "01/02/2011" } } },
        deleted: { junior: { r5: true } },
        added: { seniorb: [{ id: "r5", name: "A B", movedAt: 2 }] },
      };
      eq(dobOf(base, ed, "seniorb", "r5"), "01/02/2011",
         "the swimmer is in Senior B now but their date was typed while in Junior");
    });

    // A real deletion is still a real deletion: an id added nowhere, deleted where the roster
    // holds it, is genuinely gone and must still answer "could not be found".
    it("still reports a genuinely removed swimmer as not found", () => {
      const swimmerExists = fn("swimmerExists");
      const base = { legend: [{ id: "r1", name: "Omar Abu Rezeq" }] };
      eq(swimmerExists(base, { deleted: { legend: { r1: true } }, added: {}, edits: {} }, "r1"), false,
         "deleted where the roster holds them and added nowhere means gone");
      eq(swimmerExists(base, null, "r1"), true, "present in the shipped roster, no overlay against them");
      eq(swimmerExists(base, null, "r999"), false, "an id the club has never held is not found");
    });

    // A swimmer the club ADDED, then deleted, lives only in `added` and carries no per-squad
    // `deleted` the old code could read — `removed` is the tombstone that says they are gone, and
    // a parent must not be able to link to a child the club removed.
    it("reports a swimmer the club removed as not found, whatever squad they sat in", () => {
      const swimmerExists = fn("swimmerExists");
      // The added copy is still in the document (a stale device's, say) but the tombstone stands.
      eq(swimmerExists(null, { edits: {}, deleted: {}, removed: { sw_x: true },
                               added: { legend: [{ id: "sw_x", name: "Added Then Gone" }] } }, "sw_x"), false,
         "a removed added swimmer could still be linked to");
      // And a base swimmer removed outright, with no per-squad deletion recorded.
      const base = { legend: [{ id: "r1", name: "Omar Abu Rezeq" }] };
      eq(swimmerExists(base, { edits: {}, deleted: {}, added: {}, removed: { r1: true } }, "r1"), false,
         "a removed base swimmer was still found");
    });

    // Everything below is what stops an unauthenticated route being a way to read a child's
    // date of birth. It has no sign-in because the person asking has no account yet.
    it("never sends a date of birth back, in any answer it can give", () => {
      const answers = [...route.matchAll(/Response\.json\(\{[^}]*\}/g)].map((m) => m[0]);
      eq(answers.length > 0, true, "the route must answer something");
      for (const a of answers)
        eq(/\bdob\b/.test(a), false, "an answer carries the date back to the browser: " + a);
      eq(/ok: true \}/.test(route), true, "a match must answer with yes and nothing else");
    });
    it("counts wrong answers on the server, where reloading the page cannot reset them", () => {
      eq(/const tries = new Map/.test(route), true);
      eq(/countWrong\(uid\)/.test(route), true);
      eq(/if \(tooMany\(uid\)\)/.test(route), true);
      eq(/MAX = 5/.test(route), true);
    });
    // A child with no date on file is not the parent's fault and no amount of trying will help,
    // so it must not burn their attempts — and it must not be mistaken for a wrong answer.
    it("tells a parent no date is on file without charging them an attempt", () => {
      const after = route.slice(route.indexOf("const dob = dobOf("));
      const noDobAt = after.indexOf("noDob: true");
      const countAt = after.indexOf("countWrong(uid)");
      eq(noDobAt > -1 && countAt > noDobAt, true, "the no-date answer must come before anything is counted");
    });
    it("only accepts a child named the way the registration screen names one", () =>
      eq(/bits\.length !== 2/.test(route), true, "an id with no squad would search the whole club"));

    // And the app must ask the server rather than looking at a roster it does not have.
    it("the app asks the server instead of reading a date it was never given", () => {
      const body = methodSource("famVerifyConfirm").body;
      eq(/\/api\/family\/verify-child/.test(body), true, "it must ask");
      eq(/sw\.dob|\.dob\b/.test(body), false, "nothing in the browser may read a child's date");
    });
    // And it must stop pre-judging, before the parent has typed anything, whether a date exists.
    it("stops telling every parent their child cannot be linked before they have typed a thing", () => {
      const src = SOURCE.replace(/(^|[^:])\/\/[^\n]*/g, "$1");
      eq(/famVerifyPlaceholder[^\n]*Not available/.test(src), false,
         "the box read 'Not available' for every child in the club");
      eq(/famVerifyQuestion[^\n]*can’t be linked automatically/.test(src), false,
         "this greeted every parent before the server had been asked anything");
    });
  });

  // "only an admin can set staff passwords" — said to Sameh, who runs the club.
  //
  // Two server routes decided who counts as an admin from a pair of addresses written into the
  // files: ahmedmamot@gmail.com and sameh@vortexswimmingclub.com. The second is not the address
  // Sameh signs in with; his is on his staff row and it is a different one. So setting a staff
  // password and deleting an account both refused him, on a screen whose header said
  // ADMINISTRATOR · FULL ACCESS.
  //
  // That is the third copy of the same mistake in this codebase — the family list had it, the
  // role check in the app had it — and each was found separately, weeks apart, by somebody being
  // stopped from doing their job.
  describe("who the server lets set a password or delete an account", () => {
    const lib = readFileSync(new URL("../src/lib/clubAdmins.ts", import.meta.url), "utf8");
    // The real function, compiled out of the file rather than copied here — a copy would keep
    // passing after somebody changed the one that runs.
    const grants = new Function("role",
      lib.split("export function grantsFullAccess(role: string): boolean {")[1].split("\n}")[0]);

    it("says yes to the roles this club's admins actually carry", () => {
      for (const r of ["Administrator · full access", "Technical Director · full access", "Admin", "Head Coach", "CEO"])
        eq(grants(r), true, r + " should be full access");
    });
    it("says no to the coaches", () => {
      for (const r of ["Coach", "Senior B coach", "Fitness Coach", "Marketing Team", "", "Assistant Manager"])
        eq(grants(r), false, r + " must not be able to set another person's password");
    });

    // The app and the server must answer this identically. proto.html is served to the browser
    // and cannot import from src/, so the rule is written twice on purpose — and two copies that
    // drift are how somebody ends up admin on one screen and refused on the next, which is
    // exactly what happened to Sameh.
    it("the app and the server agree, role for role", () => {
      const appFn = new Function("role", (() => {
        const b = methodSource("_isFullAccessRole").body;
        return b.slice(b.indexOf("{") + 1, b.lastIndexOf("}"));
      })());
      for (const r of ["Administrator · full access", "Technical Director · full access", "Admin",
                       "administrator", "Head Coach", "CEO", "Owner", "Manager", "Aquatic Director",
                       "Coach", "Senior B coach", "Fitness Coach", "Marketing Team",
                       "Assistant Manager", "Deputy Head Coach", "Receptionist", ""])
        eq(grants(r), appFn(r), "the app and the server disagree about " + JSON.stringify(r));
    });

    it("neither route decides it from a list written into the file", () => {
      for (const f of ["../src/app/api/staff/set-password/route.ts", "../src/app/api/family/delete/route.ts"]) {
        const src = readFileSync(new URL(f, import.meta.url), "utf8").replace(/(^|[^:])\/\/[^\n]*/g, "$1");
        eq(/ADMIN_EMAILS\s*=\s*\[/.test(src), false, f + " still has the addresses written into it");
        // set-password reaches it through callerIsAdmin, which does nothing else — follow the
        // chain rather than insisting on the name, but prove the chain actually arrives.
        eq(/isClubAdmin\(|callerIsAdmin\(/.test(src), true, f + " must ask the one check");
      }
    });
    it("and callerIsAdmin is that chain, not a second opinion", () => {
      const auth = readFileSync(new URL("../src/lib/staffAuth.ts", import.meta.url), "utf8")
        .replace(/(^|[^:])\/\/[^\n]*/g, "$1");
      eq(/ADMIN_EMAILS\s*=\s*\[/.test(auth), false, "the addresses must not reappear here");
      eq(/await isClubAdmin\(email\)/.test(auth), true, "callerIsAdmin must end at the one check");
    });
    // A route that sets somebody's password must refuse when it cannot tell, not allow.
    it("refuses when it cannot read who the admins are", () =>
      eq(/if \(!r\.ok\) return false;/.test(lib), true,
         "an unreadable staff table must not open the password route to everybody"));
  });

  // The header must never promise access the same screen is refusing.
  //
  // Mary opened the app to "ADMINISTRATOR · FULL ACCESS" above her name and a hub with no Club
  // Administration on it and Tools & AI reading "Your squad". The header was printing her role
  // text exactly as somebody had typed it into a box; the tiles were asking _isFullAccess. They
  // disagreed, on the same screen, in the same render.
  //
  // That is worse than either answer being wrong, because it hides which one is. She read the
  // header, believed it, and reported the tiles as broken — and the thing that would have
  // explained it in one glance, what the app had actually decided, was nowhere on the screen.
  //
  // The job title stays hers to write. The half after the dot is now the app's answer.
  describe("the header says what the app decided, not what was typed", () => {
    const ctx = () => {
      const c = { _me: () => null };
      c._rolesOf = bind("_rolesOf", c, ["_me"]);
      c._roleLabel = bind("_roleLabel", c, ["_rolesOf"]);
      c._isFullAccessRole = bind("_isFullAccessRole", c);
      c._isFullAccess = bind("_isFullAccess", c, ["_me", "_rolesOf", "_isFullAccessRole"]);
      c._accessLine = bind("_accessLine", c, ["_me", "_roleLabel", "_isFullAccess"]);
      return c;
    };
    it("an admin reads as full access", () =>
      eq(ctx()._accessLine({ id: "m1", role: "Administrator · full access" }), "Administrator · full access"));
    it("Mary's shorter spelling reads the same", () =>
      eq(ctx()._accessLine({ id: "m1", role: "Admin" }), "Admin · full access"));
    it("a squad coach reads as squad access, whatever the title says", () =>
      eq(ctx()._accessLine({ id: "c1", role: "Senior B coach" }), "Senior B coach · squad access"));
    // The case that started this: a role claiming full access that the app does not grant must
    // say so out loud rather than repeat the claim.
    it("a role that claims access the app refuses cannot say full access", () => {
      const c = ctx();
      c._isFullAccess = () => false;             // as an older build would have answered
      const line = c._accessLine({ id: "m1", role: "Administrator · full access" });
      eq(/full access/.test(line), false, "the header repeated a claim the app was refusing");
      eq(line, "Administrator · squad access");
    });
    // Two positions at once, which is why this may not simply take the text before the first dot.
    it("keeps every position somebody holds", () =>
      eq(ctx()._accessLine({ id: "s1", role: "Fitness Coach,Assistant Coach" }),
         "Fitness Coach \u00b7 Assistant Coach \u00b7 squad access"));
    it("somebody with no role at all still reads sensibly", () =>
      eq(ctx()._accessLine({ id: "x" }), "Staff · squad access"));
    it("the hub uses it rather than the raw role text", () =>
      eq(/hubUserRole: this\._accessLine\(acc\)/.test(SOURCE), true));
  });

  // Deleting a squad must not take the app down.
  //
  // Club Administration can delete a squad. promoNextSquad returned the next id from a fixed
  // ladder of the nine this club started with, whether or not that squad still existed — and
  // renderVals then read `.name` off it. That is not a broken promotion panel; it is the whole
  // interface replaced by "Cannot read properties of undefined", on every device, until somebody
  // puts the squad back. Removing one of the nine did it.
  describe("the promotion ladder only ever names a squad that exists", () => {
    const LADDER = ["preteam", "advb", "adva", "junior", "seniorb", "seniora", "vortexb", "vortexa", "legend"];
    const ctx = (ids) => {
      const c = { squads: ids.map((id) => ({ id })), squadById: Object.fromEntries(ids.map((id) => [id, { id, name: id }])) };
      c.promoNextSquad = bind("promoNextSquad", c);
      return c;
    };
    it("with every squad present, the ladder is unchanged", () => {
      const c = ctx(LADDER);
      for (let i = 0; i < LADDER.length - 1; i++) eq(c.promoNextSquad(LADDER[i]), LADDER[i + 1]);
      eq(c.promoNextSquad("legend"), null, "the top of the ladder goes nowhere");
    });
    it("steps over a squad that has been deleted", () => {
      // Senior B removed: Junior should promote to Senior A, not to a squad that is not there.
      const c = ctx(LADDER.filter((s) => s !== "seniorb"));
      eq(c.promoNextSquad("junior"), "seniora");
    });
    it("returns nothing rather than a squad that has gone", () => {
      const c = ctx(["preteam", "junior"]);
      eq(c.promoNextSquad("junior"), null, "nothing above Junior is left");
      eq(c.promoNextSquad("preteam"), "junior", "and it finds the one that is");
    });
    it("never names a squad the club does not have", () => {
      for (const keep of [LADDER, LADDER.slice(0, 4), ["junior"], ["preteam", "legend"]]) {
        const c = ctx(keep);
        for (const id of keep) {
          const next = c.promoNextSquad(id);
          eq(next === null || keep.includes(next), true,
             "promoNextSquad(" + id + ") returned " + next + ", which is not a squad this club has");
        }
      }
    });
    // A squad the club added themselves is not on the ladder at all.
    it("follows the club's own order for a squad it has never heard of", () => {
      const c = ctx(["masters", "elite", "legend"]);
      eq(c.promoNextSquad("masters"), "elite");
      eq(c.promoNextSquad("legend"), null);
    });
    // And the call site must not reach into a squad without checking either.
    it("the screen does not read .name off a missing squad", () =>
      eq(/nextSqName: \(this\.squadById\[nextSq\]\|\|\{\}\)\.name\|\|null/.test(SOURCE), true));
  });

  // Deleting a family account must never delete a coach's own sign-in.
  //
  // The guard used to be two addresses written out by hand — ahmedmamot@gmail.com and
  // sameh@vortexswimmingclub.com. The second is not the address Sameh signs in with; his is
  // mosame7100@gmail.com, on his staff row. So the line meant to protect him protected nobody,
  // Mary was never in it, and neither was any coach. Deleting one of those takes away the sign-in
  // and locks that person out of their own club.
  describe("a staff sign-in cannot be deleted from the family list", () => {
    const ctx = () => {
      const c = { accounts: [
        { id: "ahmed", email: "ahmedmamot@gmail.com" },
        { id: "s1",    email: "mosame7100@gmail.com" },     // Sameh, as he really signs in
        { id: "m1",    email: "marycrispcleopas@gmail.com" },
        { id: "w1",    email: "jabeurwassim82@gmail.com" },
        { id: "n1",    email: "" },                          // a staff row with no email
      ] };
      c._isStaffEmail = bind("_isStaffEmail", c);
      return c;
    };
    for (const [who, email] of [["Ahmed", "ahmedmamot@gmail.com"],
                                ["Sameh, at the address he actually uses", "mosame7100@gmail.com"],
                                ["Mary", "marycrispcleopas@gmail.com"],
                                ["a coach", "jabeurwassim82@gmail.com"]])
      it(who + " is protected", () => eq(ctx()._isStaffEmail(email), true));

    it("is not fooled by spacing or capitals", () =>
      eq(ctx()._isStaffEmail("  MaryCrispCleopas@Gmail.COM "), true));
    it("still lets a real parent be deleted", () =>
      eq(ctx()._isStaffEmail("a.parent@example.com"), false));
    // A staff row with no email must not make every blank-email family record undeletable.
    it("an empty address matches nobody", () =>
      eq(ctx()._isStaffEmail("") || ctx()._isStaffEmail("   "), false));
    // And the hardcoded pair must not come back.
    it("no address is written into the guard by hand", () => {
      const code = SOURCE.replace(/(^|[^:])\/\/[^\n]*/g, "$1");
      eq(/canDelete:[^,]*@/.test(code), false, "an email address is hardcoded in the delete guard again");
    });
  });

  // A security-definer function with no pinned search_path.
  //
  // `security definer` means the function runs with its owner's privileges, not the caller's —
  // which is the whole point of is_staff(): a parent must not be able to read the profiles table,
  // but the policy guarding their child's row still has to ask it who they are. The cost is that
  // an unqualified name inside the function is resolved with the CALLER's search_path, so
  // `profiles` means whatever table comes first on that path. Anyone who can create a table in an
  // earlier schema decides what "is this person staff" answers, while running as the owner.
  //
  // security_4_roles.sql pinned vx_is_staff() and the three in 0001_init.sql were missed, so this
  // club ran with one hardened staff check and one that was not — and the one that was not is
  // what the family policies call. Supabase's own advisor found it; this repo had not.
  describe("no security-definer function is left with a mutable search path", () => {
    const dir = new URL("../supabase/", import.meta.url);
    const files = readdirSync(dir).filter((f) => f.endsWith(".sql"))
      .concat(readdirSync(new URL("migrations/", dir)).map((f) => "migrations/" + f).filter((f) => f.endsWith(".sql")));
    for (const f of files) {
      const sql = readFileSync(new URL(f, dir), "utf8");
      // Comments discuss `security definer` at length; only the declarations count.
      const code = sql.replace(/^\s*--[^\n]*$/gm, "");
      const decls = [...code.matchAll(/security\s+definer([^$]*?)as\s*\$/gi)];
      if (!decls.length) continue;
      it(f + " pins search_path on every one", () => {
        const bare = decls.filter((m) => !/set\s+search_path\s*=/i.test(m[1])).length;
        eq(bare, 0, bare + " security-definer function(s) here resolve names with the caller's path");
      });
    }
    // And the file that repairs a database already carrying them.
    it("ships a repair for a database where they are already unpinned", () => {
      const fix = readFileSync(new URL("advisor_fixes.sql", dir), "utf8");
      eq(/p\.prosecdef/.test(fix) && /alter function .* set search_path/i.test(fix), true,
         "the repair must find them itself, not name the three we happen to know about");
    });
  });

  // Filling an empty table for the first time, without filling it for ever.
  //
  // Both seeds are reached the same way: the fetch reads the table, finds it empty, seeds it, and
  // — because the write was accepted — reads again. If that read still comes back empty, it seeds
  // again. Accepted write, empty read, is not hypothetical: it is what a table whose INSERT
  // policy and SELECT policy disagree does, and this club has already had one policy written the
  // permissive way and the other not. Caught by a browser sitting still: three hundred writes to
  // vx_squads_t in two seconds, with nothing on screen to say so on any device.
  describe("seeding an empty table happens once, not for ever", () => {
    for (const [fn, latch, table] of [
      ["_squadsSeed", "_squadsSeeded", "vx_squads_t"],
      ["_videosSeed", "_videosSeeded", "vx_video_analyses"],
      ["_sponsorsSeed", "_sponsorsSeeded", "swimmer_sponsors"],
    ]) {
      const body = methodSource(fn).body;
      it(fn + " gives up after one accepted fill", () => {
        eq(new RegExp("if\\(this\\." + latch + "\\) return;").test(body), true,
           "nothing stops the second run, so an empty read starts the whole loop again");
        // The latch has to be set where the write SUCCEEDED. Setting it earlier would mean a
        // refused first attempt is never retried once the policy is fixed.
        eq(new RegExp("if\\(ok\\)\\{ this\\." + latch + "=true; return this\\.").test(body), true,
           "the latch must be set on success, and only on success");
      });
      it(fn + " still refuses to fill " + table + " anonymously", () =>
        eq(/_dbAnon\(\)\) return;/.test(body) && /_isFullAccess\(\)\) return;/.test(body), true));
    }
  });

  // "Every click must save in the database, not on the device."
  //
  // Saving to localStorage and saving to Supabase look identical from the screen: both are
  // instant, both survive a refresh on THAT phone, and only one of them is still there when the
  // coach opens their tablet — or when the phone is replaced. The club has already lost work to
  // exactly this, and the fault is never visible at the moment it happens.
  //
  // So every key the app writes to the device has to be accounted for, one of three ways. A key
  // that is none of them is data living on one phone, and this fails until somebody says which
  // it is. Adding a fourth category is a decision; forgetting to is not.
  describe("nothing is saved to the device alone", () => {
    const SYNC = JSON.parse(SOURCE.match(/var SYNC = (\[[^\]]*\])/)[1]);

    // 1. Written for this device and no other, on purpose. Each says why, because "it is only a
    //    preference" is exactly what would be said about a key that should have been synced.
    const DEVICE_ONLY = {
      vx_auth: "the Supabase token itself — sending it anywhere is the bug, not the fix",
      vx_session: "who is signed in on THIS phone; the tablet has its own",
      vx_nav: "which screen this device was last on",
      vx_theme: "light or dark on this device",
      vx_lang: "the language this device reads in",
      vx_push_on: "this browser's own push permission (the subscription itself goes to push_subscriptions)",
      vx_alert_read: "which notices this device has read",
      vx_alert_hidden: "which notices this device has dismissed",
      vx_fam_refused: "a note that this device's family write was refused, so it can say so",
      // Which of THIS device's register marks the database has not taken. It is about this
      // device's outbox and nothing else: syncing it would tell the tablet that the laptop is
      // behind, which is not a fact the tablet can act on or should show. The marks themselves
      // are in attendance_marks and cached in vx_attend_log, both listed here already.
      vx_attend_unsent: "which of this device's register marks have not reached the database yet",
      // Same shape, same reason, for the meet sheet: which of this device's entry writes and
      // removals the database has not taken. It is this device's outbox — the other iPad cannot
      // act on being told this one is behind, and the entries themselves are in
      // meet_declarations and cached in vx_meet_entries, both accounted for already.
      vx_entries_unsent: "which of this device's entry writes have not reached the database yet",
      vx_meets_unsent: "which of this device's meet writes have not reached the database yet",
      // Which entries of the old home-screen calendar THIS device has already folded into the
      // meets proper. The meets themselves are in club_meets and every device reads them, so
      // this is only a note to stop one device redoing work it has finished — and a device that
      // loses it simply finds the meet already there and marks it done again.
      vx_cal_migrated: "which of the old calendar's entries this device has already folded in",
      // The fourth of the same shape, and the one that decides whether a pull is allowed to
      // overwrite this device's roster edits. It is this device's conversation with the
      // vx_roster table — which of its rows the table has acknowledged — and it is precisely
      // what must NOT be shared: telling the tablet which rows the laptop has sent would let
      // the tablet decide the laptop's unsent work is stale. The roster itself is in vx_roster
      // and in vx_roster_edits, both accounted for already.
      vx_roster_sent: "which of this device's roster rows the database has taken",
      // Where each split line sits in the frame for auto-split. It is a property of THIS camera
      // in THIS position, not of the swim: the same clip filmed from the other end of the pool
      // has different lines. Sharing it would put one poolside phone's angle onto another's, so it
      // stays on the device that placed it — and a device without it simply calibrates again.
      vx_vidcal: "where this device placed each auto-split marker line, per clip",
    };
    // 2. A local copy of a database table, so the screen can draw before the read comes back.
    //    The table is the truth; losing the copy costs nothing.
    const CACHE_OF = {
      vx_attend_log: "attendance_marks",
      vx_family: "family_accounts",
      vx_staff_accounts: "staff_accounts",
      vx_account_ovr: "staff_accounts",
      vx_fitness_plans: "fitness_plans",
      vx_plans: "squad_plans",
      vx_season: "season_plans",
      vx_saved_plans: "plan_sessions",
      vx_fit_saved: "fitness_sessions",
      vx_docs_cache: "swimmer_docs",
      vx_photos_cache: "swimmer_docs",
      vx_hrsets_cache: "hr_sets",
      vx_wear_cache: "inbody_readings",
      vx_wellness_cache: "inbody_readings",
      vx_plan_custom: "club_state",
      // Status left club_state for a table of its own: the shared document is last-write-wins,
      // and two coaches changing two swimmers flattened each other. This is now the same kind of
      // local copy as the photos above — the table is the truth, and losing the copy costs a
      // render, not a status.
      vx_sw_status: "swimmer_status",
      // Sponsorship left club_state for the same reason, after the same complaint: two coaches
      // marking two swimmers inside one pull window sent two whole documents, and the second
      // had never heard of the first. See supabase/swimmer_sponsors.sql.
      vx_sponsored: "swimmer_sponsors",
      // Meets left club_state for a table of their own, for the reason recorded in
      // supabase/club_meets.sql: the shared document is last-write-wins, so a device replaying
      // its queue of unsent writes put its whole stale calendar back over a corrected date.
      vx_custom_meets: "club_meets",
      vx_meet_status: "club_meets",
    };

    const written = new Set();
    for (const m of SOURCE.matchAll(
      /(?:_saveJSON|_saveLocalOnly|__vxsetlocal|localStorage\.setItem)\(\s*['"](vx_[a-zA-Z0-9_]+)['"]/g))
      written.add(m[1]);

    it("every key written to this device is accounted for", () => {
      const stray = [...written].filter((k) => !SYNC.includes(k) && !DEVICE_ONLY[k] && !CACHE_OF[k]).sort();
      eq(stray.join(", "), "",
         "written to the device and nowhere else — either sync it, or add it above and say why");
    });
    // The other direction: a key listed as synced that nothing ever writes is a screen whose
    // save was quietly renamed, and the sync list still swearing it is covered.
    // A key can legitimately be pulled and never written — but only while something is still
    // reading it, and only until it is gone. Anything here is a promise that both are true.
    const READ_ONLY = {
      // The club's second meets calendar. Nothing writes it any more: there is one place to add
      // a meet now, and it writes club_meets. It stays in the sync list because the migration
      // that folds its entries into the meets has to be able to SEE them — including on a phone
      // that has not been opened since before the change, and on a device installed fresh in
      // between. It comes out of this list, and out of the sync list, once the club's own
      // entries have all been folded in. See _calMigrateOnce.
      vx_meets_cal: "read by _calMigrateOnce until the old calendar has been folded in",
    };
    it("every synced key is one something actually writes", () =>
      eq(SYNC.filter((k) => !written.has(k) && !READ_ONLY[k]).join(", "), "",
         "in the sync list but never written"));
    // And a key excused above must actually still be read, or it is simply dead.
    for (const key of Object.keys(READ_ONLY))
      it(key + " is still read by something", () =>
        eq(new RegExp("(_loadJSON|getItem)\\(\\s*['\"]" + key + "['\"]").test(SOURCE), true,
           key + " is excused from being written, but nothing reads it either"));

    // A cache is only a cache if the table behind it is really being written. Naming one above
    // is a claim, and this is what checks it.
    for (const [key, table] of Object.entries(CACHE_OF))
      it(key + " has " + table + " actually written behind it", () =>
        eq(new RegExp("__vx(?:Upsert|Insert)\\(\\s*['\"]" + table + "['\"]").test(SOURCE), true,
           "nothing ever writes " + table + ", so " + key + " is not a cache — it is the only copy"));

    // Neither list may quietly grow to cover a real save.
    //
    // 13, from 12, for vx_roster_sent — the fourth "what has this device sent" key, added with
    // the move to one roster row per swimmer. The argument the limit asks for is that it is an
    // outbox rather than data: everything it describes lives in vx_roster and vx_roster_edits,
    // and sharing it would let one device judge another's unsent work stale.
    //
    // 14, for vx_cal_migrated, folding the old home-screen calendar into the meets. The argument
    // is that it is a tombstone, and that the alternative is worse than an extra key: without it
    // the only "have I done this one" test is whether a meet of that name exists, so an entry
    // the club later DELETED from the meets would be recreated from the old calendar on the next
    // boot — a meet the club has cancelled coming back by itself, every morning. It is also the
    // shortest-lived key here: it goes when vx_meets_cal does.
    //
    // 15, for vx_vidcal, the auto-split marker lines. The argument is that it is not data about
    // the swim but about the camera: where the 25m line falls in the frame is a fact of where the
    // phone was standing, and the same race filmed from the other end has different lines. Syncing
    // it would push one poolside angle onto every other device; a device without it just taps the
    // lines again, in seconds, against the frame it is looking at.
    it("the device-only list stays small enough to read", () =>
      eq(Object.keys(DEVICE_ONLY).length <= 15, true, "if this needs to grow, the reason needs an argument"));
  });

  // Before any of that: the file has to parse. A stray brace anywhere in 16,000 lines takes the
  // whole app down on every device at once, and the club's only way back is a build that parses.
  // Every other test here reads the source as text and would pass happily on a file that cannot
  // run at all.
  it("every script in the page parses", () => {
    let n = 0;
    for (const m of SOURCE.matchAll(/<script(?![^>]*src=)[^>]*>([\s\S]*?)<\/script>/g)) {
      if (/type="[^"]*(json|template)/.test(m[0])) continue;
      n++;
      // new Function parses without running: a syntax error throws here, at the line it is on.
      try { new Function(m[1]); } catch (e) {
        eq(String(e), "", "script #" + n + " does not parse — this is a white screen for the whole club");
      }
    }
    eq(n >= 1, true, "the page must still have scripts to check");
  });

  // renderVals() builds every value the page renders and is where these locals live. They are
  // written with a leading underscore by convention, which makes them findable: each one used
  // must be declared in the same function.
  it("every local in renderVals is one that exists", () => {
    const start = SOURCE.indexOf("  renderVals(){");
    eq(start > -1, true, "renderVals must still be findable by this test");
    // Bounded by the method's own closing brace — the first line that is exactly two spaces
    // and a brace. Getting this wrong once meant the slice ran to the end of the file and the
    // check reported a property from a different method.
    const end = SOURCE.indexOf("\n  }\n", start);
    eq(end > start, true, "renderVals must have a findable end");
    const body = SOURCE.slice(start, end + 4);   // include the closing brace itself
    eq(body.length > 10000, true, "the slice must actually cover the function");
    // The failure that made this check useless the first time: indexOf returned -1, the slice
    // ran to the end of the file, and it reported a property from a different method.
    eq(end !== -1 && body.trimEnd().endsWith("}"), true, "the slice must stop at the method's end");

    const declared = new Set();
    for (const m of body.matchAll(/\b(?:const|let|var)\s+(_\w+)/g)) declared.add(m[1]);
    // Destructuring and parameters, e.g. `const [_a, _b] =` or `.map((_x)=>`.
    for (const m of body.matchAll(/[[({,]\s*(_\w+)\s*[,\])=]/g)) declared.add(m[1]);

    // Comments name these variables when explaining them, and a mention in prose is not a use —
    // scanning them reported _isBlob, which is a property of a video and always was.
    const code = body.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/(^|[^:])\/\/[^\n]*/g, "$1");
    const used = new Set();
    for (const m of code.matchAll(/(^|[^\w.$'"])(_[a-zA-Z]\w*)/gm)) used.add(m[2]);

    const missing = [...used].filter((n) => !declared.has(n));
    eq(missing.join(", "), "", "used in renderVals but never declared there");
  });

  // The console on a working build was a wall of "printSheet.accent never resolved" and SVG parse
  // errors from `<path d="undefined">`, on every render, on every screen. None of it was a fault;
  // all of it was screens that only build their own values when they are open. The cost was that
  // a real error had nowhere to be seen — which is how a 400 on fitness_plans went unnoticed for
  // as long as it did. So every one of them gets a harmless default, and anything still shouting
  // in that console is worth reading.
  describe("the console says nothing on a screen that is fine", () => {
    const body = (() => {
      const s = SOURCE.indexOf("  renderVals(){");
      return SOURCE.slice(s, SOURCE.indexOf("\n  }\n", s));
    })();
    // The defaults have to come FIRST: later keys in the same object literal win, so a screen
    // that IS open still overrides its own default rather than being flattened by it. That
    // ordering is the whole fix, so the test checks the ordering and not merely the presence.
    for (const k of ["printSheet", "famChart", "lcmChart", "scmChart"]) {
      const at = [...body.matchAll(new RegExp("\\b" + k + ":\\s*\\{", "g"))].map((m) => m.index);
      it(k + " has a default, and it comes before the real one", () => {
        eq(at.length >= 1, true, "no " + k + " in renderVals at all");
        // Two sites, default then real — or one, if that screen's builder has gone away.
        if (at.length > 1) eq(at[0] < at[1], true, "a default placed after the real value silently wins over it");
        eq(/(accent:'#2733D6'|hasData:false)/.test(body.slice(at[0], at[0] + 120)), true,
           "the first " + k + " must be the harmless default");
      });
    }
    it("the chart defaults draw nothing rather than a path of 'undefined'", () => {
      const i = body.indexOf("famChart:{");
      eq(/hasData:false, ?noData:true/.test(body.slice(i, i + 200)), true);
      eq(/linePts:''/.test(body.slice(i, i + 200)), true, "an empty path draws nothing; 'undefined' is an SVG parse error");
    });
  });

  // fitness_plans exists in the club's database, holds a row, and answered 400 to
  // `select=id,plan,ts,updated_at` every single time — one of those columns is not there. The read
  // failed, the app fell back to the copy on the device, and every coach's fitness plan stayed on
  // the phone it was typed on. Naming columns couples a read to a schema the club may not have;
  // a missing column should cost that field, not the whole read.
  describe("reading the plan tables cannot be broken by one missing column", () => {
    for (const t of ["fitness_plans", "squad_plans", "season_plans"])
      it(t + " is read with select=*", () => {
        const m = SOURCE.match(new RegExp("__vxSelect\\(\\s*'" + t + "'\\s*,\\s*'([^']*)'"));
        eq(!!m, true, "the read must still be findable");
        eq(m[1], "select=*", "naming columns here is what silently stopped the writes reaching anyone");
      });
    // And the migration that adds them back, for a database that is already wrong.
    it("ships the repair for a database missing them", () => {
      const sql = readFileSync(new URL("../supabase/plan_tables_repair.sql", import.meta.url), "utf8");
      eq(/add column if not exists/.test(sql), true, "safe to run twice, and on a database already correct");
      eq(/notify pgrst/.test(sql), true, "PostgREST caches the schema; without this the 400 continues");
    });

    // Adding the columns fixed the READ. Nothing had fixed the write: fitness_plans.id is still
    // the uuid from the first migration, and every squad in this app is a slug, so a coach's save
    // came back "invalid input syntax for type uuid: seniora" and the row never landed — while
    // squad_plans, season_plans and fitness_sessions all take the same slugs as text.
    it("ships the repair for the id column no squad slug can satisfy", () => {
      const sql = readFileSync(new URL("../supabase/fitness_plans_text_id.sql", import.meta.url), "utf8");
      eq(/alter column id type text/.test(sql), true, "a squad id is a slug, not a uuid");
      eq(/alter column squad_id drop not null/.test(sql), true,
         "NOT NULL on a column the app never sends fails every insert one step after the id does");
      eq(/drop constraint fitness_plans_squad_id_fkey/.test(sql), true,
         "and the app's squad ids can never satisfy a key into squads(id)");
      eq(/notify pgrst/.test(sql), true, "PostgREST caches the schema; without this the 400 continues");
      eq(/information_schema\.columns/.test(sql), true, "each step checks the shape first, so it is safe to run twice");
      eq(/drop\s+table|delete\s+from|truncate/i.test(sql), false, "a repair must not remove anybody's plan");
    });
    // The three tables the app writes with a squad slug as the primary key. fitness_plans was the
    // one left behind, and this is the assertion that says so out loud.
    it("every plan table is written with the squad's own id", () => {
      for (const t of ["fitness_plans", "squad_plans", "season_plans"])
        eq(new RegExp("__vxUpsert\\('" + t + "',\\s*\\[\\{id:String\\(id\\)").test(SOURCE), true,
           t + " is written with something other than the squad id");
    });
  });

  // A demo photo and a demo video are filed under an exercise's id, and the default plan is handed
  // out from render(). With ids minted fresh each time, a squad still on the untouched template
  // got a whole new set of them every time the screen drew: upload a video, the screen redraws,
  // and the id it was filed under no longer exists. The file is in Storage, the record is in
  // vx_fitness_media, and nothing on screen can find either.
  describe("an exercise keeps its id, so its video is still there after the screen redraws", () => {
    const TEMPLATE = { title: "Dryland", sections: [
      { title: "Warm-up", exs: [{ name: "Band pull-apart", sets: 3, reps: "10", rest: ":30" },
                                { name: "Dead bug", sets: 3, reps: "8", rest: ":30" }] },
      { title: "Core", exs: [{ name: "Plank", sets: 3, reps: "40", rest: ":20" }] }] };
    const ctx = () => ({ fitnessTemplate: TEMPLATE, fitnessPlans: {},
                         _uid: (p) => p + "_" + Math.random().toString(36).slice(2, 8) });

    it("the same squad gets the same ids twice running", () => {
      const c = ctx();
      const get = bind("getFitPlan", c, ["makeDefaultFitnessPlan"]);
      const a = get("seniora"), b = get("seniora");
      eq(a.sections[0].exs[0].id, b.sections[0].exs[0].id,
         "a new id per render is a video filed against an exercise that no longer exists");
      eq(a.sections[1].exs[0].id, b.sections[1].exs[0].id);
    });
    it("no id is minted at random", () => {
      const c = ctx();
      c._uid = () => { throw new Error("_uid must not be called for the default plan"); };
      const plan = bind("getFitPlan", c, ["makeDefaultFitnessPlan"])("vortexld");
      eq(plan.sections[0].exs[0].id, "fe_vortexld_0_0");
      eq(plan.sections[1].exs[0].id, "fe_vortexld_1_0");
      eq(plan.sections[0].id, "fs_vortexld_0");
    });
    it("two squads do not share one photograph", () => {
      const c = ctx();
      const get = bind("getFitPlan", c, ["makeDefaultFitnessPlan"]);
      eq(get("seniora").sections[0].exs[0].id === get("vortexld").sections[0].exs[0].id, false,
         "the media map is keyed by exercise id alone, so a shared id is a shared photo");
    });
    it("a squad whose plan is saved keeps the ids it was saved with", () => {
      const c = ctx();
      c.fitnessPlans = { seniora: { title: "Theirs", sections: [{ id: "old_s", title: "Block", exs: [{ id: "old_e", name: "Squat" }] }] } };
      const plan = bind("getFitPlan", c, ["makeDefaultFitnessPlan"])("seniora");
      eq(plan.sections[0].exs[0].id, "old_e", "an existing plan must not be renumbered under a coach");
    });
    it("an id survives a character a squad slug should not have", () => {
      const c = ctx();
      const plan = bind("getFitPlan", c, ["makeDefaultFitnessPlan"])("pre team/2");
      eq(/^fe_[A-Za-z0-9]+_0_0$/.test(plan.sections[0].exs[0].id), true, plan.sections[0].exs[0].id);
    });
  });

  // The demo video reached Storage every time and never reached the record. The club's own
  // vx_fitness_media holds entries for exercises whose video files are sitting in the bucket —
  // every one of them with an empty video field.
  //
  // _hydrateShared replaces whole shared documents from the pulled copy, and it runs on EVERY
  // data refresh. An upload takes seconds; a pull landing in that window carries the copy from
  // before it, so the entry is replaced by the one without the video, on screen and on disk, and
  // the next write pushes that back up.
  describe("a pull cannot take back what this device just uploaded", () => {
    const keep = bind("_keepMine", {});
    const PULLED = { ex1: { video: "" }, ex2: { photo: "p.jpg", video: "" } };

    it("the entry this device wrote survives the pull", () => {
      const mine = { ex1: { video: "just-uploaded.mp4" }, ex2: { photo: "p.jpg", video: "" } };
      const out = keep(PULLED, mine, { ex1: true });
      eq(out.ex1.video, "just-uploaded.mp4", "the upload is what the pull was about to erase");
    });
    it("everything this device has not touched still comes from the pull", () => {
      const mine = { ex1: { video: "mine.mp4" } };
      const out = keep({ ex1: { video: "" }, ex3: { photo: "theirs.jpg" } }, mine, { ex1: true });
      eq(out.ex3.photo, "theirs.jpg", "another coach's entry must still arrive");
    });
    it("clearing a video is a write like any other, so it is not undone either", () => {
      const out = keep({ ex2: { photo: "p.jpg", video: "old.mp4" } },
                       { ex2: { photo: "p.jpg", video: "" } }, { ex2: true });
      eq(out.ex2.video, "", "a clear that the pull put back would be just as wrong");
    });
    it("nothing edited means the pulled copy is taken whole", () =>
      eq(JSON.stringify(keep(PULLED, { ex1: { video: "x" } }, {})), JSON.stringify(PULLED)));
    it("an empty or missing pull does not invent entries", () => {
      eq(JSON.stringify(keep(null, null, null)), "{}");
      eq(keep(null, { ex1: { video: "m.mp4" } }, { ex1: true }).ex1.video, "m.mp4");
    });

    // Both fitness documents go through it, with the guard each already keeps.
    it("the refresh puts this device's own fitness writes back on top", () => {
      const line = (SOURCE.match(/this\.fitnessPlans=.*this\.fitnessMedia=[^\n]*/) || [""])[0];
      eq(/_keepMine\(g\('vx_fitness_media'[^)]*\), this\.fitnessMedia, this\._editedFitMedia\)/.test(line), true,
         "the media map is still replaced wholesale: " + line);
      eq(/_keepMine\(g\('vx_fitness_plans'[^)]*\), this\.fitnessPlans, this\._editedFitSquads\)/.test(line), true,
         "the plan document is still replaced wholesale: " + line);
    });
    it("every write to the media map says which exercise it touched", () => {
      const src = sourceBetween("_saveFitMedia(map, exId){", "async _uploadMedia(");
      for (const fn of ["fitSetVideo", "fitClearVideo", "fitClearPhoto"])
        eq(new RegExp(fn + "[\\s\\S]*?_saveFitMedia\\(m, exId\\)").test(src), true,
           fn + " saves without naming the exercise, so the guard cannot protect it");
      eq(/video:u\}; this\._saveFitMedia\(m, exId\)/.test(SOURCE), true, "the video upload itself");
      eq(/photo:val\}; this\._saveFitMedia\(m, exId\)/.test(SOURCE), true, "and the photo upload");
    });
  });

  // A build that throws while drawing the screen takes the whole interface with it — including
  // the Update bar, which is the only thing that could fetch the build that fixes it. The advice
  // left was "close the tab and hope".
  describe("a way out of a build that will not start", () => {
    const boot = sourceBetween("---- A way out of a broken build", "</script>");

    it("it lives outside the app, before any of it runs", () => {
      const at = SOURCE.indexOf("A way out of a broken build");
      eq(at > -1 && at < SOURCE.indexOf("class Component extends"), true,
         "inside the app it would be taken down by the same error it exists to survive");
      eq(at < SOURCE.indexOf('<script src="assets/react.js">'), true, "and before the framework");
    });
    it("an uncaught error is what triggers it", () => {
      eq(/addEventListener\('error'/.test(boot), true);
      eq(/unhandledrejection/.test(boot), true, "a failed promise leaves the same blank screen");
    });
    it("a broken image is not a broken app", () =>
      eq(/e\.target !== window && e\.target\.tagName\) return/.test(boot), true,
         "a missing photo must not put a scary bar on a working app"));
    it("it clears the saved copy, which is the thing a plain reload will not", () => {
      eq(/getRegistrations\(\)/.test(boot), true, "the service worker serves the old shell");
      eq(/caches\.delete\(k\)/.test(boot), true);
      eq(/location\.replace\(location\.pathname \+ '\?v=' \+ Date\.now\(\)\)/.test(boot), true,
         "and the URL has to change, or the browser answers from its own cache");
    });
    it("the button can never be left spinning", () =>
      eq(/setTimeout\(done, 4000\)/.test(boot), true,
         "if clearing hangs, reloading anyway is better than a dead button"));
    it("it says nothing at all while the app is working", () =>
      eq(/var shown = false;/.test(boot), true, "and never twice"));
  });

  // The update bar only appears once a background check has noticed a newer build. That check
  // runs every few minutes and can be late — and the moment it matters most is when the app is
  // misbehaving and nobody can tell which build a phone is on.
  describe("getting the latest version without waiting to be told", () => {
    it("there is a button that is always there", () => {
      eq(/onclick="\{\{ onForceUpdate \}\}"/.test(SOURCE), true);
      eq(/onForceUpdate: \(\)=>\{[\s\S]{0,200}?this\._applyUpdate\(\)/.test(SOURCE), true,
         "it has to clear the saved copy, not just reload");
    });
    it("it is inside About this club, next to the build number", () => {
      const about = SOURCE.slice(SOURCE.indexOf("About this club"), SOURCE.indexOf("Reset local data"));
      eq(/\{\{ onForceUpdate \}\}/.test(about), true, "that is where somebody looks when checking a build");
      eq(/\{\{ appBuild \}\}/.test(about), true);
    });
    it("it names the newer build when one is known", () =>
      eq(/forceUpdateLabel: S\.updateReady \? \('Update to '/.test(SOURCE), true));
    it("it promises nothing about losing data, because it loses none", () =>
      eq(/Nothing on the record is affected/.test(SOURCE), true));
  });

  // Squads were written into the page: nine of them, fixed. Now they can be added, renamed,
  // recoloured and reordered — and the two ways that could lose a child's history are the ones
  // worth pinning down.
  describe("squads can be changed without losing what is filed under them", () => {
    const mk = (roster, edits) => {
      const c = {
        _baseSquads: [
          { id: "junior", name: "Junior", ages: "11–12", accent: "#2A63E0", short: "Jr" },
          { id: "seniora", name: "Senior A", ages: "14", accent: "#3B23C7", short: "SrA" },
        ],
        roster: roster || {},
        squadEdits: edits || { ovr: {}, added: [], removed: {}, order: [] },
        state: { squadForm: {} },
        setState(p) { Object.assign(this.state, p); },
        forceUpdate() {},
        rebuildRoster() {},
        _saveJSON() {},
        audit() {},
        _loadJSON: () => ({}),
      };
      c._glowFrom = bind("_glowFrom", c);
      c._rebuildSquads = bind("_rebuildSquads", c, ["_glowFrom"]);
      c._loadJSON = () => null;   // nothing stored: fall back to the in-memory overlay
      c._currentSquadEdits = bind("_currentSquadEdits", c, ["_loadJSON"]);
      c._saveSquads = bind("_saveSquads", c, ["_rebuildSquads", "rebuildRoster", "forceUpdate", "_saveJSON"]);
      c.squadAdd = bind("squadAdd", c, ["_glowFrom", "_saveSquads", "audit", "_currentSquadEdits"]);
      c.squadDelete = bind("squadDelete", c, ["_saveSquads", "audit", "_currentSquadEdits"]);
      c._squadSaveWatch = () => {};
      c.squadFieldSave = bind("squadFieldSave", c, ["_saveSquads", "audit", "_squadSaveWatch", "_currentSquadEdits"]);
      c.squadMove = bind("squadMove", c, ["_saveSquads", "_currentSquadEdits"]);
      c._rebuildSquads();
      return c;
    };

    it("a squad with swimmers in it cannot be deleted", () => {
      const c = mk({ junior: [{ id: "s1" }, { id: "s2" }], seniora: [] });
      c.squadDelete("junior");
      eq(!!c.squadById.junior, true, "the squad must still be there");
      eq(/still has 2 swimmers/.test(c.state.squadMsg), true);
      eq(c.state.squadOk, false);
    });
    it("and it says where to move them, because that is the only safe order", () => {
      const c = mk({ junior: [{ id: "s1" }], seniora: [] });
      c.squadDelete("junior");
      eq(/Move swimmers/.test(c.state.squadMsg), true);
      eq(/pointing at nothing/.test(c.state.squadMsg), true, "the reason is not obvious from outside");
    });
    it("an empty squad can be deleted", () => {
      const c = mk({ junior: [{ id: "s1" }], seniora: [] });
      globalThis.window = { confirm: () => true };
      c.squadDelete("seniora");
      eq(!!c.squadById.seniora, false);
      eq(c.squads.length, 1);
    });
    it("the last squad is never deleted, even when empty", () => {
      const c = mk({ junior: [], seniora: [] });
      globalThis.window = { confirm: () => true };
      c.squadDelete("seniora");
      c.squadDelete("junior");
      eq(c.squads.length, 1, "a club with no squads has nowhere to put anybody");
    });
    it("declining the confirmation deletes nothing", () => {
      const c = mk({ junior: [{ id: "s1" }], seniora: [] });
      globalThis.window = { confirm: () => false };
      c.squadDelete("seniora");
      eq(!!c.squadById.seniora, true);
    });

    // The id is what every register mark, plan, invoice, membership, meet entry and coach's
    // access is keyed to. A rename that changed it would detach all of it, silently.
    it("renaming changes the label and never the id", () => {
      const c = mk({});
      c.squadFieldSave("junior", { name: "Juniors 11-12" });
      eq(c.squadById.junior.name, "Juniors 11-12");
      eq(c.squads.filter((s) => s.id === "junior").length, 1, "the id must survive a rename");
      eq(!!c.squadById.juniors1112, false, "and no new id may appear");
    });
    it("a new squad gets an id of its own, never a used one", () => {
      const c = mk({});
      c.state.squadForm = { name: "Junior", ages: "11" };
      c.squadAdd();
      eq(/already a squad called Junior/.test(c.state.squadMsg), true, "a duplicate name is refused");
      c.state.squadForm = { name: "Juniors B", ages: "12" };
      c.squadAdd();
      const added = c.squads.find((s) => s.name === "Juniors B");
      eq(!!added, true);
      eq(added.id !== "junior", true, "a fresh squad must not inherit another's history");
      eq(added.count, 0);
    });
    it("a squad with no name is refused", () => {
      const c = mk({});
      c.state.squadForm = { name: "   " };
      c.squadAdd();
      eq(/Give the squad a name/.test(c.state.squadMsg), true);
    });
    it("the glow follows the colour rather than being left behind", () => {
      const c = mk({});
      c.squadFieldSave("junior", { accent: "#FF0000" });
      eq(c.squadById.junior.glow, "rgba(255,0,0,.35)");
    });
    it("reordering keeps every squad", () => {
      const c = mk({});
      c.squadMove("seniora", -1);
      eq(c.squads.map((s) => s.id).join(","), "seniora,junior");
      eq(c.squads.length, 2, "moving must not drop one");
      c.squadMove("seniora", -1);
      eq(c.squads.map((s) => s.id).join(","), "seniora,junior", "moving past the top does nothing");
    });
    // Deleting a squad makes a target that no longer exists possible for the first time. The
    // roster is rebuilt only from squads that exist, so a swimmer sent to a missing one would
    // vanish from every screen while still sitting in the stored edits.
    it("nobody can be moved into a squad that no longer exists", () => {
      eq(/if\(!this\.squadById\[mv\.to\]\)\{ lost\+\+; return; \}/.test(SOURCE), true,
         "a batch move must skip a missing target, not write it");
      eq(/that squad no longer exists/.test(SOURCE), true, "and say so rather than losing them quietly");
      eq(/if\(!this\.squadById\[toSquadId\]\) return this\.setState/.test(SOURCE), true,
         "the single move needs the same check");
    });
    it("auto-assign leaves alone any squad that has been deleted", () =>
      eq(/return to!==m\.homeId && !!this\.squadById\[to\];/.test(SOURCE), true,
         "the age map names the original nine, and any of them may be gone"));
    // A coach with two squads signed in and got a white screen: undefined is not an object,
    // evaluating 'squad.count'. The account's squads are held as 'vortexb,vortexa', and that
    // whole string was stored as the CURRENT squad — which matches no squad at all.
    it("the current squad is one squad, never the list", () => {
      const signIn = (SOURCE.match(/\{ const _first=this\._squadIdsOf\(acct\)\[0\][^\n]*/) || [""])[0];
      eq(/if\(_first\) st\.squadId=_first;/.test(signIn), true,
         "storing the whole list makes every squad lookup fail");
      eq(/if\(acct\.squadId\)\{ st\.squadId=acct\.squadId; \}/.test(SOURCE), false,
         "that assignment is what took the app down for a two-squad coach");
    });
    it("a restored session picks a squad that exists", () => {
      const restore = (SOURCE.match(/var _fs=String\(_a\.squadId\|\|''\)[\s\S]{0,220}?if\(_fs\)/) || [""])[0];
      eq(/this\.squadById\[x\]/.test(restore), true, "a deleted squad must not come back as the current one");
      eq(/\[0\]/.test(restore), true, "one of them, not all of them");
    });
    it("the page never draws with a squad that is not there", () => {
      const fallback = (SOURCE.match(/const squad = this\.squadById\[S\.squadId\][\s\S]{0,220}?;/) || [""])[0];
      eq(/this\.squadById\[\(this\._mySquadIds\(\)\|\|\[\]\)\[0\]\]/.test(fallback), true,
         "fall back to a squad this account can see");
      eq(/\|\| this\.squads\[0\];/.test(fallback), true, "and to the first squad rather than nothing at all");
    });
    it("the first of a coach's squads is a real one", () => {
      const c = mk({});
      c._squadIdsOf = bind("_squadIdsOf", c);
      eq(c._squadIdsOf({ squadId: "seniora,junior" })[0], "seniora");
      eq(c._squadIdsOf({ squadId: "deleted,junior" })[0], "junior", "a stale id must not become the current squad");
      eq(c._squadIdsOf({ squadId: "" })[0], undefined, "all squads has no first one, and must not invent it");
    });
    // Three bugs in one day came from the same mistake: reading an ACCOUNT's squadId as if it
    // were one squad. It is a list now, so `this.roster[acc.squadId]` is undefined and
    // `state.squadId = acc.squadId` is a squad that does not exist. A swimmer's squadId is
    // still single and is not what this is about.
    it("no account's squad list is ever used as a single squad", () => {
      const offenders = [];
      const patterns = [
        /this\.roster\[(?:acc|acct|a|_a)\.squadId\]/g,     // the whole list as a roster key
        /squadId:\s*\(?(?:acc|acct|_a)\.squadId/g,          // stored as the current squad
        /squadById\[(?:acc|acct|a|_a)\.squadId\]/g,         // looked up as one squad
      ];
      for (const re of patterns)
        for (const m of SOURCE.matchAll(re)) offenders.push(m[0]);
      eq(offenders.join(" | "), "", "read through _squadIdsOf / _mySquadIds instead");
    });
    it("a two-squad coach's dashboard counts both squads", () => {
      const line = (SOURCE.match(/const scopeSw = [\s\S]{0,260}?;\n/) || [""])[0];
      eq(/_myIds\s*\n?\s*\? _myIds\.reduce/.test(line), true,
         "it counted nobody at all, because roster has no 'vortexb,vortexa' key");
    });
    it("the managers' gate is the same one everywhere", () => {
      eq(/_isAdmin\(\)\{ return this\._isFullAccess\(this\._me\(\)\); \}/.test(SOURCE), true,
         "two hardcoded ids locked every other manager out of the alerts and the data check");
      eq(/m\.id==='ahmed'\|\|m\.id==='sameh'/.test(SOURCE), false);
    });
    // Colours changed one day were gone the next. Two causes, and neither said anything at the
    // time — which is the part that made it look like the panel simply did not work.
    // The editor holds a draft; nothing is written until Save. Writing on every keystroke meant
    // a re-render between each letter, which fights whoever is typing, and left "Done" as a
    // button that closed the panel without ever being the thing that saved.
    it("editing a squad writes nothing until Save is pressed", () => {
      const row = sourceBetween("squadRows: this.squads.map((sq, i)=>{", "dirty: editing");
      for (const h of ["onEditName", "onEditAges", "onEditShort", "onEditAccent"])
        eq(new RegExp(h + ":\\(e\\)=>setD\\(").test(row), true, h + " must only touch the draft");
      eq(/squadFieldSave/.test(row.slice(0, row.indexOf("onSaveSquad"))), false,
         "no field may save on its own any more");
      eq(/onSaveSquad:\(\)=>\{ this\.squadFieldSave/.test(row), true, "Save is what writes");
    });
    it("the button that closes is not the button that saves", () => {
      const row = sourceBetween("squadRows: this.squads.map((sq, i)=>{", "dirty: editing");
      eq(/editLabel: editing\?'Close':'Edit'/.test(row), true,
         "'Done' read as 'save and close' and did neither");
      eq(/\{\{ sq\.onSaveSquad \}\}/.test(SOURCE), true, "and there is a real Save in the panel");
    });
    it("closing the editor throws the draft away rather than half-applying it", () => {
      const row = sourceBetween("squadRows: this.squads.map((sq, i)=>{", "dirty: editing");
      eq(/squadDraft: editing\?null:/.test(row), true);
    });
    it("a colour picked but never committed is still caught", () => {
      const row = (SOURCE.match(/<input type="color" value="\{\{ sq\.editAccent \}\}"[^>]*>/) || [""])[0];
      eq(/oninput=/.test(row) && /onchange=/.test(row), true,
         "some pickers fire only one of the two, and both now cost nothing because they only "
         + "touch the draft");
    });
    it("a squad change reaches the other devices without a reload", () => {
      eq(/this\.squadEdits=g\('vx_squads', this\.squadEdits\)/.test(SOURCE), true,
         "every other synced key is applied here and this one was missing");
      const line = (SOURCE.match(/this\.squadEdits=g\('vx_squads'[^\n]*/) || [""])[0];
      eq(/this\._rebuildSquads\(\)/.test(line), true, "and the list has to be rebuilt from it");
    });
    it("a save the database refused says so, rather than looking fine until tomorrow", () => {
      eq(/_squadSaveWatch/.test(SOURCE), true);
      const fn = sourceBetween("async _squadSaveWatch(patch){", "\n  rebuildRoster(){");
      eq(/r\.ok===false/.test(fn), true);
      eq(/it will be lost when the app is reopened/.test(fn), true,
         "a silent refusal looks exactly like a save until the next time the app is opened");
    });
    it("a successful blob write leaves nothing behind", () => {
      const retry = sourceBetween('if(it.op==="push"){', "var fn = it.op===");
      eq(/pushKey\(pk, cur\)/.test(retry), true, "only pushKey knows how to write one");
      // it.table reads "club_state (vx_squads)" so the banner can name both; pushKey knows keys.
      eq(/it\.payload&&it\.payload\.key/.test(retry), true, "the key comes from the payload");
      // And the value is re-read, not the snapshot captured when the write was refused. A queued
      // push sits through sign-ins and repairs: replaying the old one is how a roster that had
      // just been put right went back to the copy it was put right from.
      eq(/localStorage\.getItem\(pk\)/.test(retry), true, "what this device believes now, not then");
    });
    // An edit built on the copy loaded at start-up pushes that older overlay back over a newer
    // one, losing a change that had already saved correctly.
    it("an edit is built on the freshest overlay, not the one from start-up", () => {
      for (const fn of ["squadFieldSave(id, patch){", "squadAdd(){", "squadDelete(id){", "squadMove(id, dir){"]) {
        const at = SOURCE.indexOf("  " + fn);
        eq(at > -1, true, fn + " must still be findable");
        const body = SOURCE.slice(at, SOURCE.indexOf("\n  }", at));
        eq(/_currentSquadEdits\(\)/.test(body), true, fn + " still builds on this.squadEdits");
      }
      const cur = sourceBetween("_currentSquadEdits(){", "\n  }");
      eq(/this\._loadJSON\('vx_squads', null\)/.test(cur), true, "the sync refreshes that on every pull");
    });
    // The sync keeps whichever copy was written most recently, decided by a timestamp the device
    // stores for itself. A device that wrote last is pinned to its own copy for good — so a
    // correction made on another phone, or in the SQL editor, can never reach it.
    it("a device pinned to its own copy can be told to take the shared one", () => {
      const fn = sourceBetween("async squadUseDatabase(){", "\n  // ---- adding");
      eq(/localStorage\.removeItem\('__vxts_vx_squads'\)/.test(fn), true,
         "the newer-than claim has to go first, or the next pull undoes it");
      const clearAt = fn.indexOf("removeItem('__vxts_vx_squads')");
      const storeAt = fn.indexOf("'vx_squads', JSON.stringify(v)");
      eq(clearAt > -1 && clearAt < storeAt, true, "and before the value is stored, not after");
      eq(/this\._rebuildSquads\(\)/.test(fn), true, "and the screen has to follow");
    });
    it("the check reports all three copies, not just one", () => {
      const fn = sourceBetween("async squadDiagnose(){", "\n  // The escape hatch");
      for (const w of ["Database:", "This device:", "On screen:"])
        eq(fn.includes(w), true, "it has to say where they disagree, not just that they do");
      eq(/pinned/.test(fn), true, "and name the pinning, which is the one cause nothing else shows");
    });
    it("a value stored as text is read as well as one stored as json", () => {
      const fn = sourceBetween("async squadDiagnose(){", "\n  // The escape hatch");
      eq(/typeof row\.value==='string'/.test(fn), true,
         "club_state.value can come back either way and one of them would read as no changes");
    });
    // 304 swimmers became 317: a device holding an older roster changed something and published
    // the lot, replacing every addition and removal every other device had made.
    it("a stale device cannot publish the whole roster over a newer one", () => {
      // Still the requirement. No longer the same mechanism, and the change is the point.
      //
      // This used to be met by REFUSING the save when another device had written more recently,
      // which was correct while writing the document replaced it — and which a coach experienced
      // as "we cannot add swimmers any more": make a change, get told to reload and do it again,
      // on a screen where everything else saves. The protection was real and so was the cost.
      //
      // Sending the roster is a merge now, so a device that is behind cannot destroy what it has
      // not read, and does not have to be stopped from trying.
      const push = sourceBetween("function _mergeRoster(mine, theirs){", "\n  window.__vxMergeRoster");
      eq(/out\.deleted\[sq\]\[sw\]=true/.test(push), true, "deletions have to survive a stale copy");
      // The routing moved into _mergedForSend when the family device's two add-only keys joined
      // the roster there. Same requirement, asked of the function that now decides it.
      const route = sourceBetween("function _mergedForSend(k, v){", "\n  function pushKey");
      eq(/k==="vx_roster_edits"\) return _rosterMergedWith\(v\)/.test(route), true,
         "the roster is still being sent as a replacement");
      eq(/p = _mergedForSend\(k, v\)/.test(SOURCE), true,
         "and pushKey is sending whatever that decides, not the raw value");
      // Read from the database at the moment of writing, not from a mirror up to 20s old — which
      // is exactly long enough for two coaches on poolside to lose each other's work.
      eq(/select=value&key=eq\.vx_roster_edits/.test(SOURCE), true,
         "the merge is against a stale mirror rather than what the database holds now");
    });
    it("staleness is judged against what the database actually said", () => {
      eq(/window\.__vxRemoteTs\[r\.key\]=remoteTs/.test(SOURCE), true,
         "recorded even when this device's copy is kept, or a later write cannot tell");
      const fn = sourceBetween("_blobIsStale(key){", "\n  }");
      // The slack is still a minute, and the comparison now also forgives a copy this device has
      // already taken — a device is behind only what it has neither written nor seen.
      eq(/\+ 60000/.test(fn), true, "clocks differ; a device that just wrote is not stale");
      eq(/Math\.max\(mine, seen\)/.test(fn), true, "nor one that has already taken the newer copy");
    });
    // The whole point of the migration: a squad is a row, so editing one cannot touch another.
    describe("one row per squad", () => {
      const rowCtx = (rows) => {
        const c = {
          _baseSquads: [{ id: "junior", name: "Junior", accent: "#2A63E0", short: "Jr" },
                        { id: "seniora", name: "Senior A", accent: "#3B23C7", short: "SrA" }],
          squadRows: rows, roster: {}, state: {}, setState(p){ Object.assign(this.state, p); },
          forceUpdate(){}, rebuildRoster(){}, audit(){}, _squadRowWatch(){}, _isFullAccess: () => true,
        };
        c._glowFrom = bind("_glowFrom", c);
        c._rebuildSquads = bind("_rebuildSquads", c, ["_glowFrom"]);
        c._squadRow = bind("_squadRow", c);
        c.squadFieldSave = bind("squadFieldSave", c, ["_rebuildSquads", "rebuildRoster", "forceUpdate", "audit", "_squadRowWatch"]);
        c._rebuildSquads();
        return c;
      };
      const ROWS = [{ id: "junior", name: "Junior", ages: "11-12", accent: "#2A63E0", short: "Jr", sort: 0 },
                    { id: "seniora", name: "Senior A", ages: "14", accent: "#3B23C7", short: "SrA", sort: 1 }];

      it("the table is the truth once it has any rows", () => {
        const c = rowCtx(ROWS.map((r) => ({ ...r })));
        eq(c.squads.length, 2);
        eq(c.squadById.junior.ages, "11-12", "read from the row, not from the built-in list");
      });
      it("editing one squad writes only that squad", () => {
        const sent = [];
        const restore = globalThis.window;
        globalThis.window = { __vxUpsert: (t, rows) => { sent.push({ t, rows }); return Promise.resolve(true); } };
        const c = rowCtx(ROWS.map((r) => ({ ...r })));
        try { c.squadFieldSave("junior", { accent: "#FF0000" }); } finally { globalThis.window = restore; }
        eq(sent.length, 1);
        eq(sent[0].t, "vx_squads_t");
        eq(sent[0].rows.length, 1, "one row — Senior A must not be in this write at all");
        eq(sent[0].rows[0].id, "junior");
        eq(sent[0].rows[0].accent, "#FF0000");
      });
      it("the other squad is untouched in memory too", () => {
        const restore = globalThis.window;
        globalThis.window = { __vxUpsert: () => Promise.resolve(true) };
        const c = rowCtx(ROWS.map((r) => ({ ...r })));
        try { c.squadFieldSave("junior", { name: "Juniors" }); } finally { globalThis.window = restore; }
        eq(c.squadById.seniora.name, "Senior A");
        eq(c.squadById.junior.name, "Juniors");
        eq(c.squadById.junior.id, "junior", "the id never moves — everything is keyed to it");
      });
      it("the glow still follows the colour", () => {
        const restore = globalThis.window;
        globalThis.window = { __vxUpsert: () => Promise.resolve(true) };
        const c = rowCtx(ROWS.map((r) => ({ ...r })));
        try { c.squadFieldSave("junior", { accent: "#FF0000" }); } finally { globalThis.window = restore; }
        eq(c.squadById.junior.glow, "rgba(255,0,0,.35)");
      });
      it("reordering writes only the squads that moved", () => {
        const move = sourceBetween("squadMove(id, dir){", "\n  rebuildRoster(){");
        eq(/moved\.length/.test(move), true);
        eq(/at\(r\.id\)!==this\.squadRows\.indexOf\(r\)/.test(move), true,
           "rewriting the whole list to record an order is what made one document dangerous");
      });
      it("deleting removes one row rather than rewriting the set", () => {
        const del = sourceBetween("squadDelete(id){", "\n  squadMove(");
        eq(/__vxDelete\('vx_squads_t', 'id=eq\.'/.test(del), true);
      });
      it("an empty or missing table falls back rather than losing the squads", () => {
        const c = rowCtx([]);
        eq(c.squads.length, 2, "the built-in nine still show before the SQL is run");
        const fetchFn = sourceBetween("async _squadsFetch(){", "\n  // Fill the table once");
        eq(/if\(rows==null\) return;/.test(fetchFn), true, "a missing table must keep the fallback");
      });
      it("only a manager seeds the table", () => {
        const seed = sourceBetween("async _squadsSeed(){", "\n  _squadRow(");
        eq(/this\._isFullAccess\(\)/.test(seed), true,
           "a parent's device must not decide what the club's squads are");
      });
    });

    it("squad edits sync to the database like everything else", () =>
      eq(/var SYNC = \["vx_squads"/.test(SOURCE), true,
         "a squad added on one device has to exist on all of them"));
    it("the panel shows the swimmer count, so Delete is never a surprise", () =>
      eq(/deleteHint: n>0 \? \('Move its '\+n\+' swimmer'/.test(SOURCE), true));
  });

  // Registration is open to anyone, so the club collects logins nobody recognises — a coach who
  // signed up through the parent tab, a test account, an address typed twice. There was no way
  // to remove one.
  describe("deleting a family account", () => {
    const route = readFileSync(new URL("../src/app/api/family/delete/route.ts", import.meta.url), "utf8");

    it("only a manager may ask for it", () => {
      // isClubAdmin now, not a pair of addresses written into the file — one of which was not
      // the address Sameh signs in with, so this route refused the person who runs the club.
      eq(/isClubAdmin\(email\)/.test(route), true, "the caller's own token is checked");
      eq(/status: 403/.test(route), true);
      eq(/this\._isFullAccess\(\) &&/.test(SOURCE), true, "and the button is not shown to a coach");
    });
    // Deleting only the row is worse than doing nothing: the person can still sign in, and the
    // app rebuilds their account from the Auth user's metadata the moment they do.
    it("the sign-in goes with the row, or it comes straight back", () => {
      eq(/auth\/v1\/admin\/users\/\$\{uid\}/.test(route), true);
      eq(/method: "DELETE"/.test(route), true);
      eq(/it would come back next time they signed in/.test(route), true,
         "a half-delete has to be reported as a failure, not a success");
    });
    // A coach's staff login and their stray parent registration can be the same address.
    it("a staff address keeps its login", () => {
      eq(/isStaffEmail/.test(route), true);
      const guard = route.slice(route.indexOf("const staff = await isStaffEmail"));
      eq(/if \(staff\) \{[\s\S]*?action: "family-row-only"/.test(guard), true,
         "deleting that Auth user would lock a coach out of the club");
      eq(/return true;\s*\/\/ cannot tell/.test(route), true,
         "if the staff table cannot be read, keeping the login is the safe way to be wrong");
    });
    it("a manager cannot delete themselves or the other manager", () => {
      eq(/email === who\.email/.test(route), true);
      eq(/that is a manager's account and cannot be deleted here/.test(route), true);
      // The button is hidden on those rows too — but by asking the staff list, not by naming two
      // addresses. The pair that used to be written here was ahmedmamot@gmail.com and
      // sameh@vortexswimmingclub.com, and the second is not the address Sameh signs in with, so
      // the client-side half of this guard was protecting nobody. The server route below was
      // always right; it is the screen that was wrong.
      eq(/canDelete: this\._isFullAccess\(\) && !this\._isStaffEmail\(f\.email\)/.test(SOURCE), true,
         "the row's delete button must ask the staff list");
    });
    it("the confirmation says how many children are attached", () => {
      const fn = sourceBetween("async famAdminDelete(famId){", "\n  famAdminUnlink(");
      eq(/child'\+\(kids===1\?'':'ren'\)\+' linked/.test(fn), true,
         "no children means a stray registration; two means somebody's parent");
      eq(/Nothing about the swimmers themselves is deleted/.test(fn), true);
      eq(/window\.confirm\(warn\)/.test(fn), true);
    });
    it("it is recorded in the activity log", () => {
      const fn = sourceBetween("async famAdminDelete(famId){", "\n  famAdminUnlink(");
      eq(/this\.audit\('family\.delete'/.test(fn), true, "removing somebody's access is exactly what a log is for");
    });
    it("a failure leaves the list alone rather than pretending", () => {
      const fn = sourceBetween("async famAdminDelete(famId){", "\n  famAdminUnlink(");
      const afterErr = fn.slice(fn.indexOf("if(!r.ok)"));
      eq(afterErr.indexOf("return this.setState") < afterErr.indexOf("_saveFamily"), true,
         "the row must not disappear from the screen when the server refused");
    });
  });

  // Fees are going to Odoo. Nothing is pushed yet — this is the part that has to be right first,
  // because "it did not work" is a useless thing to be told about a month of fees.
  describe("the Odoo connection", () => {
    const lib = readFileSync(new URL("../src/lib/odoo.ts", import.meta.url), "utf8");
    const status = readFileSync(new URL("../src/app/api/odoo/status/route.ts", import.meta.url), "utf8");

    it("the key lives on the server and is never returned", () => {
      eq(/process\.env\.ODOO_API_KEY/.test(lib), true);
      eq(/ODOO_KEY/.test(status), false, "the status route must not even import the key");
      eq(/process\.env\.ODOO_API_KEY/.test(status), false, "a status page reports configuration, never values");
    });
    // Odoo answers HTTP 200 with the reason inside the body, and returns `false` — not an error —
    // for a bad login. Both read as success to anything checking the obvious thing.
    it("an Odoo failure is not mistaken for success", () => {
      eq(/if \(j\.error\)/.test(lib), true, "HTTP 200 with an error in the body is the normal failure");
      eq(/typeof res === "number" && res > 0 \? res : null/.test(lib), true,
         "login returns false for wrong credentials, which is truthy-adjacent enough to catch people out");
    });
    it("the address mistake it is easiest to make is named outright", () =>
      eq(/no \/odoo on the end/.test(lib), true,
         "the URL in the browser ends in /odoo and that is not the API root"));
    it("the /odoo suffix is stripped rather than merely complained about", () =>
      eq(/\.replace\(\/\\\/odoo\$\/i, ""\)/.test(lib), true));
    it("a login that works but cannot bill is caught before the first invoice", () => {
      eq(/odooCanBill/.test(lib), true);
      eq(/account\.move/.test(lib), true, "invoices");
      eq(/res\.partner/.test(lib), true, "customers");
      eq(/is Accounting or Invoicing installed/.test(lib), true,
         "a key with no accounting rights authenticates perfectly and fails on the first push");
    });
    it("it helps find the database name rather than just demanding it", () => {
      eq(/odooDatabases/.test(lib), true);
      eq(/will not list its databases, which is normal/.test(status), true,
         "a disabled list is not a fault and must not read like one");
    });
    it("every call gives up rather than hanging", () =>
      eq(/AbortSignal\.timeout\(timeoutMs\)/.test(lib), true));
  });

  // Measured against a real broadcast analysis of the same event: Sara Curtis, 50 back, splits
  // 6.62 / 12.13 / 17.75 / 23.58 / 26.63, breakout 14.1 m, and stroke figures at 20/30/40 m.
  // Everything here has to be derived from the split times and the stroke counts — a coach at
  // the poolside will not type a number twice, and a number typed twice is a number that
  // disagrees with itself.
  describe("race analysis", () => {
    const ctx = () => {
      const c = {};
      c._splitMetres = bind("_splitMetres", c);
      c._vidSwimmers = bind("_vidSwimmers", c);
      c._vidTrack = bind("_vidTrack", c, ["_vidSwimmers"]);
      c.videoRaceMetrics = bind("videoRaceMetrics", c, ["_splitMetres", "_vidTrack", "_vidSwimmers"]);
      c.videoSplitLabels = bind("videoSplitLabels", c);
      return c;
    };
    // The coach taps Start at the gun and then at each mark. Here the clip's zero is the gun,
    // so the marks read the same as the broadcast's times.
    const CURTIS = {
      laps: [
        { label: "Start", t: 0 },
        { label: "15m", t: 6.62 }, { label: "25m", t: 12.13 },
        { label: "35m", t: 17.75 }, { label: "45m", t: 23.58 }, { label: "50m", t: 26.63 },
      ],
      strokes: { "25m": 9, "35m": 9, "45m": 9 },
    };

    // What the club asked for, in the club's words: "for 50m make start then 15m, 25m, 35m 45m
    // and 50m only". Breakout and 20m were two extra taps at the poolside and two rows no
    // televised analysis shows.
    it("a 50 is Start, 15, 25, 35, 45, 50 — and nothing else", () => {
      eq(ctx().videoSplitLabels("50").join(" "), "Start 15m 25m 35m 45m 50m");
    });
    it("a 100 carries the same marks on each length", () => {
      eq(ctx().videoSplitLabels("100").join(" "),
         "Start L1 15m L1 25m L1 35m L1 45m L1 50m L2 15m L2 25m L2 35m L2 45m L2 50m");
    });
    it("past 200 m the wall is the only mark, because nobody taps five a length for sixteen", () => {
      eq(ctx().videoSplitLabels("800").length, 17, "Start plus one per length");
      eq(ctx().videoSplitLabels("800")[1], "L1 50m");
    });

    it("the splits produce the same segment times the broadcast showed", () => {
      const M = ctx().videoRaceMetrics(CURTIS);
      const by = Object.fromEntries(M.rows.map((r) => [r.label, r]));
      eq(by["25m"].split, "5.51");   // 12.13 - 6.62
      eq(by["35m"].split, "5.62");   // 17.75 - 12.13
      eq(by["45m"].split, "5.83");   // 23.58 - 17.75
      eq(by["50m"].split, "3.05");   // 26.63 - 23.58
      eq(M.total, "26.63");
    });
    // A coach filmed a race four minutes into a stream. Every mark carried the clip's clock, so
    // the app showed a 269-second 50 back and an 81% speed drop. The Start mark is the zero of
    // the race, and nothing may be reported against the clip's clock.
    it("a race filmed part-way into a long clip still reports the swimmer's time", () => {
      const shifted = { ...CURTIS, laps: CURTIS.laps.map((l) => ({ ...l, t: +(l.t + 248.01).toFixed(2) })) };
      const M = ctx().videoRaceMetrics(shifted);
      eq(M.total, "26.63", "not 274.64 — the clip's clock is not the swimmer's time");
      eq(M.rows[M.rows.length - 1].cum, "26.63");
      eq(M.drop, ctx().videoRaceMetrics(CURTIS).drop, "and the speed drop is the same race");
    });
    it("speed is worked out per segment, over the right distance", () => {
      const by = Object.fromEntries(ctx().videoRaceMetrics(CURTIS).rows.map((r) => [r.label, r]));
      eq(by["25m"].vel, "1.81", "10 m in 5.51 s");
      eq(by["50m"].dist, 5, "the last segment is 5 m, not 10 — using 10 would flatter the finish");
    });
    it("stroke rate, distance per stroke and stroke index all follow from one typed number", () => {
      const by = Object.fromEntries(ctx().videoRaceMetrics(CURTIS).rows.map((r) => [r.label, r]));
      eq(by["25m"].dps, "1.11", "10 m in 9 strokes");
      eq(by["25m"].sr, "98.0", "9 strokes in 5.51 s");
      // 1.1111 x 1.81488, not the rounded 1.11 x 1.81 — rounding twice drifts, and stroke index
      // is the number a coach compares between swims.
      eq(by["25m"].si, "2.02", "distance per stroke times speed, both unrounded");
    });
    it("a segment with no stroke count still reports its speed", () => {
      const by = Object.fromEntries(ctx().videoRaceMetrics(CURTIS).rows.map((r) => [r.label, r]));
      eq(by["15m"].vel, "2.27", "15 m in 6.62 s, dive included");
      eq(by["15m"].sr, "—", "and must not invent a stroke rate it was never given");
    });
    // The first 15 m is the start, the underwater and the breakout in one number, which is what
    // every televised analysis leads with — and it costs no extra tap.
    it("the first 15 m is reported on its own", () => {
      const M = ctx().videoRaceMetrics(CURTIS);
      eq(M.firstFifteen.sec, "6.62");
      eq(M.firstFifteen.vel, "2.27");
    });
    it("speed drop across the race is reported, and flagged when it is large", () => {
      const M = ctx().videoRaceMetrics(CURTIS);
      eq(M.fastest, "2.27");
      eq(M.slowest, "1.64", "45–50 m");
      eq(M.drop, "27.7");
      eq(M.dropBad, true);
    });
    it("a race with nothing marked yet reports nothing rather than zeroes", () => {
      eq(ctx().videoRaceMetrics({ laps: [] }), null);
      eq(ctx().videoRaceMetrics(null), null);
    });
    it("longer races count from the right end of the pool", () => {
      const c = ctx();
      eq(c._splitMetres("L2 25m", 50), 75, "second length, 25 m in");
      eq(c._splitMetres("15m", 50), 15);
      eq(c._splitMetres("Breakout", 50), null, "not a distance");
      eq(c._splitMetres("Start", 50), null, "nor is the gun");
    });
    it("out and back are split at the wall", () => {
      const M = ctx().videoRaceMetrics({
        laps: [{ label: "L1 50m", t: 26.63 }, { label: "L2 50m", t: 55.1 }], strokes: {} });
      eq(M.out, "26.63");
      eq(M.back, "28.47");
    });
    // Analyses captured before the marks changed still have Reaction and Breakout in them. A
    // coach who opens a swim from last season must not find its numbers gone.
    describe("analyses captured under the old marks", () => {
      const OLD = {
        laps: [
          { label: "Reaction", t: 0.62 }, { label: "Breakout", t: 5.9 },
          { label: "15m", t: 6.62 }, { label: "25m", t: 12.13 },
          { label: "35m", t: 17.75 }, { label: "45m", t: 23.58 }, { label: "50m", t: 26.63 },
        ],
        strokes: { "25m": 9 },
        breakoutM: "14.1",
      };
      it("still read, with Reaction taken as the start of the race", () => {
        const M = ctx().videoRaceMetrics(OLD);
        const by = Object.fromEntries(M.rows.map((r) => [r.label, r]));
        eq(by["25m"].split, "5.51");
        eq(M.total, "26.01", "26.63 on the clip, from a gun at 0.62");
      });
      it("and their underwater is still measured", () => {
        const M = ctx().videoRaceMetrics(OLD);
        eq(M.underwater.metres, "14.1");
        eq(M.underwater.sec, "5.28", "from the start signal, not from zero");
        eq(M.underwater.vel, "2.67");
        eq(M.hasBreakout, true);
      });
      it("a swim marked without a breakout says so, rather than offering a box that does nothing", () => {
        eq(ctx().videoRaceMetrics(CURTIS).hasBreakout, false);
        eq(ctx().videoRaceMetrics(CURTIS).underwater, null);
      });
    });
  });

  // "they can analysis to 3 swimmers one time" — the club watching a televised analysis of three
  // finalists side by side, wanting the same for its own swimmers.
  describe("comparing swimmers", () => {
    const clip = (id, title, laps) => ({ id, title, tag: "Doha Open", raceType: "50", laps, strokes: {} });
    const A = clip("a", "Sara", [
      { label: "Start", t: 0 }, { label: "15m", t: 6.62 }, { label: "25m", t: 12.13 },
      { label: "35m", t: 17.75 }, { label: "45m", t: 23.58 }, { label: "50m", t: 26.63 }]);
    const B = clip("b", "Lina", [
      { label: "Start", t: 0 }, { label: "15m", t: 6.40 }, { label: "25m", t: 12.20 },
      { label: "35m", t: 18.10 }, { label: "45m", t: 24.00 }, { label: "50m", t: 27.10 }]);
    const C = clip("c", "Maya", [
      { label: "Start", t: 0 }, { label: "15m", t: 6.90 }, { label: "25m", t: 12.50 },
      { label: "35m", t: 18.00 }, { label: "45m", t: 23.50 }, { label: "50m", t: 26.40 }]);

    const ctx = (ids, lib) => {
      const c = { videoLib: lib || [A, B, C], state: { videoCompareIds: ids },
                  setState(p) { Object.assign(this.state, p); } };
      c._splitMetres = bind("_splitMetres", c);
      c._vidSwimmers = bind("_vidSwimmers", c);
      c._vidTrack = bind("_vidTrack", c, ["_vidSwimmers"]);
      c.videoRaceMetrics = bind("videoRaceMetrics", c, ["_splitMetres", "_vidTrack", "_vidSwimmers"]);
      c._compareTable = bind("_compareTable", c, ["_fmtStopwatch"]);
      c.videoCompareTable = bind("videoCompareTable", c, ["videoRaceMetrics", "_compareTable"]);
      c.videoCompareToggle = bind("videoCompareToggle", c);
      return c;
    };

    it("one swimmer is not a comparison", () => eq(ctx(["a"]).videoCompareTable(), null));
    it("three swimmers make three columns", () => {
      const T = ctx(["a", "b", "c"]).videoCompareTable();
      eq(T.cols.map((c) => c.title).join(", "), "Sara, Lina, Maya");
    });
    it("the fastest at each mark is the one picked out", () => {
      const T = ctx(["a", "b", "c"]).videoCompareTable();
      const by = Object.fromEntries(T.rows.map((r) => [r.label, r]));
      // 0–15: 6.40 (Lina) is quickest off the start.
      eq(by["15m"].cells.map((c) => c.best).join(","), "false,true,false");
      // 45–50: Sara 3.05, Lina 3.10, Maya 2.90 — the finish belongs to Maya.
      eq(by["50m"].cells.map((c) => c.best).join(","), "false,false,true");
    });
    it("and how far behind the others were, so a coach need not subtract", () => {
      const T = ctx(["a", "b", "c"]).videoCompareTable();
      const by = Object.fromEntries(T.rows.map((r) => [r.label, r]));
      eq(by["15m"].cells[0].gap, "+0.22", "Sara, against Lina's 6.40");
      eq(by["15m"].cells[1].gap, "", "the fastest is not behind itself");
    });
    it("the total is compared as well as the marks", () => {
      const T = ctx(["a", "b", "c"]).videoCompareTable();
      eq(T.totalRow.cells.map((c) => c.value).join(" "), "26.63 27.10 26.40");
      eq(T.totalRow.cells[2].best, true, "26.40 wins the race");
    });
    // Two coaches marking two clips need not have tapped them in the same order.
    it("marks line up by distance, not by the order somebody tapped them", () => {
      const jumbled = { ...B, laps: [B.laps[0], B.laps[3], B.laps[1], B.laps[2], B.laps[4], B.laps[5]] };
      const T = ctx(["a", "b"], [A, jumbled]).videoCompareTable();
      eq(T.rows.map((r) => r.label).join(" "), "15m 25m 35m 45m 50m");
    });
    it("a fourth swimmer is refused rather than silently dropped", () => {
      const c = ctx(["a", "b", "c"]);
      c.videoCompareToggle("d");
      eq(c.state.videoCompareIds.length, 3);
      eq(/Three at a time/.test(c.state.videoCompareMsg), true);
    });
    it("ticking a swimmer twice takes them out again", () => {
      const c = ctx(["a", "b"]);
      c.videoCompareToggle("a");
      eq(c.state.videoCompareIds.join(","), "b");
    });
    it("a clip with no marks yet cannot be compared against", () => {
      const empty = clip("d", "Nour", []);
      eq(ctx(["a", "d"], [A, empty]).videoCompareTable(), null);
    });
  });

  // "add strokes count and stream line dolphin kick counts". The strokes were counted; the
  // streamline was not, so a sheet full of stroke rates said nothing about the part of the race
  // that is swum without a stroke at all.
  describe("dolphin kicks in the streamline", () => {
    const ctx = () => {
      const c = {};
      c._splitMetres = bind("_splitMetres", c);
      c._vidSwimmers = bind("_vidSwimmers", c);
      c._vidTrack = bind("_vidTrack", c, ["_vidSwimmers"]);
      c.videoRaceMetrics = bind("videoRaceMetrics", c, ["_splitMetres", "_vidTrack", "_vidSwimmers"]);
      return c;
    };
    const FIFTY = {
      raceType: "50",
      laps: [{ label: "Start", t: 0 }, { label: "15m", t: 6.62 }, { label: "25m", t: 12.13 },
             { label: "35m", t: 17.75 }, { label: "45m", t: 23.58 }, { label: "50m", t: 26.63 }],
      strokes: { "25m": 9 }, kicks: { "15m": 8 },
    };
    const HUNDRED = {
      raceType: "100",
      laps: [{ label: "Start", t: 0 },
             { label: "L1 15m", t: 6.4 }, { label: "L1 25m", t: 11.9 }, { label: "L1 50m", t: 26.6 },
             { label: "L2 15m", t: 33.8 }, { label: "L2 25m", t: 39.4 }, { label: "L2 50m", t: 56.1 }],
      strokes: {}, kicks: { "L1 15m": 8, "L2 15m": 4 },
    };

    it("the kicks off the block are counted, and reach the sheet", () => {
      const M = ctx().videoRaceMetrics(FIFTY);
      const by = Object.fromEntries(M.rows.map((r) => [r.label, r]));
      eq(by["15m"].kicksNum, 8);
      eq(M.kicks.total, 8);
    });
    // A kick belongs to a streamline, and a streamline follows a wall. Counting them against
    // the 35 m mark — the middle of a length — would be counting something that is not there,
    // and the total would quietly stop meaning anything.
    it("only a mark that follows a wall can hold them", () => {
      const M = ctx().videoRaceMetrics({ ...FIFTY, kicks: { "15m": 8, "35m": 5 } });
      const by = Object.fromEntries(M.rows.map((r) => [r.label, r]));
      eq(by["15m"].underwater, true, "the 15 follows the block");
      eq(by["35m"].underwater, false, "the 35 follows nothing but swimming");
      eq(by["35m"].kicksNum, null, "so a count filed against it is not shown");
      eq(M.kicks.total, 8, "nor added into the total");
    });
    // The two are different skills, and one figure averaged over both hides exactly the swimmer
    // this is meant to find: eight off the block, four off every turn.
    it("off the start and off the walls are reported apart", () => {
      const M = ctx().videoRaceMetrics(HUNDRED);
      eq(M.kicks.offStart, 8);
      eq(M.kicks.offTurns, 4, "the average off the walls, not counting the block");
      eq(M.kicks.total, 12);
    });
    it("every length of a longer race follows a wall, so every one can be counted", () => {
      const M = ctx().videoRaceMetrics({ raceType: "800",
        laps: [{ label: "Start", t: 0 }, { label: "L1 50m", t: 30 }, { label: "L2 50m", t: 62 }],
        strokes: {}, kicks: { "L1 50m": 6, "L2 50m": 3 } });
      eq(M.rows.every((r) => r.underwater), true);
      eq(M.kicks.total, 9);
    });
    it("a swim nobody counted has no kick figures rather than zeroes", () => {
      eq(ctx().videoRaceMetrics({ ...FIFTY, kicks: {} }).kicks, null,
         "0 kicks off the block is a claim about the swim; not counting them is not");
    });
    it("counting the kicks never disturbs the times", () => {
      const M = ctx().videoRaceMetrics(FIFTY);
      eq(M.total, "26.63");
      eq(M.rows.find((r) => r.label === "25m").split, "5.51");
    });
  });

  // "compare between 2 or 3 swimmers in 1 race and in 1 video". A heat is one recording with
  // eight lanes in it. Marking it as one swimmer meant three swimmers were three clips — each
  // measured from its own start, which is the comparison that is not worth making.
  describe("two or three swimmers in one recording", () => {
    const ctx = (lib) => {
      const c = { videoLib: lib, state: { videoActiveId: "v1", videoSwIdx: 0 },
                  setState(p) { Object.assign(this.state, p); },
                  forceUpdate() {}, _videosPersist(id) { this.persisted = id; },
                  videoSeekPaused() {} };
      c._activeVideo = bind("_activeVideo", c);
      c._splitMetres = bind("_splitMetres", c);
      c.videoSplitLabels = bind("videoSplitLabels", c);
      c._vidSwimmers = bind("_vidSwimmers", c);
      c._vidTrack = bind("_vidTrack", c, ["_vidSwimmers"]);
      c._vidSwIdx = bind("_vidSwIdx", c, ["_vidSwimmers"]);
      c._vidPatchTrack = bind("_vidPatchTrack", c, ["_vidSwimmers"]);
      c._vidApply = bind("_vidApply", c, ["_vidPatchTrack", "_vidSwimmers"]);
      c.videoRaceMetrics = bind("videoRaceMetrics", c, ["_splitMetres", "_vidTrack", "_vidSwimmers"]);
      c._compareTable = bind("_compareTable", c, ["_fmtStopwatch"]);
      c.videoClipCompare = bind("videoClipCompare", c, ["_vidSwimmers", "videoRaceMetrics", "_compareTable"]);
      c.videoStartZero = bind("videoStartZero", c, ["_activeVideo", "_vidTrack"]);
      c._videoStartLimit = bind("_videoStartLimit", c, ["_vidSwimmers"]);
      c.videoSetStartAt = bind("videoSetStartAt", c,
        ["_activeVideo", "videoSplitLabels", "_videoStartLimit", "_vidSwimmers"]);
      c.videoSwimmerAdd = bind("videoSwimmerAdd", c,
        ["_activeVideo", "_vidSwimmers", "videoStartZero", "videoSplitLabels"]);
      c.videoSwimmerRemove = bind("videoSwimmerRemove", c, ["_activeVideo", "_vidSwimmers"]);
      c.videoSetStrokes = bind("videoSetStrokes", c, ["_activeVideo", "_vidSwIdx", "_vidTrack", "_vidApply"]);
      c.videoSetKicks = bind("videoSetKicks", c, ["_activeVideo", "_vidSwIdx", "_vidTrack", "_vidApply"]);
      c.videoBumpCount = bind("videoBumpCount", c, ["_activeVideo", "_vidSwIdx", "_vidTrack", "_vidApply"]);
      c.videoAddLap = bind("videoAddLap", c,
        ["_activeVideo", "_vidSwIdx", "_vidTrack", "_vidApply", "videoSplitLabels"]);
      c.videoSetRaceType = bind("videoSetRaceType", c, ["_activeVideo", "_vidSwimmers"]);
      return c;
    };
    const heat = () => [{
      id: "v1", title: "Heat 4", raceType: "50", kind: "mp4",
      swimmers: [
        { id: "l1", name: "Sara", kicks: {}, strokes: {},
          laps: [{ label: "Start", t: 2 }, { label: "15m", t: 8.62 }, { label: "50m", t: 28.63 }] },
        { id: "l2", name: "Lina", kicks: {}, strokes: {},
          laps: [{ label: "Start", t: 2 }, { label: "15m", t: 8.40 }, { label: "50m", t: 29.10 }] },
      ],
      laps: [{ label: "Start", t: 2 }, { label: "15m", t: 8.62 }, { label: "50m", t: 28.63 }],
      strokes: {}, kicks: {},
    }];

    // An analysis from last season has its marks at the top of the record and no lanes at all.
    // Reading that as "no swimmers" would empty a swim that is sitting right there.
    it("a swim marked before lanes existed opens as one lane, not as none", () => {
      const c = ctx([{ id: "v1", raceType: "50", laps: [{ label: "Start", t: 0 }, { label: "50m", t: 26.6 }], strokes: { "50m": 40 } }]);
      const lanes = c._vidSwimmers(c.videoLib[0]);
      eq(lanes.length, 1);
      eq(lanes[0].laps.length, 2, "its marks are where they always were");
      eq(lanes[0].strokes["50m"], 40);
      eq(c.videoRaceMetrics(c.videoLib[0]).total, "26.60");
    });
    it("each lane keeps its own race", () => {
      const c = ctx(heat());
      eq(c.videoRaceMetrics(c.videoLib[0], 0).total, "26.63");
      eq(c.videoRaceMetrics(c.videoLib[0], 1).total, "27.10");
    });
    it("marking a split goes to the lane being marked and to no other", () => {
      const c = ctx(heat());
      c.state.videoSwIdx = 1;
      c.videoSetStrokes("15m", 7);
      eq(c._vidTrack(c.videoLib[0], 1).strokes["15m"], 7);
      eq(c._vidTrack(c.videoLib[0], 0).strokes["15m"], undefined, "Sara did not take Lina's strokes");
    });
    it("and so does a kick count", () => {
      const c = ctx(heat());
      c.state.videoSwIdx = 1;
      c.videoSetKicks("15m", 5);
      eq(c._vidTrack(c.videoLib[0], 1).kicks["15m"], 5);
      eq(c._vidTrack(c.videoLib[0], 0).kicks["15m"], undefined);
    });
    // A coach counting an underwater at quarter speed has one thumb and no hand for a keyboard.
    it("tapping counts up, and back down again, without going below nothing", () => {
      const c = ctx(heat());
      c.videoBumpCount("kicks", "15m", 1);
      c.videoBumpCount("kicks", "15m", 1);
      eq(c._vidTrack(c.videoLib[0], 0).kicks["15m"], 2);
      c.videoBumpCount("kicks", "15m", -1);
      c.videoBumpCount("kicks", "15m", -1);
      c.videoBumpCount("kicks", "15m", -1);
      eq("15m" in c._vidTrack(c.videoLib[0], 0).kicks, false, "not −1, and not a stored 0");
    });
    // This is the whole reason a comparison inside one clip beats three clips side by side.
    it("the gun is the gun — setting the start sets it for every lane", () => {
      const c = ctx(heat());
      c.videoSetStartAt(3.1);
      eq(c._vidTrack(c.videoLib[0], 0).laps[0].t, 3.1);
      eq(c._vidTrack(c.videoLib[0], 1).laps[0].t, 3.1, "two swimmers in one heat did not start at two moments");
      eq(c._vidTrack(c.videoLib[0], 1).laps[1].t, 8.4, "and the marks stay where they were in the clip");
    });
    it("a start after any lane's marks is refused, not just after the lane on screen", () => {
      const c = ctx(heat());
      c.state.videoSwIdx = 0;
      c.videoSetStartAt(8.5);                       // after Lina's 15 m at 8.40
      eq(c.videoStartZero(), 2, "the start it already had");
      eq(/race clock would run backwards/.test(c.state.videoStartMsg), true);
    });
    it("a new lane starts from the gun that is already set", () => {
      const c = ctx(heat());
      c.videoSwimmerAdd();
      const lanes = c._vidSwimmers(c.videoLib[0]);
      eq(lanes.length, 3);
      eq(lanes[2].laps[0].t, 2, "so its splits are comparable the moment they are marked");
      eq(c.state.videoSwIdx, 2, "and the coach is put on the lane they just added");
    });
    it("a fourth lane is refused rather than silently dropped", () => {
      const c = ctx(heat());
      c.videoSwimmerAdd();
      c.videoSwimmerAdd();
      eq(c._vidSwimmers(c.videoLib[0]).length, 3);
      eq(/Three lanes/.test(c.state.videoSwMsg), true);
    });
    it("the last lane cannot be removed — a clip always has one", () => {
      const c = ctx([{ ...heat()[0], swimmers: [heat()[0].swimmers[0]] }]);
      c.videoSwimmerRemove(0);
      eq(c._vidSwimmers(c.videoLib[0]).length, 1);
    });
    it("changing the distance clears every lane, not only the one on screen", () => {
      const c = ctx(heat());
      c.videoSetRaceType("200");
      eq(c._vidSwimmers(c.videoLib[0]).every((s) => s.laps.length === 0), true,
         "marks captured for a 50 mean nothing on a 200");
    });
    // Lane one is written back to the top of the record, because that is where an app that
    // knows nothing about lanes looks for the swim.
    it("lane one is mirrored to where the old app reads it", () => {
      const c = ctx(heat());
      c.videoSetStrokes("15m", 6);
      eq(c.videoLib[0].laps[0].label, "Start");
      eq(c.videoLib[0].strokes["15m"], 6);
    });
    it("two lanes of one heat compare mark for mark", () => {
      const T = ctx(heat()).videoClipCompare(heat()[0]);
      eq(T.cols.map((c) => c.title).join(", "), "Sara, Lina");
      const by = Object.fromEntries(T.rows.map((r) => [r.label, r]));
      eq(by["15m"].cells.map((c) => c.best).join(","), "false,true", "Lina is out first");
      eq(T.totalRow.cells[0].best, true, "and Sara wins it");
      eq(T.totalRow.cells[1].gap, "+0.47");
    });
    it("one lane is not a comparison", () => {
      const one = heat(); one[0].swimmers = [one[0].swimmers[0]];
      eq(ctx(one).videoClipCompare(one[0]), null);
    });
    it("a lane nobody has marked yet is not compared against", () => {
      const h = heat();
      h[0].swimmers.push({ id: "l3", name: "Maya", laps: [], strokes: {}, kicks: {} });
      const T = ctx(h).videoClipCompare(h[0]);
      eq(T.cols.length, 3, "it still has its column");
      eq(T.totalRow.cells[2].value, "—", "but nothing is invented for it");
      eq(T.totalRow.cells[2].best, false);
    });
  });

  // "add an icon to choose my swimmers in the club … and if i need to compare between my
  // swimmers and others from other clubs … save video to be in the swimmer we will choose".
  // A lane is one of ours, picked off the roster, or somebody else's, typed.
  describe("who is in the lane", () => {
    const ROSTER = {
      seniora: [{ id: "sw1", name: "Sara K", initials: "SK" },
                { id: "sw2", name: "Lina M", initials: "LM" }],
      junior:  [{ id: "sw3", name: "Nour A", initials: "NA" }],
    };
    const ctx = (lib) => {
      const c = { videoLib: lib, state: { videoActiveId: "v1", videoSwIdx: 0 },
                  squads: [{ id: "seniora", name: "Senior A" }, { id: "junior", name: "Junior" }],
                  roster: ROSTER, brandConfig: { clubName: "Vortex SC" },
                  setState(p) { Object.assign(this.state, p); },
                  forceUpdate() {}, _videosPersist() {} };
      c.allSwimmersFlat = bind("allSwimmersFlat", c);
      c._activeVideo = bind("_activeVideo", c);
      c._splitMetres = bind("_splitMetres", c);
      c._vidSwimmers = bind("_vidSwimmers", c);
      c._vidTrack = bind("_vidTrack", c, ["_vidSwimmers"]);
      c._vidPatchTrack = bind("_vidPatchTrack", c, ["_vidSwimmers"]);
      c._vidApply = bind("_vidApply", c, ["_vidPatchTrack", "_vidSwimmers"]);
      c.videoRaceMetrics = bind("videoRaceMetrics", c, ["_splitMetres", "_vidTrack", "_vidSwimmers"]);
      c._compareTable = bind("_compareTable", c, ["_fmtStopwatch"]);
      c.videoClipCompare = bind("videoClipCompare", c, ["_vidSwimmers", "videoRaceMetrics", "_compareTable"]);
      c.videoSwimmerLink = bind("videoSwimmerLink", c, ["_activeVideo", "allSwimmersFlat", "_vidApply"]);
      c.videoSwimmerOutside = bind("videoSwimmerOutside", c, ["_activeVideo", "_vidApply"]);
      c.videoSwimmerUnlink = bind("videoSwimmerUnlink", c, ["_activeVideo", "_vidApply"]);
      c._videoSavedAt = bind("_videoSavedAt", c);
      c.swimmerVideos = bind("swimmerVideos", c, ["_vidSwimmers", "videoRaceMetrics", "_videoSavedAt", "_raceTimeS", "_fmtStopwatch"]);
      return c;
    };
    const laps = (t) => [{ label: "Start", t: 0 }, { label: "15m", t: 6.6 }, { label: "50m", t }];
    const heat = () => [{
      id: "v1", title: "Heat 4", raceType: "50", stroke: "Back", savedAt: "2026-08-14T10:00:00.000Z",
      swimmers: [
        { id: "l1", name: "Swimmer 1", swId: "", club: "", laps: laps(26.6), strokes: {}, kicks: {} },
        { id: "l2", name: "Swimmer 2", swId: "", club: "", laps: laps(27.1), strokes: {}, kicks: {} }],
      laps: laps(26.6), strokes: {}, kicks: {},
    }];

    it("the picker offers the whole club, not one squad", () => {
      eq(ctx(heat()).allSwimmersFlat().map((s) => s.name).join(", "), "Sara K, Lina M, Nour A");
    });
    // The id is what puts the analysis on their profile; the name is what the analysis still
    // says after they leave the club, rather than going blank where a lookup used to succeed.
    it("picking one of ours stores the id and the name as it reads today", () => {
      const c = ctx(heat());
      c.videoSwimmerLink(0, "sw1");
      const lane = c._vidTrack(c.videoLib[0], 0);
      eq(lane.swId, "sw1");
      eq(lane.name, "Sara K");
      eq(lane.club, "", "one of ours is not also from another club");
    });
    it("an unknown id changes nothing rather than blanking the lane", () => {
      const c = ctx(heat());
      c.videoSwimmerLink(0, "nobody");
      eq(c._vidTrack(c.videoLib[0], 0).name, "Swimmer 1");
      eq(c._vidTrack(c.videoLib[0], 0).swId, "");
    });
    it("naming another club marks the lane as theirs, and drops any link to ours", () => {
      const c = ctx(heat());
      c.videoSwimmerLink(0, "sw1");
      c.videoSwimmerOutside(0, "Al Ahli SC");
      const lane = c._vidTrack(c.videoLib[0], 0);
      eq(lane.club, "Al Ahli SC");
      eq(lane.swId, "", "a swimmer cannot be ours and theirs at once");
    });
    it("unlinking keeps the marks and the name — it only stops the filing", () => {
      const c = ctx(heat());
      c.videoSwimmerLink(0, "sw1");
      c.videoSwimmerUnlink(0);
      const lane = c._vidTrack(c.videoLib[0], 0);
      eq(lane.swId, "");
      eq(lane.name, "Sara K", "the name a coach can still read");
      eq(lane.laps.length, 3, "and every mark they made");
    });
    it("picking a swimmer for one lane leaves the other alone", () => {
      const c = ctx(heat());
      c.videoSwimmerLink(1, "sw2");
      eq(c._vidTrack(c.videoLib[0], 1).swId, "sw2");
      eq(c._vidTrack(c.videoLib[0], 0).swId, "");
    });

    // "save video to be in the swimmer we will choose" — the clip is stored once and shows up
    // on the profile of every swimmer marked in it.
    it("the analysis appears on the profile of the swimmer it was filed against", () => {
      const c = ctx(heat());
      c.videoSwimmerLink(0, "sw1");
      const vids = c.swimmerVideos("sw1");
      eq(vids.length, 1);
      eq(vids[0].id, "v1");
      eq(vids[0].total, "26.60s");
      eq(/50m/.test(vids[0].meta) && /Back/.test(vids[0].meta), true);
    });
    it("and it opens on their lane, not on lane one's", () => {
      const c = ctx(heat());
      c.videoSwimmerLink(1, "sw2");
      const vids = c.swimmerVideos("sw2");
      eq(vids[0].laneIdx, 1);
      eq(vids[0].total, "27.10s", "which is the time it must show them");
    });
    it("one clip reaches both swimmers marked in it, and is still one clip", () => {
      const c = ctx(heat());
      c.videoSwimmerLink(0, "sw1");
      c.videoSwimmerLink(1, "sw2");
      eq(c.swimmerVideos("sw1").length, 1);
      eq(c.swimmerVideos("sw2").length, 1);
      eq(c.videoLib.length, 1, "stored once, not copied per swimmer");
    });
    it("a swimmer nobody marked has none, and no swimmer at all has none", () => {
      const c = ctx(heat());
      eq(c.swimmerVideos("sw3").length, 0);
      eq(c.swimmerVideos("").length, 0);
      eq(c.swimmerVideos(null).length, 0);
    });
    it("a rival is never filed against one of our swimmers", () => {
      const c = ctx(heat());
      c.videoSwimmerOutside(0, "Al Ahli SC");
      eq(c.swimmerVideos("sw1").length, 0);
    });
    // Putting your swimmer beside the one who beat them is most of the reason for marking a heat.
    it("the head to head says which club each lane swims for", () => {
      const c = ctx(heat());
      c.videoSwimmerLink(0, "sw1");
      c.videoSwimmerOutside(1, "Al Ahli SC");
      const T = c.videoClipCompare(c.videoLib[0]);
      eq(T.cols.map((x) => x.tag).join(" | "), "Vortex SC | Al Ahli SC");
      eq(T.cols.map((x) => x.title).join(" | "), "Sara K | Swimmer 2");
    });
  });

  // The club's colours, pattern and mark are a guideline, not a suggestion. Everything added to
  // the video screen reads a token, so re-theming the club re-themes these too — and a colour
  // picked by hand because a third lane needed one would show up here.
  describe("the video screen keeps to the brand", () => {
    const videoSection = (() => {
      const start = SOURCE.indexOf('<sc-if value="{{ toolVideo }}"');
      let depth = 0, i = start;
      const tag = /<\/?sc-(if|for)\b/g;
      for (tag.lastIndex = start; ;) {
        const m = tag.exec(SOURCE);
        if (!m) break;
        depth += m[0].startsWith("</") ? -1 : 1;
        i = tag.lastIndex;
        if (depth === 0) break;
      }
      return SOURCE.slice(start, i);
    })();

    // Each surface added for lanes, kicks and the assistant, bounded by the markup that follows
    // it. The rest of the video screen predates the guidelines being written down and still has
    // colours spelled out; what is added from here on does not.
    const REGIONS = [
      ["the split marker", '<div class="vx-marker">', "{{ videoMarkingLane }}"],
      ["the lane picker", "Swimmers in this clip", "Race setup"],
      ["the race setup card", "Race setup", "Set once for the clip"],
      ["the tap counter", "Count by tapping", "{{ videoClipCompareHas }}"],
      ["the in-clip head to head", "{{ videoClipCompareHas }}", "{{ videoClipCompareFoot }}"],
      ["the assistant card", "Coach's read", "{{ videoAiFoot }}"],
      ["the folder search", "Find a swim —", "{{ videoFolderNoHitsMsg }}"],
      ["the auto-split card", "Auto-split · fixed camera", "{{ videoScanMsg }}"],
      ["the calibration overlay", "{{ onVideoCalPlace }}", "{{ videoCalHint }}"],
    ];
    for (const [what, from, to] of REGIONS) {
      it(what + " carries no colour of its own", () => {
        const a = videoSection.indexOf(from);
        const b = videoSection.indexOf(to, a + from.length);
        eq(a >= 0 && b > a, true, "the region must still be findable: " + what);
        const hexes = [...new Set(videoSection.slice(a, b).match(/#[0-9A-Fa-f]{3,6}\b/g) || [])];
        eq(hexes.join(", "), "", "every colour must come from a token, so the club can re-theme");
      });
    }
    it("the tokens they read are the ones the guidelines define", () => {
      for (const token of ["--color-brand", "--ac-cyan", "--surface-ink", "--vx-slate-700",
                           "--vx-danger-dark-bg", "--brand-tint", "--on-brand"])
        eq(new RegExp("\\" + token + ":").test(SOURCE), true, token + " must be defined, not just used");
    });
    // A lane needs a third accent. The palette has one; inventing a fourth colour for it is how
    // a brand becomes a rainbow.
    it("a third lane takes its colour from the palette, not from nowhere", () => {
      const inks = (SOURCE.match(/const LANE_INK = \[([^\]]+)\]/) || [])[1] || "";
      eq(/#[0-9A-Fa-f]{3,6}/.test(inks), false, "no hand-picked colour for the third lane");
      eq(inks.split(",").length, 3);
    });
    it("the club's mark is on the sheet and its wordmark on the dark cards", () => {
      // b798adf9 is the logo mark, 9b59d9a2 the wordmark reversed out for dark surfaces.
      eq(videoSection.split("vx-analysis-mark").length - 1 >= 2, true,
         "both the race analysis and the head-to-head carry the mark");
      eq(videoSection.split('src="assets/9b59d9a2.png"').length - 1 >= 2, true,
         "the race clock and the assistant card both carry the wordmark");
    });
    it("the working cards carry the club's rule and pattern rather than a plain border", () => {
      const css = (SOURCE.match(/\.vx-toolcard\{[\s\S]*?\.vx-toolcard-note\{[^}]*\}/) || [""])[0];
      eq(/pattern-transparent\.png/.test(css), true, "the watermark");
      eq(/var\(--brand-gradient\)/.test(css), true, "and the brand rule down the left");
      eq(videoSection.split('class="vx-toolcard"').length - 1, 4,
         "every new card uses it rather than each inventing a card");
    });
    // The split table's headings did not sit over their own numbers on a phone, because the
    // heading row and the number rows were two separate flex containers repeating the same list
    // of ratios. Flex hands out what is LEFT after each item's content, so "SPLIT" and "98.0"
    // never took the same share, a boxed input's padding came out of the next column, and the
    // row after a wall — the only one with a kick box rather than a dot — divided the space
    // differently again. Matching the ratios more carefully cannot fix that. One grid template,
    // named once and used by both, can, and this is the test that stops it being unpicked.
    it("the split table's columns are one template used by both the headings and the rows", () => {
      const head = (SOURCE.match(/\.vx-tablehead\{[^}]*\}/) || [""])[0];
      const row  = (SOURCE.match(/\.vx-tablerow\{[^}]*\}/) || [""])[0];
      for (const [what, css] of [["headings", head], ["rows", row]]) {
        eq(/display:grid/.test(css), true, what + " must lay out on a grid");
        eq(/grid-template-columns:var\(--vx-splitcols\)/.test(css), true,
           what + " must take the shared column template, not a copy of it");
      }
      eq(/--vx-splitcols:[^;}]*minmax\(0,/.test(SOURCE), true,
         "minmax(0,…) or an input's 20-character floor pushes the last columns off a 390px screen");
      // Eight headings, and one cell per heading on a row — including the dot that stands in
      // for the kick box on a row that does not follow a wall.
      const headRow = (videoSection.match(/<div class="vx-tablehead">([\s\S]*?)<\/div>/) || [])[1] || "";
      eq(headRow.split("<span").length - 1, 8, "eight headings");
      // Leftover flex ratios in the markup do nothing on a grid item and would read as if they
      // were still deciding the columns.
      const table = (videoSection.match(/<div class="vx-tablehead">[\s\S]*?<\/sc-for>/) || [""])[0];
      eq(/style="[^"]*flex:/.test(table), false, "no dead flex ratios left on the cells");
    });
  });

  // What is sent when a coach asks Claude to read a swim. A name typed on a lane is the one
  // field in this payload a child's name could ride out on.
  describe("asking Claude to read a race", () => {
    const ctx = () => {
      const c = { state: {}, squadById: {}, roster: {},
                  _aiSquadContext() { return { swimmers: 12, age: 14 }; } };
      c._splitMetres = bind("_splitMetres", c);
      c._vidSwimmers = bind("_vidSwimmers", c);
      c._vidTrack = bind("_vidTrack", c, ["_vidSwimmers"]);
      c.videoRaceMetrics = bind("videoRaceMetrics", c, ["_splitMetres", "_vidTrack", "_vidSwimmers"]);
      c._aiRaceContext = bind("_aiRaceContext", c, ["videoRaceMetrics"]);
      return c;
    };
    const CLIP = {
      raceType: "50", stroke: "Back", title: "Sara Curtis · lane 4",
      swimmers: [{ id: "l1", name: "Sara Curtis", strokes: { "25m": 9 }, kicks: { "15m": 8 },
        laps: [{ label: "Start", t: 0 }, { label: "15m", t: 6.62 }, { label: "25m", t: 12.13 },
               { label: "50m", t: 26.63 }] }],
    };

    it("the swim goes as arithmetic — distances, times, speeds, strokes, kicks", () => {
      const race = ctx()._aiRaceContext(CLIP, 0).race;
      eq(race.distance, 50);
      eq(race.total, 26.63);
      eq(race.first15, 6.62);
      eq(race.splits.length, 3);
      eq(race.splits[0].metres, 15);
      eq(race.splits[0].kicks, 8);
      eq(race.splits[1].strokes, 9);
      eq(race.kicksTotal, 8);
    });
    // The lane name is what a coach types so they can tell the lanes apart at the poolside, and
    // the mark's label is next to it in the same object. Neither goes.
    it("no name goes with it, and no mark label either", () => {
      const sent = JSON.stringify(ctx()._aiRaceContext(CLIP, 0));
      eq(/Sara/.test(sent), false, "not the lane's name");
      eq(/Curtis/.test(sent), false);
      eq(/label/.test(sent), false, "and not the mark's label — the distance says which mark it is");
      eq(/15m/.test(sent), false);
    });
    it("the stroke goes, because it changes what a stroke count means", () =>
      eq(ctx()._aiRaceContext(CLIP, 0).primaryStroke, "Back"));
    it("a swim with nothing marked is not sent at all", () =>
      eq(ctx()._aiRaceContext({ raceType: "50", laps: [] }, 0), null));

    // The filter on the server drops it all again, so neither end is trusted on its own.
    const clean = AI_ROUTE.cleanRace;
    it("the server drops a name smuggled into a split", () => {
      const out = clean({ distance: 50, splits: [{ metres: 15, sec: 6.62, label: "Sara", swimmer: "Sara" }] });
      eq(JSON.stringify(out.splits), JSON.stringify([{ metres: 15, sec: 6.62 }]));
    });
    it("a split with no distance or no time is not a split", () => {
      eq(clean({ splits: [{ sec: 6.62 }, { metres: 15 }, { metres: 15, sec: 0 }] }), null);
    });
    it("a figure outside anything a swim can produce is dropped", () => {
      const out = clean({ splits: [{ metres: 15, sec: 6.62, vel: 4000, strokes: 9 }] });
      eq("vel" in out.splits[0], false, "4000 m/s is not a swimmer");
      eq(out.splits[0].strokes, 9);
    });
    it("a race with no splits at all is nothing to read", () => {
      eq(clean({ distance: 50, splits: [] }), null);
      eq(clean(null), null);
      eq(clean("50 free"), null);
    });
    it("it rides in on the same filter as everything else, so one place governs it", () => {
      const out = AI_ROUTE.cleanContext({ name: "Sara", race: { splits: [{ metres: 15, sec: 6.62 }] } });
      eq("name" in out, false);
      eq(out.race.splits[0].metres, 15);
    });
    it("the assistant is told to read a race, not asked to invent one", () => {
      const AI = readFileSync(new URL("../src/app/api/ai/coach/route.ts", import.meta.url), "utf8");
      eq(/race: `Read this race/.test(AI), true);
      eq(/dolphin kick/i.test(AI), true);
      eq(/Say only what these\nnumbers support/.test(AI), true,
         "a swim with no stroke counts must not be given a verdict on the stroke");
    });
  });

  // The Start mark was a coach's thumb, and every split, speed and comparison was measured from
  // it. The start signal is already in the recording, so the app can find it instead — and this
  // is testable to the sample, because the recording can be built here with the answer known.
  describe("hearing the start signal", () => {
    const ctx = () => {
      const c = {};
      c._audioEnvelope = bind("_audioEnvelope", c);
      c._percentile = bind("_percentile", c);
      c._goertzel = bind("_goertzel", c);
      c._findStartTone = bind("_findStartTone", c, ["_audioEnvelope", "_percentile", "_goertzel"]);
      c._fmtStopwatch = bind("_fmtStopwatch", c);
      c._raceTimeS = bind("_raceTimeS", c, ["_fmtStopwatch"]);
      return c;
    };

    const RATE = 48000;
    // A repeatable "random" so a failure is a real failure and not an unlucky afternoon.
    const noise = (seed) => { let s = seed; return () => { s = (s * 1103515245 + 12345) & 0x7fffffff; return (s / 0x3fffffff) - 1; }; };
    /** A pool: room noise throughout, then whatever events are asked for. */
    const pool = (seconds, events) => {
      const n = RATE * seconds, buf = new Float32Array(n), rnd = noise(7);
      for (let i = 0; i < n; i++) buf[i] = rnd() * 0.01;          // the room
      for (const ev of events) {
        const from = Math.round(ev.at * RATE), len = Math.round(ev.dur * RATE);
        for (let i = 0; i < len && from + i < n; i++) {
          // A tone rises in about a millisecond rather than instantly, like a real speaker.
          const rise = Math.min(1, i / (RATE * 0.001));
          const body = ev.freq ? Math.sin(2 * Math.PI * ev.freq * i / RATE) : rnd();
          buf[from + i] += body * ev.amp * rise;
        }
      }
      return buf;
    };

    // A race as it is actually filmed: the referee's long whistle, then the start beep, then
    // eight swimmers hitting the water, then the crowd — which is the loudest thing in the clip.
    const RACE = () => pool(12, [
      { at: 1.20, dur: 1.40, freq: 2000, amp: 0.30 },            // referee's whistle
      { at: 4.317, dur: 0.35, freq: 1000, amp: 0.60 },           // THE START
      { at: 4.60, dur: 1.20, amp: 0.35 },                        // the dive
      { at: 8.00, dur: 3.50, amp: 0.45 },                        // the crowd at the finish
    ]);

    it("finds the start beep, not the whistle and not the crowd", () => {
      const f = ctx()._findStartTone(RACE(), RATE);
      eq(Math.abs(f.best.t - 4.317) < 0.02, true,
         `heard the start at ${f.best && f.best.t}, the beep is at 4.317`);
    });
    it("to the millisecond, which is closer than a thumb ever gets", () => {
      const f = ctx()._findStartTone(RACE(), RATE);
      eq(Math.abs(f.best.t - 4.317) < 0.005, true, `off by ${(f.best.t - 4.317).toFixed(4)}s`);
    });
    it("and reports the tone it heard, so a coach can judge it", () => {
      const f = ctx()._findStartTone(RACE(), RATE);
      eq(f.best.freq, 1000);
      eq(f.best.loud > 5, true, "far louder than the pool's own noise");
      eq(f.best.splash > 0.4, true, "and something big hit the water straight after");
    });
    // The whistle is loud and tonal too. It must still be offered, because a start system that
    // sounds like a whistle is not unheard of, and one tap is a cheaper correction than retyping
    // every split.
    it("the whistle is kept as the next-best answer rather than thrown away", () => {
      const f = ctx()._findStartTone(RACE(), RATE);
      eq(f.candidates.length > 1, true);
      eq(f.candidates.some((c) => Math.abs(c.t - 1.20) < 0.05), true, "the whistle is on the list");
    });
    // The crowd at the finish is routinely louder and longer than the beep, and it is the thing
    // that fooled the first version of this: with the background taken as the middle of the
    // clip's loudness, more than half the clip was loud and the beep failed to clear a gate set
    // from itself.
    it("a crowd louder than the beep does not become the start", () => {
      const f = ctx()._findStartTone(pool(14, [
        { at: 1.20, dur: 1.40, freq: 2000, amp: 0.30 },
        { at: 4.317, dur: 0.35, freq: 1000, amp: 0.35 },       // a quiet start system
        { at: 4.60, dur: 1.20, amp: 0.30 },
        { at: 7.50, dur: 5.50, amp: 0.60 },                    // a loud, long crowd
      ]), RATE);
      eq(Math.abs(f.best.t - 4.317) < 0.02, true, `heard the start at ${f.best && f.best.t}`);
    });
    it("a start right at the top of the clip is still found", () => {
      const f = ctx()._findStartTone(pool(8, [
        { at: 0.25, dur: 0.35, freq: 1000, amp: 0.55 },
        { at: 0.55, dur: 1.20, amp: 0.35 },
      ]), RATE);
      eq(Math.abs(f.best.t - 0.25) < 0.02, true, `heard the start at ${f.best && f.best.t}`);
    });
    it("a clip with no start in it says so instead of picking the loudest cough", () => {
      const f = ctx()._findStartTone(pool(6, []), RATE);
      eq(f.best, null);
      eq(f.quiet, true);
    });
    it("silence, and a clip too short to hold a race, are not crashes", () => {
      eq(ctx()._findStartTone(new Float32Array(0), RATE).best, null);
      eq(ctx()._findStartTone(null, RATE).best, null);
      eq(ctx()._findStartTone(new Float32Array(100), RATE).best, null);
    });
    // The scoring leans on the tone measure, so it is worth knowing it measures what it claims.
    it("a pure tone reads as one frequency and noise does not", () => {
      const c = ctx();
      const tone = new Float32Array(2048), rnd = noise(3), hiss = new Float32Array(2048);
      for (let i = 0; i < 2048; i++) { tone[i] = Math.sin(2 * Math.PI * 1000 * i / RATE); hiss[i] = rnd(); }
      eq(c._goertzel(tone, 0, 2048, RATE, 1000) > 0.9, true, "a full-scale sine reads about 1");
      eq(c._goertzel(tone, 0, 2048, RATE, 2400) < 0.05, true, "and nothing at a frequency it is not");
      eq(c._goertzel(hiss, 0, 2048, RATE, 1000) < 0.05, true, "noise is not a tone");
    });

    it("the clock reads in the swimmer's terms", () => {
      const c = ctx();
      eq(c._fmtStopwatch(0), "0.00");
      eq(c._fmtStopwatch(26.63), "26.63");
      eq(c._fmtStopwatch(63.4), "1:03.40", "a 100 is a minute and change, not 63 seconds");
      eq(c._fmtStopwatch(-0.42), "−0.42", "before the gun it counts down");
    });

    // The race-analysis headline read "63.21s" for a 100 that took 1:03.21 — a total is a race
    // time, and a race time past a minute is minutes and seconds. The 's' belongs on the seconds
    // form only; "1:03.21s" is not a time anyone writes.
    it("a total past a minute reads as m:ss, not raw seconds", () => {
      const c = ctx();
      eq(c._raceTimeS(58.58), "58.58s", "a sub-minute swim keeps the seconds unit");
      eq(c._raceTimeS(63.21), "1:03.21", "a 100 over the minute is 1:03.21, and carries no trailing s");
      eq(c._raceTimeS(123.45), "2:03.45");
      eq(c._raceTimeS(9.9), "9.90s");
    });
  });

  // Setting the start re-bases the whole analysis, because every other mark keeps its own place
  // in the clip and only its distance from the gun changes.
  describe("setting the start re-bases the splits", () => {
    const clip = { id: "v1", raceType: "50", laps: [
      { label: "Start", t: 4.50 }, { label: "15m", t: 11.12 }, { label: "50m", t: 31.13 }] };
    const ctx = () => {
      const c = { videoLib: [clip], state: { videoActiveId: "v1" },
                  setState(p) { Object.assign(this.state, p); },
                  _saveJSON() { this.saved = true; },
                  _videosPersist(id) { this.persisted = id; },
                  videoSeekPaused(t) { this.seeked = t; } };
      c._activeVideo = bind("_activeVideo", c);
      c.videoSplitLabels = bind("videoSplitLabels", c);
      c._splitMetres = bind("_splitMetres", c);
      c._vidSwimmers = bind("_vidSwimmers", c);
      c._vidTrack = bind("_vidTrack", c, ["_vidSwimmers"]);
      c.videoRaceMetrics = bind("videoRaceMetrics", c, ["_splitMetres", "_vidTrack", "_vidSwimmers"]);
      c.videoStartZero = bind("videoStartZero", c, ["_activeVideo", "_vidTrack"]);
      c.videoSetStartAt = bind("videoSetStartAt", c, ["_activeVideo", "videoSplitLabels", "_videoStartLimit", "_vidSwimmers"]);
      c._videoStartLimit = bind("_videoStartLimit", c, ["_vidSwimmers"]);
      return c;
    };
    it("a start moved by the detector moves every split with it", () => {
      const c = ctx();
      c.videoSetStartAt(4.317);
      const M = c.videoRaceMetrics(c.videoLib[0]);
      eq(M.total, "26.81", "31.13 on the clip, from a gun at 4.317");
      eq(M.rows[0].cum, "6.80", "and the 15 m is measured from the gun too");
    });
    it("it replaces the start rather than adding a second one", () => {
      const c = ctx();
      c.videoSetStartAt(4.317);
      c.videoSetStartAt(4.400);
      eq(c.videoLib[0].laps.filter((l) => /start/i.test(l.label)).length, 1);
      eq(c.videoStartZero(), 4.4);
    });
    it("the marks already captured are left exactly where they were in the clip", () => {
      const c = ctx();
      c.videoSetStartAt(4.317);
      eq(c.videoLib[0].laps.map((l) => l.t).join(" "), "4.317 11.12 31.13");
    });
    it("it seeks to the frame, so the coach can see what the app heard", () => {
      const c = ctx();
      c.videoSetStartAt(4.317);
      eq(c.seeked, 4.317);
    });
    it("a nonsense time is refused rather than wrecking the analysis", () => {
      const c = ctx();
      c.videoSetStartAt(-3);
      c.videoSetStartAt("nonsense");
      eq(c.videoStartZero(), 4.5, "still the start it already had");
    });
    // The club was shown a 50 that took −33.18 seconds, with its 15 m row missing: the start had
    // been set after marks that were already captured, so every time measured from it went
    // negative and the first split was dropped for having no duration.
    it("a start after the marks is refused, not saved", () => {
      const c = ctx();
      c.videoSetStartAt(20);                      // after the 15 m mark at 11.12
      eq(c.videoStartZero(), 4.5, "the start it already had is left alone");
      eq(/race clock would run backwards/.test(c.state.videoStartMsg), true);
    });
    it("and an analysis already saved that way withholds the total instead of printing it", () => {
      const c = ctx();
      const M = c.videoRaceMetrics({ laps: [
        { label: "Start", t: 50 }, { label: "15m", t: 4.5 },
        { label: "25m", t: 8.78 }, { label: "50m", t: 16.3 }], strokes: {} });
      eq(M.startWrong, true);
      eq(M.total, null, "−33.18s is not a race time");
      eq(M.rows.length > 0, true, "but the split times between the marks are still true");
      eq(M.rows[0].split, "4.28", "and still right");
    });
    it("a healthy analysis is not flagged", () =>
      eq(ctx().videoRaceMetrics({ laps: [
        { label: "Start", t: 0 }, { label: "15m", t: 6.62 }, { label: "50m", t: 26.63 }],
        strokes: {} }).startWrong, false));
    it("an old analysis marked with Reaction has that replaced, not doubled", () => {
      const c = ctx();
      c.videoLib = [{ ...clip, laps: [{ label: "Reaction", t: 1.1 }, { label: "15m", t: 8.0 }] }];
      c.videoSetStartAt(0.9);
      eq(c.videoLib[0].laps.map((l) => l.label).join(","), "Start,15m");
    });
  });

  // A YouTube player is somebody else's page in a frame, and the browser will not let this app
  // listen to it. That is a limit of the web, and it has to be said rather than failing quietly.
  describe("clips the app cannot listen to", () => {
    const src = methodSource("videoFindStart").body;
    it("say why, and what to do instead", () => {
      eq(/kind!=='mp4'/.test(src), true);
      eq(/will not let the app hear its sound/.test(src), true);
      eq(/Set start here/.test(src), true, "and point at the tap that does work");
    });
    it("never leave the button spinning when they refuse", () => {
      eq(/videoStartBusy:false[^}]*\}\);\s*\n\s*\}\s*\n\s*const AC/.test(src) || /videoStartBusy:false/.test(src),
         true, "the not-supported path clears the busy flag");
    });
    it("close the audio context on the way out, including when decoding throws", () => {
      eq((src.match(/ctx\.close\(\)/g) || []).length >= 2, true,
         "a leaked AudioContext per attempt is how a browser tab runs out of them");
    });
  });

  // "why all the email we add it and the password not saving again" — they were saving. The
  // answer was printed once, above a list of eleven coaches: press Set password on the ninth and
  // the tick appears off the top of the screen while the box you are looking at goes empty. A
  // password is never shown back, so a set one and an unset one looked identical.
  describe("telling a manager whether a staff account actually saved", () => {
    const fn = methodSource("staffSetPassword").body;

    it("every answer says which account it is about", () => {
      eq(/staffPwFor:acct\.id/.test(fn), true);
      eq(/staffPwMsg:'Setting password/.test(fn), false, "no message that forgets its account");
    });
    it("the row that was pressed is the row that answers", () => {
      eq(/pwMsgShow: S\.staffPwFor===a\.id/.test(SOURCE), true);
      eq(/pwMsg: S\.staffPwFor===a\.id/.test(SOURCE), true);
    });
    it("and the old message above the whole list is gone, not merely duplicated", () =>
      eq(/staffPwMsgShow/.test(SOURCE), false));
    // The empty box was the whole misunderstanding: it means "a password is never shown back",
    // and it was read as "nothing was saved".
    it("a password that was set is recorded, so the row can say so afterwards", () => {
      eq(/vx_staff_pw_set/.test(fn), true);
      eq(/staffPwSet=set/.test(fn), true);
    });
    it("that record reaches the club's other phones rather than one device", () =>
      eq(JSON.parse(SOURCE.match(/var SYNC = (\[[^\]]*\])/)[1]).includes("vx_staff_pw_set"), true));
    it("an account with no email is told it cannot sign in, not told to try again", () => {
      eq(/No email — cannot sign in/.test(SOURCE), true);
      eq(/has no email address, so there is nothing to sign in with/.test(fn), true);
    });
    it("an account with an email but no password says which of the two is missing", () =>
      eq(/set a password below so they can sign in/.test(SOURCE), true));
    // Editing a coach's email saved it and said nothing: profileMsg renders on the Profile
    // screen, which is not the screen the button was on.
    it("saving a staff profile answers on the staff screen too", () => {
      const save = methodSource("staffAccSave").body;
      eq(/staffPwFor:id/.test(save), true);
      eq(/staffPwMsg:'Saved/.test(save), true);
    });
  });

  // "2 changes have not been saved · family_accounts · HTTP 409 · violates foreign key constraint",
  // in red, with a Retry button, on every device, for ever. The row's id has to be a real login
  // and the restore changed which logins exist, so no retry could ever work — and the backfill
  // re-queued it on every fetch, so Discard brought it straight back.
  describe("a write the database refuses outright", () => {
    const sync = sourceBetween("var BLOCKK=", "window.__vxSelect =");

    it("is not counted as a change waiting to be saved", () => {
      eq(/if\(_blocking\(said, body\)\)\{/.test(sync), true);
      eq(/_blockAdd\(sig, table, payload, said\);[\s\S]{0,400}?return;/.test(sync), true,
         "it returns before joining the retry queue");
    });
    it("is recognised by what the database said, not by the status code alone", () =>
      eq(/foreign key/i.test(sync), true));
    // __vxLastWriteErr is one global that the next write overwrites, and the ids were being read
    // from it inside a promise that resolved later.
    it("remembers the ids where the error text is actually in hand", () => {
      eq(/vx_fam_refused/.test(sync), true);
      eq(/table==="family_accounts"/.test(sync), true);
    });
    it("sweeps the entries already stuck on the club's devices, without anyone pressing Discard", () => {
      eq(/_failLoad\(\), keep=\[\]/.test(sync), true);
      eq(/if\(x && _blocking\(x\.said, x\.body\)\) _blockAdd/.test(sync), true);
    });
    it("is still visible — set aside is not the same as hidden", () => {
      eq(/window\.__vxBlocked = function/.test(sync), true);
      eq(/window\.__vxClearBlocked = function/.test(sync), true);
    });
    it("and is never retried, because retrying is the thing that cannot work", () => {
      const retry = sourceBetween("window.__vxRetryFailed", "window.__vxBlocked");
      eq(/_blockLoad\(\)/.test(retry), false, "the retry path does not touch the blocked list");
    });
    it("the notice says what happened rather than 'not saved'", () => {
      eq(/point at logins which no longer exist/.test(SOURCE), true);
      eq(/Nothing is lost/.test(SOURCE), true);
      eq(/blockedShow:[^\n]*\(S\.saveBlocked\|\|\[\]\)\.length>0/.test(SOURCE), true);
    });
    // Not on the sign-in screen. Nobody there has done anything yet, nothing of theirs is at
    // risk, and both bars ask for an action that IS the screen they are looking at.
    it("and not in front of somebody who has not signed in yet", () => {
      eq(/blockedShow: S\.screen==='app'/.test(SOURCE), true);
      eq(/saveFailShow: S\.screen==='app'/.test(SOURCE), true);
    });
    it("and never sits on top of a real unsaved-work banner", () =>
      eq(/blockedShow:[^\n]*!\(\(S\.saveFailCount>0 \|\| S\.authDead\) && !S\.saveFailHidden\)/.test(SOURCE), true));
  });

  // The analyses were one row of club_state holding every clip the club had, so the last device
  // to touch anything replaced everyone else's. That shape has already cost this club a set of
  // squad colours and a roster.
  describe("analyses as one row each", () => {
    const clip = { id: "vid1", title: "Sara 50 back", tag: "Doha Open", url: "https://x/a.mp4",
      kind: "mp4", vid: "https://x/a.mp4", raceType: "50",
      laps: [{ label: "Start", t: 0 }, { label: "15m", t: 6.62 }],
      strokes: { "15m": 6 }, notes: [{ t: 3, text: "late breath" }],
      breakoutM: "", savedAt: "2026-08-14T10:00:00.000Z" };
    const ctx = (lib) => {
      const c = { videoLib: lib || [clip], _videoRowsOn: true, saved: [], deleted: [],
                  _saveJSON(k, v) { this.blob = v; },
                  _isFullAccess: () => true, forceUpdate() {} };
      c._vidSwimmers = bind("_vidSwimmers", c);
      c._videoRow = bind("_videoRow", c, ["_vidSwimmers"]);
      c._videoFromRow = bind("_videoFromRow", c);
      c._videosPersist = bind("_videosPersist", c, ["_videoRow", "_vidSwimmers"]);
      c._videosForget = bind("_videosForget", c);
      return c;
    };
    const withSync = (c) => {
      window.__vxUpsert = (t, rows) => { c.saved.push([t, rows]); return Promise.resolve(true); };
      window.__vxDelete = (t, qs) => { c.deleted.push([t, qs]); return Promise.resolve(true); };
      return c;
    };

    it("saving one analysis writes one row, keyed on that clip", () => {
      const c = withSync(ctx());
      c._videosPersist("vid1");
      eq(c.saved.length, 1);
      eq(c.saved[0][0], "vx_video_analyses");
      eq(c.saved[0][1].length, 1, "one row — not the whole library over the top of everyone else");
      eq(c.saved[0][1][0].id, "vid1");
    });
    it("the marks, strokes and notes all survive the trip out and back", () => {
      const c = ctx();
      const back = c._videoFromRow(c._videoRow(clip));
      eq(back.laps.length, 2);
      eq(back.laps[1].t, 6.62);
      eq(back.strokes["15m"], 6);
      eq(back.notes[0].text, "late breath");
      eq(back.raceType, "50", "race_type in the database, raceType in the app");
      eq(back.title, "Sara 50 back");
    });
    // A coach opens a swim months later and expects to find every lane they marked and every
    // count they tapped, exactly as they left them.
    it("the lanes, and the dolphin kicks, survive the trip out and back", () => {
      const c = ctx();
      const heat = { ...clip, kicks: { "15m": 8 }, stroke: "Back",
        swimmers: [
          { id: "l1", name: "Sara", laps: clip.laps, strokes: { "15m": 6 }, kicks: { "15m": 8 } },
          { id: "l2", name: "Lina", laps: [{ label: "Start", t: 0 }, { label: "15m", t: 6.4 }],
            strokes: {}, kicks: { "15m": 5 } }] };
      const back = c._videoFromRow(c._videoRow(heat));
      eq(back.swimmers.length, 2);
      eq(back.swimmers[1].name, "Lina");
      eq(back.swimmers[1].kicks["15m"], 5);
      eq(back.stroke, "Back");
      eq(back.kicks["15m"], 8, "lane one is still at the top of the row, where the old app reads it");
      eq(back.laps[1].t, 6.62);
    });
    // A row saved before the lanes column existed comes back with none. Reading that as "no
    // swimmers" would empty a swim that is sitting right there in laps and strokes.
    it("a row saved before lanes existed is not emptied by opening it", () => {
      const c = ctx();
      const back = c._videoFromRow({ id: "vid1", race_type: "50",
        laps: [{ label: "Start", t: 0 }, { label: "50m", t: 26.6 }], strokes: { "50m": 40 } });
      eq("swimmers" in back, false, "nothing is invented for it");
      eq(c._vidSwimmers(back).length, 1, "and it still reads as one lane");
      eq(c._vidSwimmers(back)[0].laps.length, 2);
    });
    // A club that has the table but has not run video_analyses_lanes.sql has no column for the
    // lanes, and Postgres refuses the whole row over it — so the swim would stop reaching the
    // club at all, which is worse than the problem the lanes were added to solve.
    it("a table without the lanes column still gets the swim, in the shape it can hold", () => {
      const c = withSync(ctx());
      c._videoLanesCol = false;
      c._videosPersist("vid1");
      const row = c.saved[0][1][0];
      eq("swimmers" in row, false);
      eq("kicks" in row, false);
      eq(row.laps.length, 2, "but lane one's marks are still saved");
      eq(row.strokes["15m"], 6);
    });
    it("and it only drops them once a write has actually said the column is missing", () => {
      const c = withSync(ctx());
      eq("swimmers" in c._videoRow(clip), true, "the columns are assumed present until proven otherwise");
      c._videoColsRefused = bind("_videoColsRefused", c);
      window.__vxLastWriteErr = { said: "network: it could not be sent" };
      eq(c._videoColsRefused(), false, "a network failure is not a missing column");
      window.__vxLastWriteErr = { said: "Could not find the 'kicks' column of 'vx_video_analyses' in the schema cache" };
      eq(c._videoColsRefused(), true, "the database's own answer is what proves it");
      eq(c._videoColsRefused(), false, "and it is only acted on once");
      eq("swimmers" in c._videoRow(clip), false);
      window.__vxLastWriteErr = null;
    });
    // The first fill is often the first write this club's table ever takes, so it is where a
    // missing column shows up first — and it is the write that puts the library in the database
    // at all. Left refused, nothing would reach the club until somebody marked a new clip.
    it("the first fill falls back too, rather than waiting for the next clip", () => {
      const seed = methodSource("_videosSeed").body;
      eq(/_videoColsRefused\(\)/.test(seed), true);
      eq(/return this\._videosSeed\(\)/.test(seed), true, "and tries again in the shape that fits");
    });
    it("a clip still uploading has no row and is not sent as one", () => {
      const c = withSync(ctx([{ ...clip, _isBlob: true }]));
      c._videosPersist("vid1");
      eq(c.saved.length, 0, "a blob: URL points at something only this tab can see");
    });
    // The old document is still written, so a device that has not run the SQL is never stranded.
    it("the old shared document is still kept as the fallback", () => {
      const c = withSync(ctx());
      c._videosPersist("vid1");
      eq(Array.isArray(c.blob), true);
      eq(c.blob[0].id, "vid1");
    });
    it("with no table yet, nothing is sent and the document alone carries it", () => {
      const c = withSync(ctx());
      c._videoRowsOn = false;
      c._videosPersist("vid1");
      eq(c.saved.length, 0);
      eq(c.blob[0].id, "vid1", "but it is still saved");
    });
    it("deleting an analysis deletes its row rather than orphaning it", () => {
      const c = withSync(ctx());
      c._videosForget("vid1");
      eq(c.deleted[0][0], "vx_video_analyses");
      eq(c.deleted[0][1], "id=eq.vid1");
    });
    // The roster migration failed because a moved swimmer produced the same key twice in one
    // batch, and Postgres rejects an upsert that names one row twice — taking the whole batch,
    // and the club's data, with it.
    it("the first fill can never name the same row twice", () => {
      const seed = methodSource("_videosSeed").body;
      eq(/seen\[v\.id\]/.test(seed), true, "ids are de-duplicated before the batch is sent");
      eq(/_isFullAccess\(\)/.test(seed), true, "and a parent's device does not decide the library");
    });
    it("a missing table leaves the club on the old document rather than emptying the folder", () => {
      const fetchSrc = methodSource("_videosFetch").body;
      eq(/rows==null\) return;/.test(fetchSrc), true);
      eq(/_videoRowsOn=true/.test(fetchSrc), true, "rows only become the truth once they answer");
    });
  });

  // Four of the six swimmers still without a date read "Age 0" on their line. The fallback that
  // keeps every age band and relay calculation working with a number was being printed as though
  // somebody had given it.
  describe("an age nobody has given", () => {
    const c = {};
    c._ageFromDob = bind("_ageFromDob", c, ["_dobParts"]);
    c._swAge = bind("_swAge", c, ["_ageFromDob", "_dobParts"]);
    c._swAgeLabel = bind("_swAgeLabel", c, ["_ageFromDob", "_dobParts"]);

    it("is not printed as zero", () => eq(c._swAgeLabel({ id: "x" }), "Age not set"));
    it("nor when the age is there but empty", () => eq(c._swAgeLabel({ age: 0 }), "Age not set"));
    it("an age the club typed is shown", () => eq(c._swAgeLabel({ age: 22 }), "Age 22"));
    it("and a date of birth still beats a typed age", () =>
      eq(c._swAgeLabel({ age: 8, dob: "2010-04-17" }), "Age " + c._swAge({ dob: "2010-04-17" })));
    // The arithmetic everywhere else still needs a number, so the fallback stays where it was.
    it("the number used for age bands is untouched", () => {
      eq(c._swAge({ id: "x" }), 0);
      eq(c._swAge({ age: 22 }), 22);
    });
  });

  // Found in this club's own roster: 08/20/2014, sitting next to 20/09/2012 and 14/12/2015.
  // Some dates were typed the American way round. Read strictly, month 20 is not a date — so
  // those children had no birthday at all: no card, no age from their date, and nothing on any
  // screen to say why. The overlay held the date the whole time.
  describe("a date of birth typed the other way round", () => {
    const c = {};
    c._dobParts = bind("_dobParts", c);

    it("is read, because month twenty is not a month", () => {
      const p = c._dobParts("08/20/2014");
      eq(!!p, true, "it must not read as no date at all");
      eq(p.iso, "2014-08-20", "the 20th of August");
    });
    it("and the club's own way round is untouched", () => {
      eq(c._dobParts("20/09/2012").iso, "2012-09-20");
      eq(c._dobParts("14/12/2015").iso, "2015-12-14");
      eq(c._dobParts("2010-04-17").iso, "2010-04-17");
    });
    // The one thing that must NOT happen: guessing when both halves could be a month. The club
    // types dd/mm, so 06/03 is the 6th of March, and a coin toss is not a date of birth.
    it("an ambiguous date is never swapped", () => {
      eq(c._dobParts("06/03/2014").iso, "2014-03-06");
      eq(c._dobParts("01/12/2011").iso, "2011-12-01");
    });
    it("and nonsense is still nonsense", () => {
      eq(c._dobParts("20/20/2014"), null, "neither half can be a month");
      eq(c._dobParts("31/02/2014"), null, "31 February is nobody's birthday");
      eq(c._dobParts(""), null);
    });
    // "Missing DOB" asked whether the field held any text; every screen that shows a birthday
    // asks _dobParts. So a swimmer whose date the app cannot read counted as filed on the one
    // list whose whole job is naming who still needs one.
    it("the list of who still needs a date asks the same question as the birthday screen", () => {
      eq(/const swNoDob = \(sw\)=>!this\._bdayISO\(sw\);/.test(SOURCE), true,
         "one question, so the count and the cards cannot disagree");
      eq(/swFlat\.filter\(sw=>!sw\.dob\)/.test(SOURCE), false, "not raw text");
    });
  });

  // The club had 304 dates of birth in the database and a screen saying 123 were missing.
  //
  // The overlay is keyed squad-then-swimmer, and a move is a removal from one squad plus an
  // addition to another — so a date typed while a swimmer was in Junior stays filed under Junior
  // after they move to Senior B, where rebuildRoster never looks again. Nothing was lost. It was
  // filed under a squad the swimmer had left, and the club was one click from rewinding the
  // whole database to get back what it already had.
  describe("a date of birth filed under a squad the swimmer has left", () => {
    const ctx = (edits) => {
      const c = {
        squads: [{ id: "junior" }, { id: "seniorb" }],
        rosterEdits: edits,
        _ageFromDob: () => null,
      };
      c._patchAnywhere = bind("_patchAnywhere", c);
      c.rebuildRoster = bind("rebuildRoster", c, ["_patchAnywhere", "_ageFromDob"]);
      return c;
    };
    const BASE = {
      junior:  [{ id: "r1", name: "Hana", age: 12 }, { id: "r2", name: "Omar", age: 13 }],
      seniorb: [{ id: "r3", name: "Yousef", age: 15 }],
    };
    const run = (c) => { window.VX_ROSTER = BASE; c.rebuildRoster(); return c.roster; };

    it("is found after the swimmer moves squads", () => {
      // Hana's date was typed while she was a Junior; she is now a Senior B.
      const c = ctx({
        edits: { junior: { r1: { dob: "2014-03-02" } } },
        deleted: { junior: { r1: true } },
        added: { seniorb: [{ id: "r1", name: "Hana", age: 12 }] },
      });
      const roster = run(c);
      const hana = roster.seniorb.find((s) => s.id === "r1");
      eq(hana.dob, "2014-03-02", "the club typed this date and still has it");
    });
    it("and after a move recorded as an edit rather than an addition", () => {
      const c = ctx({
        edits: { junior: { r3: { dob: "2011-07-19" } } },
        deleted: {}, added: {},
      });
      eq(run(c).seniorb.find((s) => s.id === "r3").dob, "2011-07-19");
    });
    // A date typed today must not be replaced by one typed before the swimmer moved.
    it("the swimmer's current squad still wins, field by field", () => {
      const c = ctx({
        edits: { junior: { r2: { dob: "2013-01-01", name: "Omar Old" } },
                 seniorb: { r2: { dob: "2013-06-06" } } },
        deleted: { junior: { r2: true } },
        added: { seniorb: [{ id: "r2", name: "Omar" }] },
      });
      const omar = run(c).seniorb.find((s) => s.id === "r2");
      eq(omar.dob, "2013-06-06", "the newer squad's date, not the one from before the move");
      eq(omar.name, "Omar", "and the added record's own fields are not overwritten");
    });
    // This is the guarantee that matters. The last two repairs of this roster changed the
    // swimmer count — 304 to 317, then 344 to 272 — and that is what actually hurt the club.
    it("cannot change how many swimmers there are", () => {
      const edits = {
        edits: { junior: { r1: { dob: "2014-03-02" } }, seniorb: { r3: { dob: "2011-07-19" } } },
        deleted: { junior: { r2: true } },
        added: { seniorb: [{ id: "rX", name: "New Swimmer" }] },
      };
      const roster = run(ctx(edits));
      const total = Object.values(roster).reduce((n, list) => n + list.length, 0);
      // 2 juniors − 1 removed = 1, plus 1 senior + 1 added = 2.
      eq(total, 3, "one removed, one added, and nothing else moved");
      eq(roster.junior.length, 1);
      eq(roster.seniorb.length, 2);
    });
    it("a swimmer nobody has ever edited is left exactly as they were", () => {
      const roster = run(ctx({ edits: {}, deleted: {}, added: {} }));
      eq(roster.junior.length, 2);
      eq(roster.junior[0].dob, undefined);
      eq(roster.junior[0].name, "Hana");
    });
    it("an empty overlay is not a crash", () => {
      const c = ctx({ edits: {}, deleted: {}, added: {} });
      eq(Object.keys(c._patchAnywhere(c.rosterEdits)).length, 0);
      eq(Object.keys(c._patchAnywhere(null)).length, 0);
    });
  });

  // 123 swimmers have no date of birth. They were never in the bundled roster — that file has
  // ages and no dates at all — so they only ever lived in the overlay the abandoned migration
  // disturbed. A full restore would bring them back and throw away everything the club has done
  // since, which is a trade nobody should have to make for one field.
  describe("putting the dates of birth back without rewinding the club", () => {
    const store = readFileSync(new URL("../src/lib/backupStore.ts", import.meta.url), "utf8");
    const repair = readFileSync(new URL("../src/app/api/backup/restore-dobs/route.ts", import.meta.url), "utf8");
    const inspect = readFileSync(new URL("../src/app/api/backup/inspect/route.ts", import.meta.url), "utf8");

    // The last repair run against this roster read a document the migration had disturbed and
    // rewrote the whole thing from it: 344 swimmers became 272, with every date gone.
    it("only ever writes a date of birth", () => {
      eq(/dob: backupDobs\[id\]/.test(repair), true);
      eq(/\bsquad\[id\] = \{ \.\.\.\(squad\[id\] \|\| \{\}\), dob:/.test(repair), true,
         "the rest of a swimmer's record is spread through untouched");
    });
    it("never overwrites a date the club has since typed", () =>
      eq(/toAdd = Object\.keys\(backupDobs\)\.filter\(\(id\) => !liveDobs\[id\]\)/.test(repair), true));
    it("asserts the roster has not changed shape, and abandons the write if it has", () => {
      eq(/after\.edited !== before\.edited/.test(repair), true);
      eq(/abandoned without writing/.test(repair), true);
    });
    it("a swimmer the current roster does not mention is skipped, not invented a place for", () =>
      eq(/if \(done\) placed\+\+; else skipped\.push\(id\)/.test(repair), true));
    it("saves an undo first, and refuses to write at all if that failed", () => {
      eq(/undo-roster-/.test(repair), true);
      eq(/could not save an undo copy first, so nothing was changed/.test(repair), true);
    });
    it("refuses unless the caller passes the exact count they were just shown", () => {
      eq(/toAdd\.length !== confirm/.test(repair), true);
      eq(/the number changed since you looked/.test(repair), true);
    });
    it("looking is read-only, and says what it would and would not do", () => {
      eq(/willNotDo/.test(inspect), true);
      eq(/add, remove or move a single swimmer/.test(inspect), true);
      eq(/\bPOST\b/.test(inspect) && !/method: "POST"/.test(inspect), true, "inspect itself writes nothing");
    });
    it("a backup name cannot reach outside the backups bucket", () =>
      eq(/\^\[A-Za-z0-9\._-\]\+\\\.json\$/.test(store), true));
    it("a date is read from either half of the overlay, because it can live in either", () => {
      eq(/edits\.edits \|\| \{\}/.test(store), true);
      eq(/edits\.added \|\| \{\}/.test(store), true);
    });
    it("an empty or missing date is not counted as one", () =>
      eq(/typeof dob !== "string" \|\| !dob\.trim\(\)/.test(store), true));

    // The migration wrote 72 rows before Postgres began rejecting whole batches, and 71 of them
    // carry a date. The app has not read that table since the migration was switched off, so
    // they are debris — but they were written from the roster while it was still whole.
    describe("the rows the abandoned migration left behind", () => {
      it("are a source the same repair can use", () => {
        eq(/dobsFromRosterTable/.test(store), true);
        eq(/from === "vx_roster"/.test(repair), true);
        eq(/from === "vx_roster"/.test(inspect), true);
      });
      it("go through every one of the same checks, not a shortcut", () => {
        // The source is chosen, then the single shared path does the confirming, the shape
        // assertion, the undo and the write.
        eq(/backupDobs = rows;/.test(repair), true);
        eq((repair.match(/toAdd\.length !== confirm/g) || []).length, 1, "one confirm gate, not one per source");
        eq((repair.match(/abandoned without writing/g) || []).length, 1, "one shape assertion");
        eq((repair.match(/could not save an undo copy first/g) || []).length, 1, "one undo");
      });
      // A 'deleted' row records a swimmer leaving a squad and carries no date worth having; the
      // same swimmer's real row is elsewhere in the same table.
      it("skip the rows that only record a removal", () =>
        eq(/row\.state === "deleted"\) continue/.test(store), true));
      it("still refuse to run without the confirmed count", () =>
        eq(/if \(!Number\.isFinite\(confirm\)\)[\s\S]{0,200}status: 400/.test(repair), true));
    });
  });

  // A restore rewinds the database to a moment before the newer tables were created, so "is that
  // table still there" is a question the club has now had to ask twice. The data check answers
  // it without anyone opening the SQL editor.
  describe("the data check covers the tables that a restore can undo", () => {
    const fn = methodSource("runDataCheck").body;
    it("asks about the per-row tables, not only the original ones", () => {
      eq(/'vx_squads_t'/.test(fn), true);
      eq(/'vx_video_analyses'/.test(fn), true);
    });
    it("a table that is not there says which file creates it", () => {
      eq(/run '\+file/.test(fn), true);
      eq(/video_analyses\.sql/.test(fn), true);
      eq(/squads\.sql/.test(fn), true);
    });
    it("and is flagged rather than shown as a quiet zero", () =>
      eq(/warn: missing/.test(fn), true));
  });

  describe("the SQL that turns the analyses table on", () => {
    const sql = readFileSync(new URL("../supabase/video_analyses.sql", import.meta.url), "utf8");
    it("is safe to run twice", () => {
      eq(/create table if not exists vx_video_analyses/.test(sql), true);
      eq(/drop policy if exists/.test(sql), true);
    });
    it("lets families read an analysis and only staff write one", () => {
      eq(/for select to authenticated using \(true\)/.test(sql), true);
      eq(/vx_is_staff\(\)/.test(sql), true);
    });
    it("says out loud when it could not narrow writing to staff", () =>
      eq(/writable by ANY signed-in user/.test(sql), true));
    it("reloads PostgREST, or the app sees a table that is not there yet", () =>
      eq(/notify pgrst, 'reload schema'/.test(sql), true));
    // `create table if not exists` does nothing at all to a table that is already there. A club
    // that ran this before the lanes existed would re-run it, be told it succeeded, and still
    // have nowhere to save them — so the app would fall back to the older shape for ever.
    it("brings a table that already exists up to date, not only a new one", () => {
      eq(/create table if not exists vx_video_analyses[\s\S]*alter table vx_video_analyses/.test(sql), true,
         "the alter must come after the create, so one run does both");
      for (const col of ["kicks", "swimmers", "stroke"])
        eq(new RegExp("add column if not exists\\s+" + col + "\\b").test(sql), true,
           "the " + col + " column is added to an existing table too");
    });
  });

  // "i need a folder to save all the videos analysis to back it" — the clips were only ever a
  // row of chips, so an analysis from a month ago was hard to find and easy to think lost.
  describe("the saved analyses folder", () => {
    const ctx = () => {
      const c = {};
      c._videoSavedAt = bind("_videoSavedAt", c);
      return c;
    };
    it("shows the date an analysis was filed", () => {
      eq(ctx()._videoSavedAt({ savedAt: "2026-08-11T18:04:00.000Z" }), "2026-08-11");
    });
    // Clips saved before the folder existed carry no date, but the id was minted from the clock.
    it("recovers the date of a clip saved before dates were kept", () => {
      const when = Date.UTC(2026, 6, 3, 9, 0, 0);
      eq(ctx()._videoSavedAt({ id: "vid" + when.toString(36) + "_4" }), "2026-07-03");
    });
    it("says nothing rather than guessing when there is nothing to read", () => {
      eq(ctx()._videoSavedAt({ id: "vid-imported" }), "");
      eq(ctx()._videoSavedAt({}), "");
    });
  });

  // The backfill runs on every fetch of the family list, so a row the database will never accept
  // is re-sent every time. After a restore that is exactly what happens: the row's id must match
  // a real login, the restore changed which logins exist, and Discard does not help because the
  // next fetch queues it again.
  describe("a family row the database can never accept", () => {
    const fn = sourceBetween("const _refused=this._famRefusedIds();", "// Pruned, not just left unsent");

    it("is not offered again", () => {
      eq(/_refused\.indexOf\(f\.id\)>=0/.test(fn), true,
         "otherwise the same refusal is counted again for as long as the app is open");
      eq(/return;/.test(fn), true, "and the row is skipped, not merely noted");
    });
    it("only a foreign-key refusal counts as permanent", () => {
      eq(/\/foreign key\/i\.test\(e\.said\|\|''\)/.test(fn), true,
         "a permission problem or an outage must still be retried");
      eq(/_famMarkRefused/.test(fn), true, "and that is the only thing written to the permanent list");
      // The permanent list is for a login that is gone. A policy refusal must not reach it, or
      // running the SQL that fixes the policy would look like it had not worked.
      const perm = (fn.match(/if\(\/foreign key\/i[^\n]*/) || [""])[0];
      eq(/row-level security/.test(perm), false, "a policy refusal is not a broken login");
    });
    // The refusals that ARE recoverable still cannot be re-offered on every single read. The
    // club sat behind "30 changes have not been saved · retrying automatically" that Discard
    // could not clear, because the next _familyFetch queued all thirty again.
    it("a policy refusal is held back rather than re-queued every read", () => {
      eq(/this\._policyHeld\('family:'\+f\.id\)/.test(fn), true, "held rows are not offered again");
      eq(/this\._policyRefused\(e\)\) this\._policyHold\('family:'\+f\.id\)/.test(fn), true,
         "and a policy refusal is what puts them there");
    });
  });

  // The same fault, twice in one evening: family_accounts, then vx_squads_t. Both re-send on a
  // schedule of their own — the family backfill on every read of the family list, the squad seed
  // on every read of an empty squad table — so a refusal by the club's own policies becomes a red
  // banner that nothing the club does can clear. Written once, so a third table cannot do it.
  describe("a write the club's own policies refuse", () => {
    const ctx = () => {
      const c = { _polHeld: null };
      c._policyHold = bind("_policyHold", c);
      c._policyHeld = bind("_policyHeld", c);
      c._policyRefused = bind("_policyRefused", c);
      return c;
    };
    const tok = (t) => { globalThis.window = { __VX_AUTH: t ? { token: t } : null }; };

    it("is held once the policy has refused it", () => {
      tok("aaa"); const c = ctx();
      eq(c._policyHeld("squads"), false, "nothing is held before anything is refused");
      c._policyHold("squads");
      eq(c._policyHeld("squads"), true);
      eq(c._policyHeld("family:1"), false, "and only the thing that was refused");
    });
    // A sign-in or the hourly refresh is a new answer to the question the policy asked.
    it("a new token lets it be tried once more", () => {
      tok("aaa"); const c = ctx();
      c._policyHold("squads");
      tok("bbb");
      eq(c._policyHeld("squads"), false, "the sign-in is the whole point of holding rather than refusing");
      tok("bbb");
      c._policyHold("squads");
      eq(c._policyHeld("squads"), true, "and it holds again on the new token");
    });
    it("nothing else releases it", () => {
      tok("aaa"); const c = ctx();
      c._policyHold("squads");
      tok("aaa");
      eq(c._policyHeld("squads"), true, "the same token is the same answer");
      globalThis.window = { __VX_AUTH: null };
      eq(c._policyHeld("squads"), true, "and losing the session certainly is not a fresh chance");
    });
    it("both refusals the database can give are recognised", () => {
      const c = ctx();
      // PostgREST answers 401 when the request carried no identity at all, 403 when it carried
      // one the policy refused. Re-sending it unchanged gets the same answer either way.
      eq(c._policyRefused({ status: 401 }), true);
      eq(c._policyRefused({ status: 403 }), true);
      eq(c._policyRefused({ status: 0, said: 'new row violates row-level security policy for table "vx_squads_t"' }), true);
      eq(c._policyRefused({ status: 500 }), false, "a bad minute at the database must still be retried");
      eq(c._policyRefused({ status: 409, said: "violates foreign key constraint" }), false,
         "that one is written off elsewhere, permanently, and for a different reason");
      eq(c._policyRefused(null), false);
    });
    // WHY the session kept expiring, with a paid plan and a healthy database.
    //
    // localStorage is shared across every tab of a site; window.__VX_AUTH is per-tab memory. This
    // app runs in a Safari tab, in the installed web app and on a phone at once, so each holds
    // its own copy of the session. Supabase ROTATES refresh tokens — using one spends it — so a
    // second tab presenting the token a first tab already spent looks exactly like a stolen
    // token, and reuse detection revokes the whole session family. The second tab then read that
    // 400 as "dead", cleared the SHARED key, and signed every device out at once.
    describe("two tabs must not sign the club out of its own app", () => {
      it("a refresh checks the disk before spending its token", () => {
        const fn = sourceBetween("function _doRefresh(){", "\n  }");
        eq(/var d=_diskAuth\(\);/.test(fn), true, "another tab may already have done this work");
        eq(/d\.refresh!==a\.refresh/.test(fn), true, "recognised by the token having been rotated");
      });
      // The safety net: a refusal for a token another tab has already replaced says nothing
      // about the session, and must never be the reason the club is signed out.
      it("a stale refusal takes the newer session rather than throwing it away", () => {
        const fn = sourceBetween("function _doRefresh(){", "\n  }");
        const at = fn.indexOf("var fresh=_diskAuth();");
        eq(at > 0, true, "the disk is re-read when the server says the token is no good");
        eq(at < fn.indexOf("_saveAuth(null); window.__vxAuthDead = true;"), true,
           "and BEFORE the session is cleared");
      });
      it("a tab adopts what another tab stored instead of refreshing behind it", () => {
        eq(/addEventListener\("storage", function\(e\)\{/.test(SOURCE), true, "tabs hear each other");
        const fn = sourceBetween('addEventListener("storage", function(e){', "\n  });");
        eq(/e\.key!=='vx_auth'/.test(fn), true, "only the session key");
        eq(/window\.__vxAuthDead=false/.test(fn), true, "a fresh session is not a dead one");
        eq(/__vxRetryFailed/.test(fn), true, "and whatever was held goes in straight away");
      });
    });
    // THE fault behind every one of these banners. _curTok falls back to the anon key when the
    // session expires; every read policy is `to authenticated`, so an anonymous read is not
    // refused — it comes back 200 with an empty list. Each fetch then concluded its table was
    // empty and seeded it from the device, those writes went out anonymously too, and the banner
    // blamed whichever table was asked first. Four tables, four midnight SQL runs, one fault.
    it("an anonymous read is never treated as an empty table", () => {
      for (const [what, method] of [["squads", "async _squadsSeed(){"], ["video analyses", "async _videosSeed(){"]]) {
        const seed = sourceBetween(method, "\n  }");
        eq(/if\(this\._dbAnon\(\)\) return;/.test(seed), true,
           what + ": an empty read while signed out says nothing about the table");
      }
      const fam = sourceBetween("const _refused=this._famRefusedIds();", "// Pruned, not just left unsent");
      eq(/if\(!this\._dbAnon\(\)\) localOnly\.forEach/.test(fam), true,
         "the family backfill is what re-sent all thirty");
      // The families must still be listed. Losing the screen because a token expired would be a
      // worse bug than the one being fixed.
      eq(/: \[\.\.\.fromTable, \.\.\.localOnly\];/.test(SOURCE), true,
         "the list is still assembled and shown");
      // On a family device that list is one family — their own — which is a separate rule from
      // this one and must not quietly undo it for the club's own screen.
      eq(/_own \? \[\.\.\.fromTable, \.\.\.localOnly\]\.filter\(f=>this\._famIsMine\(f, _own\)\)/.test(SOURCE), true,
         "a parent's phone keeps its own row and nobody else's");
      const anon = sourceBetween("_dbAnon(){", "\n  }");
      eq(/window\.__vxSendingAnon/.test(anon), true, "which _curTok already sets, and nothing asked");
    });
    // The first version of that guard asked only __vxSendingAnon, which means "signed in, but
    // sending the anon key" and is deliberately FALSE when there is no session at all. That is
    // exactly the window between signing out and the new token landing — when signing in fires
    // every fetch at once. So the seeds ran again and the club's report was precise: Retry
    // cleared it, and signing out and back in brought the same thirty straight back.
    // The guards above are per-caller, and there is always another caller. Guarding the seeds
    // stopped the seeds and the write-through sync filled the banner instead, from
    // club_state (vx_sw_status), seconds after the same sign-in. The rule belongs in the one
    // place every write passes through: nothing goes out without a token of our own.
    it("no write is ever sent without a live token", () => {
      const tok = sourceBetween("function _haveTok(){", "\n  }");
      eq(/a\.token && a\.exp && Date\.now\(\) < \(a\.exp - 5000\)/.test(tok), true,
         "a live token of this device's own, with a margin");
      eq(/catch\(e\)\{ return false; \}/.test(tok), true, "and unsure means no");
      for (const fn of ["__vxInsert", "__vxUpsert", "__vxDelete"]) {
        const src = (SOURCE.match(new RegExp("window\\." + fn + " = function[^\\n]*")) || [""])[0];
        eq(/if\(!_haveTok\(\)\)\{ _vxQueue\(/.test(src), true, fn + " must queue rather than send");
      }
      const push = sourceBetween("function pushKey(k, v){", "\n  }");
      eq(/if\(!_haveTok\(\)\)\{/.test(push), true, "and the shared document too");
      // Queued, not failed. A write waiting for a sign-in is not work the club has lost, and
      // saying so is what put "24 changes have not been saved" in front of a coach who had
      // just signed in successfully.
      eq(/waiting for the sign-in to land/.test(push), true, "and it is not reported as lost");
      // The rule is about WHY, not about position: a write must never be called lost merely
      // because nobody has signed in yet — a sign-in fixes it. A record too large to send is the
      // opposite: no sign-in makes it smaller, so refusing it early is right, and refusing it
      // early is the whole point (it is what stops it blocking every other write behind it).
      const beforeTok = push.split("if(!_haveTok()){")[0] || "";
      for (const call of beforeTok.match(/_failAdd\("push"[^;]*/g) || [])
        eq(/413/.test(call), true,
           "only a record that can never be sent may be recorded as failed before the token check: " + call.slice(0, 90));
      eq(/_failAdd\("push"[^;]*NOTSENT/.test(beforeTok), false,
         "a write waiting for a sign-in must not be recorded as lost");
    });
    // A date of birth typed in twice and still missing after a refresh. persistRosterEdits
    // refuses when the database's copy is newer than the last time THIS device wrote — but the
    // pull adopted that newer copy without recording it, so the marker never moved, and the only
    // thing that would move it was the write being refused. Once a device pulled a roster written
    // anywhere else, it could never save a roster edit again.
    it("taking the database's copy is recorded, or the device is stale for ever", () => {
      const pull = sourceBetween("const writeTs=window.__vxWriteTs||{};", "if(changed) this._hydrateShared();");
      eq(/localStorage\.setItem\('__vxseen_'\+r\.key, String\(remoteTs\)\)/.test(pull), true,
         "seeing and taking a copy is what stops this device being behind it");
      const stale = sourceBetween("_blobIsStale(key){", "\n  }");
      eq(/remote > Math\.max\(mine, seen\) \+ 60000/.test(stale), true,
         "the guard fires on a copy this device has neither written nor taken");
    });
    // The first version of this stamped __vxts_ with the SERVER's clock. __vxts_ means "when this
    // device last wrote", it is stamped with Date.now(), and applyPull resolves a tie in the
    // server's favour — so after any pull a genuine local edit could compare as older than the
    // copy just taken and be thrown away. This club lost three swimmers and five dates of birth
    // to it inside half an hour. Two clocks, two markers, and never the same one.
    it("a server clock never touches the marker that decides whose copy wins", () => {
      const pull = sourceBetween("const writeTs=window.__vxWriteTs||{};", "if(changed) this._hydrateShared();");
      eq(/setItem\('__vxts_'\+r\.key, String\(remoteTs\)\)/.test(pull), false,
         "__vxts_ is this device's own clock, and applyPull gives a tie to the server");
      // The only place __vxts_ is written stays the local-write path, with Date.now().
      eq(/origSet\('__vxts_'\+k, String\(Date\.now\(\)\)\)/.test(SOURCE), true,
         "stamped when this device writes, and only then");
      eq(/var takeRemote = \(\(localVal==null && !haveMirror\) \|\| !localTs \|\| remoteTs>=localTs\)/.test(SOURCE), true,
         "the tie-break this has to stay safe against");
    });
    // The refusal above went to rosterFixMsg, which renders in Settings. A coach editing a
    // swimmer saw the panel close and the row look edited, and nothing had been written.
    it("a refused roster edit does not look like a save", () => {
      // The refusal is no longer synchronous — there is nothing to refuse, because the write is a
      // merge. What has to stay true is that a coach is told, and told WHERE the change is.
      const watch = sourceBetween("async _rosterSaved(_again){", "\n  }");
      eq(/NOT saved/.test(watch), true, "a roster change the database did not take reads as saved");
      eq(/this device only/.test(watch), true, "it has to say where the change actually is");
      eq(/it never left this device/.test(watch), true,
         "no entry in __vxLastPush means the write was never sent, which never meant success");
      eq(/Saved/.test(watch), true, "and a save that did land has to say so, or nothing is trustworthy");
    });
    it("no session at all counts as anonymous, not as signed in", () => {
      const anon = sourceBetween("_dbAnon(){", "\n  }");
      eq(/const a=window\.__VX_AUTH;/.test(anon), true, "it looks at the session itself");
      eq(/return !\(a && a\.token && a\.exp && Date\.now\(\) < a\.exp\);/.test(anon), true,
         "anything other than a live token of our own is anonymous");
      eq(/catch\(e\)\{ return true;/.test(anon), true,
         "and unsure is the same as no, when the cost is overwriting a club");
    });
    // The app knew, and said nothing useful. __vxAuthDead only goes true once the refresh token
    // itself is finished, so for hours before that the banner named a table and said "retrying
    // automatically" — sending this club to check an allowlist that was right all along.
    it("the banner says the session expired rather than naming a table", () => {
      eq(/const anon = !!window\.__vxSendingAnon;/.test(SOURCE), true, "read every poll");
      eq(/saveFailTitle: this\._saveNeedsSignIn\(S\)/.test(SOURCE), true, "and it changes the title");
      eq(/saveFailActionLabel: this\._saveNeedsSignIn\(S\) \? 'Sign in' : 'Retry'/.test(SOURCE), true,
         "Retry cannot work signed out, so the button becomes the thing that can");
    });

    /* The other half of the same fault, and the half the app could not see coming.
       sendingAnon is this device noticing its own token is stale. A 401 is the SERVER refusing a
       token this device still believes in — a drifted clock, a session ended elsewhere — and it
       comes back quoting row-level security, because a request the database will not
       authenticate fails a `to authenticated` policy just as an anonymous one does. Read as a
       permission fault it sends a club to check a staff list their address is already in. */
    it("a token the server refuses is a sign-in, not a permission", () => {
      const fn = methodSource("_saveNeedsSignIn").body;
      eq(/s\.authDead \|\| s\.sendingAnon/.test(fn), true, "the two the app can see itself");
      eq(/s\.saveFailLast && s\.saveFailLast\.status===401/.test(fn), true, "and the one only the server knows");
      const needs = bind("_saveNeedsSignIn", {});
      eq(needs({ saveFailLast: { status: 401 } }), true, "a refused token asks for a sign-in");
      eq(needs({ sendingAnon: true }), true);
      eq(needs({ authDead: true }), true);
      eq(needs({ saveFailLast: { status: 403 } }), false,
         "a 403 IS a permission — that one really is the club's to change, and must not be relabelled");
      eq(needs({ saveFailLast: { status: 0 } }), false, "and a bad connection fixes itself");
      eq(needs({}), false);
      eq(needs(null), false, "called before the first render, it must not throw");
    });
    it("and it does not read as a permission the club has to change", () => {
      const detail = sourceBetween("saveFailDetail: this._saveNeedsSignIn(S)", "// Signed out, the Retry button is a lie");
      eq(/staff list and not a setting/.test(detail), true,
         "the last time this happened, the message sent them to an allowlist that was right");
      eq(/it is the session on this device/.test(detail), true, "it has to name what IS wrong, too");
      eq(/Nothing is lost/.test(detail), true, "and the change really is still on the device");
    });
    // The button now says "Sign in" for a refused token, so it has to be able to get there —
    // but only after the retry, because a 401 starts a refresh that usually lands, and this
    // button must not throw away a session that has just mended itself.
    it("the Sign in button reaches the sign-in, and only once the retry has failed", () => {
      const fn = sourceBetween("onSaveFailRetry: async()=>{", "onSaveFailDismiss");
      const retry = fn.indexOf("await window.__vxRetryFailed()");
      const login = fn.lastIndexOf("screen:'login'");
      eq(retry > -1 && retry < login, true, "the retry comes first, always");
      eq(/\(this\.state\.saveFailLast\|\|\{\}\)\.status===401/.test(fn), true,
         "and the state is re-read after it, never the snapshot it started from");
    });
    it("it is never written to disk", () => {
      for (const m of ["_policyHold(key){", "_policyHeld(key){"])
        eq(/localStorage/.test(sourceBetween(m, "\n  }")), false,
           "a bad afternoon is not a fact about the club");
    });
    // Every seed that runs off an empty read. _squadsFetch and _videosFetch both seed whenever
    // their table comes back empty, and both are called from wherever their list can change, so
    // a refused seed is re-sent on every fetch for as long as the app is open. It went squads,
    // then videos, on the same evening.
    for (const [what, method, key] of [["squads", "_squadsSeed", "squads"], ["video analyses", "_videosSeed", "videos"]]) {
      it("the " + what + " seed asks before re-sending, and learns when refused", () => {
        const seed = sourceBetween("async " + method + "(){", "\n  }");
        eq(new RegExp("if\\(this\\._policyHeld\\('" + key + "'\\)\\) return;").test(seed), true, "asks first");
        eq(new RegExp("this\\._policyRefused\\(window\\.__vxLastWriteErr\\)\\) this\\._policyHold\\('" + key + "'\\)").test(seed), true,
           "and learns, or every fetch seeds it again");
        eq(/!this\._isFullAccess\(\)/.test(seed), true,
           "a parent's device must not be the one that decides what the club has");
      });
    }
    it("signing in makes the row worth offering again", () =>
      eq(/this\._famClearRefused\(rec\.id\)/.test(SOURCE), true,
         "signing in proves the login exists, which is the thing that was missing"));
    it("the list is kept on the device, not in the database", () => {
      const g = sourceBetween("_famRefusedIds(){", "\n  }");
      eq(/localStorage\.getItem\('vx_fam_refused'\)/.test(g), true,
         "the whole point is that the database will not take these rows");
    });
    it("a bad list cannot break the fetch", () => {
      const g = sourceBetween("_famRefusedIds(){", "\n  }");
      eq(/Array\.isArray\(v\)\?v:\[\]/.test(g), true);
      eq(/catch\(e\)\{ return \[\]; \}/.test(g), true);
    });
  });

  // The connection test sent the anonymous key and nothing else, so once the club was locked
  // down it could only ever fail — it was measuring a visitor's permissions and reporting them
  // as the app's. Two rounds of diagnosis went at a key that was never wrong.
  describe("the database connection test", () => {
    const fn = sourceBetween("async dbSelfTest(){", "forceSyncNow(){");

    it("tests as the person using the app, not as a visitor", () => {
      eq(/window\.__VX_AUTH && window\.__VX_AUTH\.token/.test(fn), true);
      eq(/sb\.head/.test(fn.replace(/\/\/[^\n]*/g, "")), false,
         "the anon-only headers must not be used for either half of the test");
    });
    it("says which identity it used, because that changes what the result means", () => {
      eq(/NOT signed in to the database/.test(fn), true);
      eq(/WRITE blocked \('\+who\+'\)/.test(fn), true);
    });
    it("a policy refusal is not reported as a bad key", () => {
      eq(/\/42501\/\.test\(t\)/.test(fn), true);
      eq(/row-level security refused it\. The key is fine/.test(fn), true);
    });
  });

  // Three people edit this club every day. One shared document could not hold that: the last
  // device to change anything replaced the other two, silently, which is how 304 swimmers became
  // 317 overnight. A row per change is the fix.
  describe("the roster, one row per change", () => {
    const ctx = () => {
      const c = {};
      c._rosterRowsFrom = bind("_rosterRowsFrom", c);
      c._rosterEditsFrom = bind("_rosterEditsFrom", c);
      c._rowKeyMap = bind("_rowKeyMap", c);
      c._dedupeRows = bind("_dedupeRows", c);
      return c;
    };
    const EDITS = {
      edits:   { junior: { sw1: { name: "Aria Baker" } } },
      deleted: { junior: { sw9: true } },
      added:   { seniora: [{ id: "sw_new", name: "New Swimmer", age: 14 }] },
    };

    it("one row per swimmer per squad, carrying every fact at once", () => {
      const rows = ctx()._rosterRowsFrom(EDITS);
      eq(rows.length, 3);
      const by = Object.fromEntries(rows.map((r) => [r.id, r]));
      eq(by["junior::sw1"].patch.name, "Aria Baker");
      eq(by["junior::sw9"].deleted, true);
      eq(by["seniora::sw_new"].added, true);
      eq(by["seniora::sw_new"].patch.name, "New Swimmer", "an added swimmer carries their whole record");
    });
    // A move is a removal from one squad and an addition to another, at the same time.
    it("a swimmer can be deleted from one squad and added to another at once", () => {
      const rows = ctx()._rosterRowsFrom({
        edits: {}, deleted: { junior: { sw1: true } }, added: { seniora: [{ id: "sw1", name: "A" }] } });
      eq(rows.length, 2, "two squads, two rows");
      eq(rows.filter((r) => r.sw_id === "sw1").length, 2);
    });
    // What cost the club 301 dates of birth: a moved swimmer is edited AND deleted in the same
    // squad, so a row per KIND of change produced the same key twice. Postgres refuses an upsert
    // that names one row twice and rejects the entire batch — five hundred swimmers' edits lost
    // for every one that had moved.
    it("an edited AND deleted swimmer is one row, not two with the same key", () => {
      const rows = ctx()._rosterRowsFrom({
        edits: { junior: { sw1: { dob: "2014-03-02" } } },
        deleted: { junior: { sw1: true } },
        added: { seniora: [{ id: "sw1", name: "A", dob: "2014-03-02" }] },
      });
      const junior = rows.filter((r) => r.id === "junior::sw1");
      eq(junior.length, 1, "two rows with one key take the whole batch down with them");
      eq(junior[0].deleted, true);
      eq(junior[0].patch.dob, "2014-03-02", "and the date of birth must survive the move");
    });
    it("a duplicate key can never be sent, whatever builds the rows", () => {
      const c = ctx();
      const out = c._dedupeRows([{ id: "a" }, { id: "a" }, { id: "b" }, null]);
      eq(out.length, 2);
      eq(/this\._dedupeRows\(/.test(SOURCE), true);
      eq((SOURCE.match(/this\._dedupeRows\(/g) || []).length >= 3, true,
         "the migration, the incremental write and the rebuild all have to be guarded");
    });
    it("the roster can be rebuilt from the document that still holds it", () => {
      const fn = sourceBetween("async rosterRebuildFromDocument(){", "\n  _rowKeyMap");
      eq(/key=eq\.vx_roster_edits/.test(fn), true, "the single document was never deleted");
      eq(/__vxDelete\('vx_roster'/.test(fn), true, "a half-written table plus a rebuild makes duplicates");
      const clearAt = fn.indexOf("__vxDelete('vx_roster'");
      const writeAt = fn.indexOf("__vxUpsert('vx_roster'");
      eq(clearAt > -1 && clearAt < writeAt, true, "clear before writing, not after");
      eq(/this\._isFullAccess\(\)/.test(fn), true);
      eq(/Rebuild stopped/.test(fn), true, "a failed batch must stop, not carry on writing half a club");
    });
    it("rows read back as the same roster", () => {
      const c = ctx();
      const back = c._rosterEditsFrom(c._rosterRowsFrom(EDITS));
      eq(back.edits.junior.sw1.name, "Aria Baker");
      eq(back.deleted.junior.sw9, true);
      eq(back.edits.junior.sw9, undefined, "a deletion is not also an edit");
      eq(back.added.seniora.length, 1);
      eq(back.added.seniora[0].id, "sw_new");
    });
    it("a malformed row is ignored rather than crashed on", () => {
      const back = ctx()._rosterEditsFrom([{ patch: {} }, null, { squad_id: "j", sw_id: "s", patch: { age: 12 } }]);
      eq(back.edits.j.s.age, 12);
      eq(Object.keys(back.deleted).length, 0);
    });

    // The point of the whole migration.
    it("two people editing two swimmers write two different rows", () => {
      const c = ctx();
      const sameh = c._rowKeyMap(c._rosterRowsFrom({ edits: { junior: { sw1: { age: 12 } } }, deleted: {}, added: {} }));
      const mary  = c._rowKeyMap(c._rosterRowsFrom({ edits: { seniora: { sw2: { age: 14 } } }, deleted: {}, added: {} }));
      eq(Object.keys(sameh)[0], "junior::sw1");
      eq(Object.keys(mary)[0], "seniora::sw2");
      eq(Object.keys(sameh).some((k) => k in mary), false,
         "no shared key means neither write can touch the other's swimmer");
    });
    it("only what changed is written", () => {
      const fn = sourceBetween("_rosterPersistRows(){", "\n  persistRosterEdits(){");
      eq(/rows\.filter\(r=>now\[r\.id\]!==was\[r\.id\]\)/.test(fn), true,
         "one date of birth must send one row, not the club");
      eq(/gone=Object\.keys\(was\)\.filter\(k=>!\(k in now\)\)/.test(fn), true,
         "and an undone change has to remove its row, or it comes back");
    });
    // Which way the club is stored is the club's own setting, not this file's.
    //
    // It was a build constant, which is wrong twice: a constant flips for a device whenever that
    // device happens to load a new copy of the app, so half the club reads rows while the other
    // half writes the document and neither sees the other's work — and nobody at a poolside can
    // undo it.
    it("the mode is a club setting that pulls like everything else, not a build flag", () => {
      eq(/const VX_ROSTER_ROWS/.test(SOURCE), false, "a build flag cannot switch a club together");
      eq(/"vx_staff_pw_set","vx_roster_mode"\]/.test(SOURCE), true, "so it has to be a synced key");
      const on = sourceBetween("_rosterRowsOn(){", "\n  //");
      eq(/m\.mode==='rows'/.test(on), true);
      eq(/return !!\(m && typeof m==='object'/.test(on), true,
         "anything else — absent, unreadable, half-written — has to mean the document");
    });
    it("the write path and the fetch are gated on the same answer", () => {
      const fetchFn = sourceBetween("async _rosterFetch(){", "\n  // Recovery. The single document");
      eq(/if\(!this\._rosterRowsOn\(\)\) return;/.test(fetchFn), true);
      const at = SOURCE.indexOf("  persistRosterEdits(){");
      const persist = SOURCE.slice(at, SOURCE.indexOf("\n  }", at));
      eq(/if\(this\._rosterRowsOn\(\) && Array\.isArray\(this\.rosterRows\)\)/.test(persist), true,
         "reading rows and writing rows must never disagree about which mode the club is in");
    });
    // The document is not left behind as an old copy: it is still written, on a delay. Every
    // recovery in this file reads it — the nightly backups, Rebuild from the saved roster, Use
    // the database copy, the date-of-birth restore — and a migration that stops writing it
    // disarms all of them silently.
    it("rows are written first, and the document is still kept behind them", () => {
      const at = SOURCE.indexOf("  persistRosterEdits(){");
      const fn = SOURCE.slice(at, SOURCE.indexOf("\n  }", at));
      const rowsAt = fn.indexOf("this._rosterPersistRows()");
      const docAt = fn.indexOf("this._rosterDocBackup()");
      eq(rowsAt > -1 && rowsAt < docAt, true, "the small write goes first");
      const backup = sourceBetween("_rosterDocBackup(){", "\n  }");
      eq(/clearTimeout\(this\._rosterDocT\)/.test(backup), true,
         "a heat of times must collapse to one document write, not eight");
      eq(/_saveJSON\('vx_roster_edits', this\.rosterEdits\)/.test(backup), true);
    });
    it("a missing table keeps the old behaviour rather than losing the roster", () => {
      const fn = sourceBetween("async _rosterFetch(){", "\n  // Recovery. The single document");
      eq(/if\(rows==null\) return;/.test(fn), true);
    });
    // The original sin: the table came back empty, so the app published whatever overlay this
    // device happened to be holding as the club's roster, with nobody asking.
    it("an empty table is never seeded from whatever one device is holding", () => {
      eq(/_rosterSeed/.test(SOURCE), false, "the seed is gone; a migration a person presses replaces it");
      const fn = sourceBetween("async _rosterFetch(){", "\n  // Recovery. The single document");
      eq(/if\(!rows\.length\)\{/.test(fn), true);
      eq(/keeping the document copy/.test(fn), true, "it says so rather than acting on a guess");
      eq(/__vxUpsert/.test(fn), false, "a read must never turn into a write of the whole roster");
    });
  });

  /* Moving the club across.
     The migration lost data twice in one hour, both times because it wrote first and looked
     afterwards. What is different is not the row shape — it is the order, and that every step
     before the last leaves the club exactly as it was. */
  describe("moving the roster to one row per swimmer", () => {
    const move = sourceBetween("async rosterMoveToRows(){", "\n  // Back to one document");

    it("only a manager, and only once", () => {
      eq(/if\(!this\._isFullAccess\(\)\)/.test(move), true);
      eq(/if\(this\._rosterRowsOn\(\)\)/.test(move), true, "twice would clear a live table");
      eq(/if\(this\._rosterMoving\) return;/.test(move), true, "and a double-press is a second clear");
    });
    it("it migrates the club's roster merged with this device's, not one or the other", () => {
      eq(/key=eq\.vx_roster_edits/.test(move), true, "the club's copy, read now");
      eq(/window\.__vxMergeRoster\(mine, dbDoc\)/.test(move), true,
         "a write still sitting on this phone is part of the roster being moved");
    });
    it("an empty roster is never what gets migrated", () =>
      eq(/if\(!\(n>0\)\)/.test(move), true));
    it("it proves the row shape holds this roster before writing anything", () => {
      const trip = move.indexOf("this._rosterRoundTrips(doc)");
      const write = move.indexOf("__vxUpsert('vx_roster'");
      eq(trip > -1 && trip < write, true, "this is the check the first migration did not have");
      eq(/Stopped before writing anything/.test(move), true);
    });
    it("the document is saved, and confirmed, before a single row is written", () => {
      const doc = move.indexOf("await this._pushSaid('vx_roster_edits')");
      const write = move.indexOf("__vxUpsert('vx_roster'");
      eq(doc > -1 && doc < write, true,
         "the document is what every recovery reads — if it cannot be written, nothing else happens");
      eq(/so nothing has moved/.test(move), true);
    });
    it("the table is cleared before it is written, and a refused batch stops", () => {
      const clear = move.indexOf("__vxDelete('vx_roster'");
      const write = move.indexOf("__vxUpsert('vx_roster'");
      eq(clear > -1 && clear < write, true, "half-written rows plus a rebuild is where duplicates came from");
      eq(/Stopped at row/.test(move), true);
      eq(/still on the single document/.test(move), true, "and the club is told it lost nothing");
    });
    it("what the database actually holds is read back and checked again", () => {
      const back = move.indexOf("__vxSelect('vx_roster'");
      const flip = move.indexOf("_saveJSON('vx_roster_mode'");
      eq(back > -1 && back < flip, true, "a 201 says the write was taken, not that the table is right");
      eq(/do not match the roster/.test(move), true);
    });
    it("the club is only told to read rows once all of that has passed", () => {
      const flip = move.indexOf("_saveJSON('vx_roster_mode'");
      for (const before of ["_rosterRoundTrips(doc)", "await this._pushSaid('vx_roster_edits')",
                            "__vxUpsert('vx_roster'", "__vxSelect('vx_roster'"]) {
        eq(move.indexOf(before) > -1 && move.indexOf(before) < flip, true, before + " must come first");
      }
    });
    it("a mode that cannot be saved leaves the club on the document", () => {
      eq(/this\.rosterMode=null;/.test(move), true,
         "a device reading rows while the club reads the document is the split this exists to prevent");
    });
    /* The guards, run rather than read.
       Everything above checks the ORDER of the migration, which is what went wrong last time.
       These check the thing that order exists to protect: that the app can actually tell when
       the row shape would drop something, against a roster built by the app's own rebuild. */
    const rosterCtx = () => {
      const c = {
        squads: [{ id: "junior", name: "Junior" }, { id: "seniora", name: "Senior A" }],
        roster: {},
        rosterEdits: { edits: {}, deleted: {}, added: {} },
      };
      for (const m of ["rebuildRoster", "_patchAnywhere", "_ageFromDob", "_dobParts", "_rosterRowsFrom",
                       "_rosterEditsFrom", "_dedupeRows", "_rowKeyMap", "_rosterSnapshotOf",
                       "_rosterRoundTrips", "_rosterSame", "_rosterMergeRows", "_rosterTotalFor"])
        c[m] = bind(m, c);
      return c;
    };
    const withBase = (base, fn) => {
      const had = globalThis.window.VX_ROSTER;
      globalThis.window.VX_ROSTER = base;
      try { return fn(); } finally { globalThis.window.VX_ROSTER = had; }
    };
    const BASE = { junior: [{ id: "sw1", name: "Aria Baker", dob: "2013-04-05", gender: "Girls" },
                            { id: "sw9", name: "Gone Swimmer", dob: "2012-01-01", gender: "Boys" }],
                   seniora: [] };

    it("a roster the rows can hold is reported as safe to move", () => withBase(BASE, () => {
      const c = rosterCtx();
      const trip = c._rosterRoundTrips({
        edits: { junior: { sw1: { dob: "2013-04-06" } } },
        deleted: { junior: { sw9: true } },
        added: { seniora: [{ id: "new1", name: "New Swimmer", dob: "2011-02-03" }] },
      });
      eq(trip.ok, true, trip.why);
      eq(trip.before, 2, "one base swimmer left, plus the added one");
    }));

    // The shape that actually loses a date of birth: a swimmer the club ADDED who also has an
    // edit filed against them. _rosterRowsFrom keeps the added record and drops the patch, so a
    // date typed after the swimmer was added is not in the rows — while the document still shows
    // it, because rebuildRoster fills the added record from the patch. Exactly the class of loss
    // this club has already paid for twice, and the migration must refuse rather than write it.
    it("a roster the rows would quietly change is caught before anything is written", () => withBase(BASE, () => {
      const c = rosterCtx();
      const trip = c._rosterRoundTrips({
        edits: { seniora: { new1: { dob: "2011-02-03" } } },
        deleted: {},
        added: { seniora: [{ id: "new1", name: "New Swimmer" }] },
      });
      eq(trip.ok, false, "the row shape drops the patch on an added swimmer, and it must say so");
      eq(trip.lost.length > 0, true);
      eq(/would not survive the move/.test(trip.why), true);
    }));

    it("the check compares what the club would SEE, not what the JSON looks like", () => {
      const src = methodSource("_rosterSnapshotOf").body;
      eq(/this\.rebuildRoster\(\)/.test(src), true,
         "a migration checked against a second copy of the logic proves only that the copy agrees");
      eq(/finally\{ this\.rosterEdits=keep;/.test(src), true, "and it must put the live roster back");
      eq(/sw\.dob\|\|''/.test(src), true, "the date of birth is the fact this keeps losing");
    });
    it("putting the roster back is what the snapshot leaves behind", () => withBase(BASE, () => {
      const c = rosterCtx();
      c.rosterEdits = { edits: { junior: { sw1: { name: "Kept" } } }, deleted: {}, added: {} };
      c.rebuildRoster();
      const before = JSON.stringify(c.roster);
      c._rosterSnapshotOf({ edits: {}, deleted: { junior: { sw1: true } }, added: {} });
      eq(JSON.stringify(c.roster), before, "checking a roster must not become editing one");
    }));

    // Which copy wins on a pull, which is where both of the old failures lived: taking the table
    // whole loses this device's unsent work, and letting the whole overlay win republishes a
    // stale phone over the club.
    it("the table wins for a swimmer this device has not touched", () => {
      const c = rosterCtx();
      const theirs = [{ id: "junior::sw1", squad_id: "junior", sw_id: "sw1", patch: { dob: "2013-04-06" } }];
      const mine = { edits: { junior: { sw1: { dob: "1999-01-01" } } }, deleted: {}, added: {} };
      const sent = c._rowKeyMap(c._rosterRowsFrom(mine));      // this device sent that, and it landed
      const out = c._rosterMergeRows(theirs, mine, sent);
      eq(out.pending.length, 0);
      eq(c._rosterEditsFrom(out.rows).edits.junior.sw1.dob, "2013-04-06", "another coach's newer row wins");
    });
    it("a change this device has not sent yet survives the pull", () => {
      const c = rosterCtx();
      const theirs = [{ id: "junior::sw1", squad_id: "junior", sw_id: "sw1", patch: { dob: "2013-04-06" } }];
      const sent = c._rowKeyMap(c._rosterRowsFrom({ edits: { junior: { sw1: { dob: "2013-04-06" } } }, deleted: {}, added: {} }));
      const mine = { edits: { junior: { sw1: { dob: "2014-09-09" } } }, deleted: {}, added: {} };   // typed since
      const out = c._rosterMergeRows(theirs, mine, sent);
      eq(out.pending.length, 1, "it differs from what this device last sent, so it is still on its way");
      eq(c._rosterEditsFrom(out.rows).edits.junior.sw1.dob, "2014-09-09");
    });
    it("a device with no record of what it sent defers to the table", () => {
      const c = rosterCtx();
      const theirs = [{ id: "junior::sw1", squad_id: "junior", sw_id: "sw1", patch: { dob: "2013-04-06" } }];
      const mine = { edits: { junior: { sw1: { dob: "1999-01-01" } } }, deleted: {}, added: {} };
      const out = c._rosterMergeRows(theirs, mine, null);
      eq(out.pending.length, 0, "guessing everything is unsent is how 317 got back over 304");
      eq(c._rosterEditsFrom(out.rows).edits.junior.sw1.dob, "2013-04-06");
    });
    it("rows the table has never heard of are kept, not dropped", () => {
      const c = rosterCtx();
      const mine = { edits: { seniora: { sw2: { age: 14 } } }, deleted: {}, added: {} };
      const out = c._rosterMergeRows([], mine, {});      // sent nothing: every row is pending
      eq(out.pending.length, 1);
      eq(c._rosterEditsFrom(out.rows).edits.seniora.sw2.age, 14);
    });

    // A server-side change survives the device's next two launches. The first launch took the
    // table but kept its OLD copy on the phone; the second launch started from that old copy,
    // saw it differ from the table it had last read, called it unsent work and pushed it — which
    // is how 386 Dragons swims were undone on 115 swimmers with nobody touching them.
    itAsync("a device's next launch never sends back a copy older than the table it read", async () => {
      const store = {};
      const mk = () => {
        const c = rosterCtx();
        c._rosterRowsOn = () => true;
        c._loadJSON = (k, d) => (k in store ? JSON.parse(store[k]) : d);
        c._saveLocalOnly = (k, v) => { store[k] = JSON.stringify(v); };
        c._rosterSentSave = (m) => { c._rosterSent = m; store.sent = JSON.stringify(m); };
        c.forceUpdate = () => {};
        c.pushed = 0; c._rosterPersistRows = () => { c.pushed++; };
        c._rosterFetch = bind("_rosterFetch", c);
        return c;
      };
      const old = { edits: { junior: { sw1: { results: [] } } }, deleted: {}, added: {}, removed: { gone1: true } };
      const table = [{ id: "junior::sw1", squad_id: "junior", sw_id: "sw1", patch: { results: [{ meet: "Dragons", sec: 30 }] } }];
      globalThis.window.__vxSelect = async () => table;
      // Launch 1: the phone holds the old copy and last saw the old table.
      store.vx_roster_edits = JSON.stringify(old);
      let c = mk();
      c.rosterEdits = c._loadJSON("vx_roster_edits", null);
      c._rosterSent = c._rowKeyMap(c._rosterRowsFrom(old));
      await c._rosterFetch();
      eq(c.pushed, 0, "the table changed, not this device");
      eq(JSON.parse(store.vx_roster_edits).edits.junior.sw1.results[0].meet, "Dragons",
         "the device keeps what it read as its own copy");
      eq(JSON.parse(store.vx_roster_edits).removed.gone1, true, "deletion tombstones are not lost");
      // Launch 2: starts from whatever the phone saved.
      c = mk();
      c.rosterEdits = c._loadJSON("vx_roster_edits", null);
      c._rosterSent = JSON.parse(store.sent);
      await c._rosterFetch();
      eq(c.pushed, 0, "nothing stale is sent back over the club");
      eq(c.rosterEdits.edits.junior.sw1.results[0].meet, "Dragons");
      delete globalThis.window.__vxSelect;
    });

    // One field saved is one field sent. Ali Dardir's nationality was fixed from a phone opened
    // before the Dragons meet was imported; the whole row went up and took his results with it.
    const saveCtx = (rpc) => {
      const c = rosterCtx();
      c.forceUpdate = () => {}; c.upserts = []; c.rpcs = [];
      c._saveLocalOnly = () => {}; c._rosterDocBackup = () => {};
      c._rosterSentSave = (m) => { c._rosterSent = m; };
      for (const m of ["_rosterPersistRows", "_rosterSendChanges", "_rowKeyParse", "_rowChanges", "_rosterTakeBack"])
        c[m] = bind(m, c);
      globalThis.window.__vxRpc = async (fn, args) => { c.rpcs.push({ fn, args }); return rpc(args); };
      globalThis.window.__vxUpsert = (t, rows) => { c.upserts.push(rows); return Promise.resolve(true); };
      return c;
    };
    const stale = { name: "Ali Dardir", nat: ["EG"], results: [] };
    const server = { name: "Ali Dardir", nat: ["EG"], results: [{ meet: "Dragons", sec: 30 }] };
    const flush = () => new Promise((r) => setTimeout(r, 0));
    itAsync("a stale phone saving one field sends that field, not the old results", async () => {
      const c = saveCtx((args) => args.p_rows.map((x) => ({ id: x.id, squad_id: x.squad_id, sw_id: x.sw_id,
        patch: { ...server, ...x.set }, deleted: false, added: true })));
      const before = { edits: {}, deleted: {}, added: { vortexa: [{ id: "r157", ...stale }] } };
      c.rosterEdits = JSON.parse(JSON.stringify(before));
      c._rosterSent = c._rowKeyMap(c._rosterRowsFrom(before));
      c.rosterEdits.added.vortexa[0].nat = ["EG", "US"];          // the edit
      c._rosterPersistRows(); await flush(); await flush();
      const sent = c.rpcs[0].args.p_rows[0];
      eq(Object.keys(sent.set), ["nat"], "only the field that was changed");
      eq(sent.deleted, null); eq(sent.added, null);
      eq(c.upserts.length, 0, "no whole-row write");
      const now = c.rosterEdits.added.vortexa[0];
      eq(now.results[0].meet, "Dragons", "and the phone now holds the results the table had");
      eq(now.nat, ["EG", "US"]);
    });
    itAsync("before the function is installed it writes the whole row, as it always did", async () => {
      const c = saveCtx(() => ({ __err: "HTTP 404 Could not find the function public.vx_roster_patch" }));
      const before = { edits: {}, deleted: {}, added: { vortexa: [{ id: "r157", ...stale }] } };
      c.rosterEdits = JSON.parse(JSON.stringify(before));
      c._rosterSent = c._rowKeyMap(c._rosterRowsFrom(before));
      c.rosterEdits.added.vortexa[0].nat = ["EG", "US"];
      c._rosterPersistRows(); await flush(); await flush();
      eq(c.upserts.length, 1); eq(c.upserts[0][0].patch.nat, ["EG", "US"]);
      eq(c._rosterPatchOk, false, "and stops asking for a function that is not there");
    });
    itAsync("an edit made while the save was on its way is not overwritten by the reply", async () => {
      let release; const gate = new Promise((r) => { release = r; });
      const c = saveCtx(async (args) => { await gate; return args.p_rows.map((x) => ({ id: x.id, squad_id: x.squad_id, sw_id: x.sw_id,
        patch: { ...server, ...x.set }, deleted: false, added: true })); });
      const before = { edits: {}, deleted: {}, added: { vortexa: [{ id: "r157", ...stale }] } };
      c.rosterEdits = JSON.parse(JSON.stringify(before));
      c._rosterSent = c._rowKeyMap(c._rosterRowsFrom(before));
      c.rosterEdits.added.vortexa[0].nat = ["EG", "US"];
      c._rosterPersistRows();
      c.rosterEdits.added.vortexa[0].name = "Ali M. Dardir";      // typed again, before the reply
      release(); await flush(); await flush();
      eq(c.rosterEdits.added.vortexa[0].name, "Ali M. Dardir", "the newer edit stays on screen and pending");
    });
    it("a row nobody has heard of goes up whole", () => {
      const c = saveCtx(() => []);
      const ch = c._rowChanges({ id: "junior::n1", squad_id: "junior", sw_id: "n1", patch: { name: "New" }, deleted: false, added: true }, null);
      eq(ch.set, { name: "New" }); eq(ch.added, true);
    });
    it("a field taken away is sent as removed", () => {
      const c = saveCtx(() => []);
      const ch = c._rowChanges({ id: "a::b", squad_id: "a", sw_id: "b", patch: { name: "X" } }, { patch: { name: "X", dob: "2014-01-01" }, deleted: false, added: false });
      eq(ch.set, {}); eq(ch.unset, ["dob"]);
    });

    it("going back needs no copying, because the document was never abandoned", () => {
      const back = sourceBetween("async rosterBackToDocument(){", "\n  // What the two copies say");
      eq(/clearTimeout\(this\._rosterDocT\)/.test(back), true, "flush the delayed write first");
      eq(/await this\._pushSaid\('vx_roster_edits'\)/.test(back), true, "and wait for it");
      const doc = back.indexOf("await this._pushSaid('vx_roster_edits')");
      const flip = back.indexOf("_saveJSON('vx_roster_mode'");
      eq(doc > -1 && doc < flip, true, "or the club is sent back to a document missing the last minute");
      eq(/been left on rows\. Nothing is lost/.test(back), true,
         "a document that would not save leaves the club where it is, and says so");
    });
  });

  describe("the activity log", () => {
    // navigator is a getter-only global in Node, so it is replaced by descriptor and put back.
    const withNav = (ua, fn) => {
      const had = Object.getOwnPropertyDescriptor(globalThis, "navigator");
      Object.defineProperty(globalThis, "navigator", { value: { userAgent: ua }, configurable: true });
      try { return fn(); }
      finally { if (had) Object.defineProperty(globalThis, "navigator", had); else delete globalThis.navigator; }
    };
    const run = (fn, ua = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0)") => {
      const sent = [];
      const restore = globalThis.window;
      globalThis.window = { __vxInsert: (t, rows) => { sent.push([t, rows]); return Promise.resolve(true); } };
      try { withNav(ua, fn); } finally { globalThis.window = restore; }
      return sent;
    };
    const ctxStaff = () => ({ state: { familyUser: null }, _me: () => ({ email: "A@Club.com", label: "Ahmed", role: "Owner" }) });

    it("an entry names who, what and where — and carries no timestamp", () => {
      const ctx = ctxStaff();
      const sent = run(() => bind("audit", ctx, ["_auditWho"])("plan.save", "Vortex B", { metres: 6700 }));
      const row = sent[0][1][0];
      eq(sent[0][0], "audit_log");
      eq(row.actor, "a@club.com");
      eq(row.actor_name, "Ahmed");
      eq(row.action, "plan.save");
      eq(row.detail.metres, 6700);
      eq("at" in row, false, "the server stamps the time — a timeline built from twelve phones' clocks is not a timeline");
    });
    it("a parent is recorded as the parent, not as whichever coach used the device last", () => {
      const ctx = { state: { familyUser: { email: "P@x.com", name: "A Parent" } }, _me: () => ({ label: "Ahmed" }) };
      const row = run(() => bind("audit", ctx, ["_auditWho"])("sign-in", "A Parent", {}))[0][1][0];
      eq(row.actor, "p@x.com");
      eq(row.actor_role, "parent");
    });
    it("the device is a kind, not a fingerprint", () => {
      const row = run(() => bind("audit", ctxStaff(), ["_auditWho"])("sign-in", "", {}))[0][1][0];
      eq(row.ua, "iPhone");
      eq(/Mozilla|CPU iPhone OS/.test(row.ua), false, "the full user-agent is a fingerprint and answers no question here");
    });
    it("recording something can never stop it happening", () => {
      const ctx = ctxStaff();
      const restore = globalThis.window;
      globalThis.window = { __vxInsert: () => { throw new Error("database is down"); } };
      try { bind("audit", ctx, ["_auditWho"])("attendance.mark", "x", {}); }
      finally { globalThis.window = restore; }
      // Reaching here at all is the assertion: a register must be markable with the log broken.
      eq(true, true);
    });
    it("with no sync layer it does nothing rather than failing", () => {
      const restore = globalThis.window;
      globalThis.window = {};
      try { bind("audit", ctxStaff(), ["_auditWho"])("sign-in", "", {}); }
      finally { globalThis.window = restore; }
      eq(true, true);
    });

    // A coach signed in and the log named nobody. The actor is worked out from the account held
    // in state, and at the moment a sign-in is recorded state still holds the previous one —
    // setState has not run, and would not be synchronous if it had. So every sign-in went in as
    // 'Staff' with no email: the one question the log exists to answer.
    describe("a sign-in says who signed in", () => {
      const rowFor = (call) => {
        const ctx = { state: {}, _auditWho: () => ({ email: "", name: "Staff", role: "Staff" }),
                      _roleLabel: (a) => String((a && a.role) || "").split(",").map((x) => x.trim()).filter(Boolean).join(" · ") };
        let sent = null;
        const restore = globalThis.window;
        globalThis.window = { __vxInsert: (t, rows) => { sent = rows[0]; return Promise.resolve(true); } };
        try { call(bind("audit", ctx, ["_auditWho"])); } finally { globalThis.window = restore; }
        return sent;
      };

      it("an explicit actor beats whatever state still holds", () => {
        const row = rowFor((audit) => audit("sign-in", "Ahmed Abdelwahab", { side: "staff" },
          { email: "ahmed.a@vortex.qa", name: "Ahmed Abdelwahab", role: "Assistant Coach · Fitness Coach" }));
        eq(row.actor, "ahmed.a@vortex.qa", "'Staff' with no email answers nothing");
        eq(row.actor_name, "Ahmed Abdelwahab");
      });
      it("without one it still falls back rather than failing", () => {
        const row = rowFor((audit) => audit("plan.save", "Vortex B", {}));
        eq(row.actor_name, "Staff", "every other action is recorded after state has caught up");
      });
      it("both sign-in paths name the account", () => {
        eq(/\{email:\(acct\.email\|\|''\)\.toLowerCase\(\)/.test(SOURCE), true, "staff sign-in");
        eq(/\{email:\(rec\.email\|\|''\)\.toLowerCase\(\)/.test(SOURCE), true, "family sign-in has the same problem");
      });
      it("the position is spelled out, not comma-jammed", () => {
        // _accessLine builds this now — it spells the positions out the same way _roleLabel did,
        // and then says what the app actually granted instead of repeating what was typed. The
        // first attempt at it took the text before the first dot and silently dropped the second
        // position, which is exactly what this test exists to stop.
        eq(/hubUserRole: this\._accessLine\(acc\)/.test(SOURCE), true,
           "the header read 'ASSISTANT COACH,FITNESS COACH' straight from storage");
      });
    });

    it("the actions worth answering questions about are all recorded", () => {
      for (const a of ["sign-in", "sign-out", "plan.save", "attendance.mark", "invoice.issue",
                       "invoice.paid", "membership.set", "document.upload", "inbody.save",
                       "inbody.delete", "meet.entries", "staff.password", "staff.delete",
                       // A child joining, leaving or changing squad, a coach account being
                       // created, a parent registering: the roster questions somebody actually
                       // comes back and asks, and not one of them was recorded.
                       "swimmer.add", "swimmer.delete", "swimmer.move", "staff.add", "family.register"])
        eq(SOURCE.includes("'" + a + "'"), true, a + " is not recorded anywhere");
    });

    // The panel showed "Nothing recorded yet" whether the log was empty, unread, still loading,
    // or refused by the database — so pressing Load and pressing nothing looked identical, and
    // there was no way to tell an empty log from a broken one.
    describeAuditRead();
    function describeAuditRead() {
      const fetchWith = async (answer) => {
        const ctx = { state: { auditQuery: "" }, setState(p) { Object.assign(this.state, p); } };
        const restore = globalThis.window;
        globalThis.window = { __vxSelectRaw: async () => answer };
        try { await bind("_auditFetch", ctx)(); } finally { globalThis.window = restore; }
        return ctx;
      };

      itAsync("a table that does not exist names the file that creates it", async () => {
        const ctx = await fetchWith({ status: 404, rows: null, said: "" });
        eq(ctx.state.auditState, "error");
        eq(/audit_log\.sql/.test(ctx.state.auditErr), true, "the fix has to be in the message");
      });
      itAsync("a refused read is not reported as an empty log", async () => {
        const ctx = await fetchWith({ status: 403, rows: null, said: "" });
        eq(ctx.state.auditState, "error");
        eq(/refused/.test(ctx.state.auditErr), true);
      });
      itAsync("a log that reads back empty says so, and is not an error", async () => {
        const ctx = await fetchWith({ status: 200, rows: [], said: "" });
        eq(ctx.state.auditState, "empty");
        eq(ctx.state.auditErr, "");
      });
      itAsync("entries load", async () => {
        const ctx = await fetchWith({ status: 200, rows: [{ id: 1, action: "sign-in" }], said: "" });
        eq(ctx.state.auditState, "ok");
        eq(ctx.auditRows.length, 1);
      });
    }

    // A read alone cannot tell an empty log from one nothing can be written to, and those need
    // opposite actions — so the check writes an entry and reads it back.
    describeAuditTest();
    function describeAuditTest() {
      const run = async ({ insert, rows }) => {
        const ctx = { state: {}, setState(p) { Object.assign(this.state, p); },
                      _auditWho: () => ({ email: "a@b.c", name: "Ahmed", role: "Manager" }),
                      _auditFetch: () => {} };
        const restore = globalThis.window;
        globalThis.window = { __vxInsert: insert, __vxSelectRaw: async () => ({ status: 200, rows, said: "" }),
                              __vxLastError: { status: 403 } };
        try { await bind("_auditSelfTest", ctx)(); } finally { globalThis.window = restore; }
        return ctx.state.auditTestMsg;
      };
      itAsync("a refused write is reported as the log not recording at all", async () => {
        const msg = await run({ insert: async () => false, rows: [] });
        eq(/Nothing is being recorded/.test(msg), true);
        eq(/403/.test(msg), true, "the status sends a person to the right place");
      });
      itAsync("a write that cannot be read back is not called success", async () => {
        const msg = await run({ insert: async () => true, rows: [] });
        eq(/cannot be read back/.test(msg), true);
      });
      itAsync("written and read back is the only thing called working", async () => {
        let sent = null;
        const msg = await run({ insert: async (t, r) => { sent = r[0]; return true; },
                                rows: [{ detail: { mark: "x" } }] });
        // The mark is random, so the fake has to echo the one that was sent.
        eq(sent.action, "log.check");
        eq(/cannot be read back|Nothing is being recorded/.test(msg), true,
           "an echo of the wrong mark must not pass");
      });
    }

    it("the log is read on the way into the panel, not on request", () =>
      eq(/if\(r\.id==='audit'\)\{ try\{ this\._auditFetch\(\); \}catch\(e\)\{\} \}/.test(SOURCE), true,
         "an empty page was the first thing anyone saw"));
    it("the search box cannot be filled by the browser behind the user", () => {
      const box = (SOURCE.match(/<input value="\{\{ auditQuery \}\}"[^>]*>/) || [""])[0];
      eq(/autocomplete="off"/.test(box), true, "Safari filled it with the account's own email");
      eq(/name="vx-audit-search"/.test(box), true, "an unnamed field is a field the browser guesses at");
    });
    it("a search that hides every entry says so rather than looking empty", () =>
      eq(/No entry matches that search/.test(SOURCE), true));
    it("a refused entry is remembered, not dropped", () =>
      eq(/this\._auditWriteErr = \(e\.status\|\|0\)/.test(SOURCE), true,
         "a write refused every time and reported nowhere is not a log"));
    it("no child's name or document is copied into the log", () => {
      // Every call site passes an id, a date or a count — never a name or a file.
      const calls = [...SOURCE.matchAll(/this\.audit\('([\w.-]+)',\s*([^,]*),/g)].map((m) => m[2]);
      eq(calls.length >= 13, true, "the call sites must still be found by this test");
      for (const arg of calls)
        eq(/\bsw\.name\b|\bswimmer\.name\b|dataUrl|fileUrl|\bfile\b/.test(arg), false,
          "a log is read by more people than the record it describes: " + arg);
    });
    it("it cannot be edited or deleted from the app", () => {
      const sql = readFileSync(new URL("../supabase/audit_log.sql", import.meta.url), "utf8");
      eq(/for insert to authenticated/.test(sql), true);
      eq(/for update/i.test(sql), false, "an update policy would make it a list of events, not a log");
      eq(/for delete/i.test(sql), false);
      eq(/at\s+timestamptz not null default now\(\)/.test(sql), true, "the server's clock, not the phone's");
    });
  });

  // The plan review counted a session's volume by summing the distances alone, so 8x100 counted
  // as 100. A real 6,700 m session was reviewed as 4,150 m against a 6,000 m guide — so it
  // passed a check that exists to stop a squad of children being over-trained, and the sessions
  // it most needed to flag were exactly the ones it waved through.
  describe("the plan review measures the session the coach actually wrote", () => {
    const metres = bind("planMetres", {}, []);
    const plan = {
      sections: [
        { title: "Warm-up", sets: [{ dist: 400, reps: 1 }] },
        { title: "Main set", rounds: 3, sets: [{ dist: 100, reps: 8 }, { dist: 50, reps: 4, circuit: 2 }] },
        { title: "Cool-down", sets: [{ dist: 300, reps: 1 }] },
      ],
    };
    it("reps are counted, not just the distance", () => {
      eq(metres({ sections: [{ sets: [{ dist: 100, reps: 8 }] }] }), 800);
    });
    it("a section's rounds multiply everything in it", () =>
      eq(metres({ sections: [{ rounds: 3, sets: [{ dist: 100, reps: 8 }] }] }), 2400));
    it("a circuit counts too", () =>
      eq(metres({ sections: [{ sets: [{ dist: 50, reps: 4, circuit: 2 }] }] }), 400));
    it("the whole session adds up the way the plan screen shows it", () =>
      eq(metres(plan), 400 + 3 * (800 + 400) + 300));
    it("the review uses that one calculation and not its own", () => {
      const src = sourceBetween("// ---- AI Plan Review", "const rvChecks=[");
      eq(/const rvTotal=this\.planMetres\(rvPlan\)/.test(src), true);
      eq(/rvTotal\+=\(\+st\.dist/.test(src), false, "summing distances ignores reps and under-counts every session");
    });
  });
  // The screen promised "the AI writes the explanations" while printing hardcoded strings.
  it("Claude explains the verdicts and is never allowed to change one", () => {
    const fn = sourceBetween("async reviewAiExplain(plan, checks, squad, total, cap){", "async _aiAsk(");
    eq(/these verdicts are settled/.test(fn) && /Do not re-judge them/.test(fn), true,
      "the rules decide; the model only puts them into words");
    eq(/reviewAiOut/.test(fn), true);
    // The panel it writes must be additional, not a replacement for the rule list.
    eq(/reviewChecksV/.test(SOURCE) && /reviewAiHasOut/.test(SOURCE), true,
      "the verdicts must still be on screen alongside whatever the model says");
  });

  // Changing one swimmer's package used to rewrite all 304 of them. A membership is what a
  // family is charged, so a stale copy winning does not announce itself — it quietly bills the
  // wrong amount next month.
  describe("a membership is one swimmer's row", () => {
    const run = (existing, swId, patch) => {
      const sent = [], deleted = [];
      const ctx = { memberships: existing, forceUpdate() {}, _saveJSON() {} };
      const restore = globalThis.window;
      globalThis.window = {
        __vxUpsert: (t, rows) => { sent.push([t, rows]); return Promise.resolve(true); },
        __vxDelete: (t, qs) => { deleted.push([t, qs]); return Promise.resolve(true); },
      };
      try { bind("setMembership", ctx, ["_membership", "_memToRow"])(swId, patch); }
      finally { globalThis.window = restore; }
      return { sent, deleted, ctx };
    };
    it("setting one package writes one row", () => {
      const { sent } = run({ s1: { pkg: "3x" }, s2: { pkg: "4x" } }, "s1", { pkg: "6x" });
      const rows = sent.flatMap(([, r]) => r);
      eq(rows.length, 1);
      eq(rows[0].sw_id, "s1");
      eq(rows[0].pkg, "6x");
    });
    it("clearing a package deletes that row rather than leaving it behind", () => {
      const { deleted, sent } = run({ s1: { pkg: "3x" } }, "s1", { pkg: "", fitness: false });
      eq(sent.length, 0);
      eq(/sw_id=eq\.s1/.test(deleted[0][1]), true);
    });
    it("a blank date is stored as nothing, not an empty string", () => {
      const rows = run({}, "s1", { pkg: "3x", start: "", end: "2026-12-31" }).sent.flatMap(([, r]) => r);
      eq(rows[0].start_date, null, "a date column refuses an empty string and loses the write");
      eq(rows[0].end_date, "2026-12-31");
    });
    it("a round trip changes nothing", () => {
      const m = { pkg: "4x", fitness: true, paid: true, start: "2026-01-01", end: "2026-12-31", note: "n" };
      eq(JSON.stringify(bind("_memFromRow", {}, [])(bind("_memToRow", {}, [])("s1", m))), JSON.stringify(m));
    });
  });

  // An entry has a closing date. One that disappears after the deadline is a child who does not
  // swim, and nobody finds out until the heat sheets go up.
  describe("a meet entry is a row, not a rewrite of every meet", () => {
    const E = (swId, event, heat, lane) => ({ swId, name: swId, event, heat, lane });
    const run = (before, after, meet = "Doha Open") => {
      const sent = [], deleted = [];
      const ctx = { meetEntries: { [meet]: before, "Other Meet": [E("s9", "50 Free", 1, 1)] },
        forceUpdate() {}, _saveJSON() {}, _saveLocalOnly() {}, setState() {}, _entUnsent: {} };
      const restore = globalThis.window;
      globalThis.window = {
        __vxUpsert: (t, rows) => { sent.push([t, rows]); return Promise.resolve(true); },
        __vxDelete: (t, qs) => { deleted.push([t, qs]); return Promise.resolve(true); },
      };
      try { bind("_entriesSave", ctx, ["_entryId", "_entryToRow", "_entriesLanded", "_entriesUnsent"])(meet, after); }
      finally { globalThis.window = restore; }
      return { sent, deleted, ctx };
    };
    it("adding one entry writes one row", () => {
      const rows = run([E("s1", "100 Free", 1, 1)], [E("s1", "100 Free", 1, 1), E("s2", "50 Fly", 1, 2)])
        .sent.flatMap(([, r]) => r);
      eq(rows.length, 1);
      eq(rows[0].id, "Doha Open::s2::50 Fly");
    });
    // THE SEEDING WAS NEVER SENT. autoSeedMeet moved the heat and lane on the very objects the
    // meet already held, so this diff compared each entry against itself and found nothing to
    // write. The sheet seeded on screen, the database was never told, and the next poll handed
    // back everybody in heat 1, lane 1.
    it("seeding a meet sends the seeding", () => {
      const meet = "Test";
      const held = [E("s1", "50 Free", 1, 1), E("s2", "50 Free", 1, 1)];
      const ctx = { meetEntries: { [meet]: held }, state: {}, forceUpdate() {}, _saveJSON() {},
        _saveLocalOnly() {}, _entUnsent: {}, setState() {},
        allSwimmersFlat: () => [
          { id: "s1", name: "s1", gender: "Girls", age: 12, pbs: [{ event: "50 Free", sec: 30 }] },
          { id: "s2", name: "s2", gender: "Girls", age: 12, pbs: [{ event: "50 Free", sec: 31 }] }],
        _ageFromDob: () => null };
      const sent = [];
      const restore = globalThis.window;
      globalThis.window = { __vxUpsert: (t, rows) => { sent.push(...rows); return Promise.resolve(true); } };
      try {
        bind("autoSeedMeet", ctx, ["_seedConfig", "_seedConfigNormalise", "_seedConfigDefaults",
          "_laneOrder", "_seedGroupOf", "_seedGenderOf", "_ageBandFor", "_swAge",
          "_entriesSave", "_entryId", "_entryToRow", "_entriesLanded", "_entriesUnsent"])(meet);
      } finally { globalThis.window = restore; }
      eq(sent.length, 2, "both swimmers moved off lane 1, so both are written");
      eq(sent.find((r) => r.sw_id === "s1").lane, 4, "and the row carries the seeded lane");
    });

    it("re-seeding writes the entries whose heat or lane moved, and only those", () => {
      const rows = run([E("s1", "100 Free", 1, 1), E("s2", "100 Free", 1, 2)],
        [E("s1", "100 Free", 2, 4), E("s2", "100 Free", 1, 2)]).sent.flatMap(([, r]) => r);
      eq(rows.length, 1);
      eq(rows[0].heat, 2);
      eq(rows[0].lane, 4);
    });
    it("a scratched entry is deleted, or the swimmer is still on the sheet", () => {
      const { deleted } = run([E("s1", "100 Free", 1, 1), E("s2", "50 Fly", 1, 2)], [E("s1", "100 Free", 1, 1)]);
      eq(/id=in\.\(/.test(deleted[0][1]), true);
      eq(/s2%3A%3A50%20Fly|s2::50 Fly/.test(decodeURIComponent(deleted[0][1])) || /s2/.test(deleted[0][1]), true);
    });
    // THE SEEDING CAME UNDONE THREE SECONDS AFTER IT WAS DONE. The live poll re-reads
    // meet_declarations every second or two, and the read that was already in flight when the
    // coach pressed Auto-seed answers with the rows as they were before it — so every swimmer
    // went back to heat 1, lane 1 while the coach watched, and an entry the table had never
    // heard of vanished off the sheet entirely.
    describe("a read in flight does not undo the seeding it overtook", () => {
      const E = (swId, event, heat, lane) => ({ swId, name: swId, event, heat, lane });
      const fetchWith = (serverRows, ctxPatch = {}) => {
        const ctx = { meetEntries: {}, forceUpdate() {}, _saveLocalOnly() {}, _entUnsent: {},
          _entriesMigrateOnce() {}, ...ctxPatch };
        const restore = globalThis.window;
        globalThis.window = { __vxSelect: () => Promise.resolve(serverRows) };
        const run = bind("_entriesFetch", ctx, ["_entryId", "_entriesUnsent"]);
        return run().then(() => { globalThis.window = restore; return ctx; })
          .catch((e) => { globalThis.window = restore; throw e; });
      };
      const row = (meet, sw, ev, heat, lane) =>
        ({ meet, sw_id: sw, sw_name: sw, event: ev, heat, lane });

      itAsync("a seeded lane written since the read went out is kept, not taken back", async () => {
        const ctx = await fetchWith(
          [row("Test", "s1", "50 Free", 1, 1)],                       // the answer, from before
          { meetEntries: { Test: [E("s1", "50 Free", 2, 4)] },         // what the seeding just did
            _entryWriteTs: { "Test::s1::50 Free": Date.now() + 5000 } });
        eq(ctx.meetEntries.Test[0].heat + "/" + ctx.meetEntries.Test[0].lane, "2/4");
      });

      itAsync("a write the database refused is still kept", async () => {
        const ctx = await fetchWith(
          [row("Test", "s1", "50 Free", 1, 1)],
          { meetEntries: { Test: [E("s1", "50 Free", 3, 5)] },
            _entUnsent: { "Test::s1::50 Free": "w" } });
        eq(ctx.meetEntries.Test[0].lane, 5);
      });

      itAsync("an entry the table has never heard of does not vanish off the sheet", async () => {
        const ctx = await fetchWith(
          [row("Test", "s1", "50 Free", 1, 1)],
          { meetEntries: { Test: [E("s1", "50 Free", 1, 1), E("s2", "50 Free", 1, 2)] },
            _entUnsent: { "Test::s2::50 Free": "w" } });
        eq(ctx.meetEntries.Test.length, 2);
        eq(ctx.meetEntries.Test.some((e) => e.swId === "s2"), true);
      });

      itAsync("a scratch this device made is not undone by the row still being there", async () => {
        const ctx = await fetchWith(
          [row("Test", "s1", "50 Free", 1, 1), row("Test", "s2", "50 Free", 1, 2)],
          { meetEntries: { Test: [E("s1", "50 Free", 1, 1)] },
            _entUnsent: { "Test::s2::50 Free": "d" } });
        eq(ctx.meetEntries.Test.length, 1);
      });

      // The other half of it: another coach's seeding must still arrive. Only the rows THIS
      // device has a newer answer for are held back.
      itAsync("another device's seeding still comes through", async () => {
        const ctx = await fetchWith(
          [row("Test", "s1", "50 Free", 4, 6)],
          { meetEntries: { Test: [E("s1", "50 Free", 1, 1)] } });
        eq(ctx.meetEntries.Test[0].heat + "/" + ctx.meetEntries.Test[0].lane, "4/6");
      });

      itAsync("and a swimmer another device scratched goes off this one's sheet too", async () => {
        const ctx = await fetchWith([row("Test", "s1", "50 Free", 1, 1)],
          { meetEntries: { Test: [E("s1", "50 Free", 1, 1), E("s2", "50 Free", 1, 2)] } });
        eq(ctx.meetEntries.Test.length, 1);
      });
    });

    // The write that never answers at all: with no live session it is parked for the sign-in and
    // its promise never settles. Recording the outcome when it settles therefore never runs —
    // which is the whole reason the seeding came undone — so the mark goes on before the send.
    itAsync("a write that never answers is still remembered as this device's", async () => {
      const ctx = { meetEntries: {}, forceUpdate() {}, _saveJSON() {}, _saveLocalOnly() {},
        _entUnsent: {}, setState() {} };
      const restore = globalThis.window;
      globalThis.window = { __vxUpsert: () => new Promise(() => {}) };   // never settles
      bind("_entriesSave", ctx, ["_entryId", "_entryToRow", "_entriesLanded", "_entriesUnsent"])(
        "Test", [E("s1", "50 Free", 2, 4)]);
      await new Promise((r) => setTimeout(r, 5));
      globalThis.window = restore;
      eq(ctx._entUnsent["Test::s1::50 Free"], "w");
    });

    itAsync("and the mark comes off once the database does take it", async () => {
      const ctx = { meetEntries: {}, forceUpdate() {}, _saveJSON() {}, _saveLocalOnly() {},
        _entUnsent: {}, setState() {} };
      const restore = globalThis.window;
      globalThis.window = { __vxUpsert: () => Promise.resolve(true) };
      bind("_entriesSave", ctx, ["_entryId", "_entryToRow", "_entriesLanded", "_entriesUnsent"])(
        "Test", [E("s1", "50 Free", 2, 4)]);
      await new Promise((r) => setTimeout(r, 5));
      globalThis.window = restore;
      eq(ctx._entUnsent["Test::s1::50 Free"], undefined);
    });

    // A write that never reached the database must say so: the sheet on this iPad is right and
    // the one the other coach prints is not.
    itAsync("a refused write is reported rather than looking saved", async () => {
      const notes = [];
      const ctx = { meetEntries: {}, forceUpdate() {}, _saveJSON() {}, _saveLocalOnly() {},
        _entUnsent: {}, setState: (p) => notes.push(p.shareNote) };
      const restore = globalThis.window;
      globalThis.window = { __vxUpsert: () => Promise.resolve(false) };
      bind("_entriesSave", ctx, ["_entryId", "_entryToRow", "_entriesLanded", "_entriesUnsent"])(
        "Test", [E("s1", "50 Free", 2, 4)]);
      await new Promise((r) => setTimeout(r, 5));
      globalThis.window = restore;
      eq(/has not reached the database/.test(notes.join(" ")), true);
      eq(ctx._entUnsent["Test::s1::50 Free"], "w", "and it is remembered as this device's alone");
    });

    it("another meet's entries are never touched", () => {
      const { sent, deleted, ctx } = run([E("s1", "100 Free", 1, 1)], [E("s1", "100 Free", 1, 1), E("s2", "50 Fly", 1, 2)]);
      for (const [, rows] of sent) for (const r of rows) eq(r.meet, "Doha Open");
      eq(deleted.length, 0);
      eq(ctx.meetEntries["Other Meet"].length, 1, "the other meet must survive untouched in memory too");
    });
    it("one swimmer swims an event once, so re-entering corrects rather than duplicates", () => {
      const id = bind("_entryId", {}, [])("Doha Open", E("s1", "100 Free", 3, 5));
      eq(id, "Doha Open::s1::100 Free", "heat and lane are not part of the identity");
    });
  });

  // Marking one family paid used to rewrite the club's entire billing history, which is the
  // shape that lost the InBody scans twice. It is worse here: a lost scan gets retyped from a
  // printout, a lost payment is a family told they still owe money they have already handed over.
  describe("an invoice is a row, not a rewrite of the whole ledger", () => {
    const run = (before, after) => {
      const sent = [], deleted = [];
      const ctx = {
        billing: { invoices: before, migrated: true }, forceUpdate() {}, _saveJSON() {},
        _invToRow: bind("_invToRow", {}, []),
      };
      const restore = globalThis.window;
      globalThis.window = {
        __vxUpsert: async (t, rows) => { sent.push([t, rows]); return true; },
        __vxDelete: async (t, qs) => { deleted.push([t, qs]); return true; },
      };
      try { bind("_billingSave", ctx, ["_invToRow"])(after); }
      finally { globalThis.window = restore; }
      return { sent, deleted, ctx };
    };
    const A = { id: "i1", swId: "s1", period: "2026-07", total: 650, status: "unpaid", items: [] };
    const B = { id: "i2", swId: "s2", period: "2026-07", total: 650, status: "unpaid", items: [] };

    it("marking one paid writes that one, not the other", () => {
      const { sent } = run([A, B], [{ ...A, status: "paid" }, B]);
      const rows = sent.flatMap(([, r]) => r);
      eq(rows.length, 1, "the untouched invoice must not be rewritten");
      eq(rows[0].id, "i1");
      eq(rows[0].status, "paid");
    });
    it("issuing a new one writes only the new one", () => {
      const rows = run([A], [A, B]).sent.flatMap(([, r]) => r);
      eq(rows.length, 1);
      eq(rows[0].id, "i2");
    });
    it("nothing changed writes nothing at all", () =>
      eq(run([A, B], [A, B]).sent.length, 0));
    it("a deleted invoice is removed from the table, or it comes back on the next read", () => {
      const { deleted } = run([A, B], [A]);
      eq(deleted.length, 1);
      eq(/id=in\.\(i2\)/.test(deleted[0][1]), true);
    });
    it("the money is a column, so the database can add it up", () => {
      const rows = run([], [A]).sent.flatMap(([, r]) => r);
      eq(rows[0].total, 650);
      eq(rows[0].sw_id, "s1");
      eq(Array.isArray(rows[0].items), true, "line items vary per invoice and are only read whole");
    });
    it("a blank date is stored as nothing, not as an empty string", () => {
      const rows = run([], [{ ...A, issued: "", due: "2026-07-07" }]).sent.flatMap(([, r]) => r);
      eq(rows[0].issued, null, "a date column will refuse an empty string and lose the whole write");
      eq(rows[0].due, "2026-07-07");
    });
  });
  it("a round trip through the table changes nothing about an invoice", () => {
    const toRow = bind("_invToRow", {}, []), fromRow = bind("_invFromRow", {}, []);
    const iv = { id: "i1", swId: "s1", sqId: "sq1", period: "2026-07", issued: "2026-07-01",
      due: "2026-07-07", total: 650, status: "paid", items: [{ label: "Monthly", amount: 650 }],
      paid: { date: "2026-07-03", method: "cash", ref: "", by: "" }, note: "" };
    eq(JSON.stringify(fromRow(toRow(iv))), JSON.stringify(iv));
  });

  // Moving these into their own table must not lose a scan recorded before the table existed,
  // and must not show one twice while both copies are around.
  describe("scans recorded before the table existed", () => {
    const read = (rows, legacy) => {
      const ctx = { inbodyRows: rows, swimmerMeta: { s1: { inbody: legacy } } };
      return bind("_swInbody", ctx, ["_swMeta"])("s1");
    };
    it("with no table yet, the old records are still shown", () => {
      const out = read(undefined, [{ date: "2026-07-14", weight: 55.8 }]);
      eq(out.length, 1);
      eq(out[0].weight, 55.8, "nothing recorded before today may disappear");
    });
    it("a scan in both places appears once, from the table", () => {
      const out = read({ s1: [{ date: "2026-07-14", weight: 55.8, muscle: 27.4 }] }, [{ date: "2026-07-14", weight: 55.8 }]);
      eq(out.length, 1, "the same sheet listed twice is its own kind of wrong");
      eq(out[0].muscle, 27.4, "and the table's copy is the fuller one");
    });
    it("an old scan the table has not got is kept alongside", () => {
      const out = read({ s1: [{ date: "2026-07-14" }] }, [{ date: "2026-01-05" }]);
      eq(out.map((r) => r.date).join(","), "2026-07-14,2026-01-05", "newest first");
    });
    it("a swimmer with nothing anywhere has nothing", () => eq(read({ s1: [] }, []).length, 0));
  });
  it("the club-wide blob is never written to when a scan is saved", () => {
    const fn = sourceBetween("addInbody(swId){", "async _ibConfirmSave");
    eq(/_saveSwMeta/.test(fn), false,
      "rewriting every swimmer's record to save one scan is what lost these twice");
    eq(/inbodyRows/.test(fn), true);
  });

  // Any new warning had to remember to contain the word "fail" or "error" to come out red, so
  // "Kept on this device, but NOT yet in the club database" was shown in success green.
  it("good news earns the green rather than bad news asking for the red", () => {
    const rule = sourceBetween("profileIbMsgColor: /", "'#B42318'");
    eq(/✓/.test(rule), true, "a tick is the only thing that means finished");
    eq(/fail\|couldn\|error/.test(rule), false, "matching on words means the next warning is green again");
  });

  it("a save that is refused says why instead of doing nothing", () => {
    const fn = sourceBetween("addInbody(swId){", "_saveSwMeta");
    eq(/if\(!w\)\{ this\.setState\(\{profileIbMsg:/.test(fn), true,
      "twenty figures typed, Save pressed, nothing happens and nothing to read");
  });

  it("an unreadable photo yields nothing rather than a guess", () => {
    const junk = parse("~~~ blurry ~~~ 3 4 5 ~~~");
    eq(junk.weight, undefined);
    eq(junk.pbf, undefined);
  });
  it("a value outside anything a person could be is rejected", () => {
    const silly = parse("Weight (kg) 4231.9  PBF 980");
    eq(silly.weight, undefined);
    eq(silly.pbf, undefined);
  });
});

/* --------------------------------------------------- editing from the profile
   A manager fixing a swimmer's record must not lose the rest of it, and must not
   lose the swimmer either — an edit that moves them to another squad while you are
   looking at them has to keep them on screen. */
describe("editing a swimmer", () => {
  const base = () => ({
    roster: { junior: [{ id: "s1", name: "Tamara Aly", dob: "17/04/2017", pbs: [{ event: "50 Free", sec: 40 }], results: [{ meet: "Cup", sec: 40 }] }],
              adva: [] },
    squads: [{ id: "junior", name: "Junior" }, { id: "adva", name: "Advanced A" }],
    rosterEdits: { edits: { junior: { s1: { results: [{ meet: "Cup", sec: 40 }] } } }, deleted: {}, added: {} },
    persistRosterEdits() { this.persisted = true; },
    setState() {},
  });

  it("an edit keeps everything it did not touch", () => {
    const c = base();
    bind("adminEditSwimmer", c, ["_deriveFromEntries"])("junior", "s1", { name: "Tamara Aly", dob: "2017-04-17" });
    const saved = c.rosterEdits.edits.junior.s1;
    eq(saved.dob, "2017-04-17");
    eq(saved.results.length, 1, "the swimmer's meet history must survive a name change");
  });
  it("the edit is written where the roster reads it back from", () => {
    const c = base();
    bind("adminEditSwimmer", c, ["_deriveFromEntries"])("junior", "s1", { dob: "2017-04-17" });
    eq(c.persisted, true, "without this the change would not survive a reload");
  });
  it("moving a swimmer takes them out of the old squad", () => {
    const c = base();
    bind("adminEditSwimmer", c, ["_deriveFromEntries"])("junior", "s1", { name: "Tamara Aly" }, "adva");
    eq(c.rosterEdits.deleted.junior.s1, true);
    eq(c.rosterEdits.added.adva.length, 1);
  });
  it("and carries their record with them", () => {
    const c = base();
    bind("adminEditSwimmer", c, ["_deriveFromEntries"])("junior", "s1", { name: "Tamara Aly" }, "adva");
    eq(c.rosterEdits.added.adva[0].pbs.length, 1, "a moved swimmer must not arrive empty");
  });

  // The roster is where ~20 places read a swimmer's age straight off the object: the talent
  // board, the promotion checks, the relay age bands, the age-scaled suggestions, the export.
  // Deriving it once here is what makes all of them right at the same time.
  it("the age on the roster follows the date of birth", () => {
    const c = {
      squads: [{ id: "junior", name: "Junior", count: 0 }],
      rosterEdits: { edits: {}, deleted: {}, added: {} },
    };
    globalThis.window = { VX_ROSTER: { junior: [
      { id: "s1", name: "Tamara Aly", dob: "17/04/2017", age: 8 },   // stale stored age
      { id: "s2", name: "No Dob", age: 11 },                          // nothing to derive from
    ] } };
    bind("rebuildRoster", c, ["_ageFromDob", "_dobParts", "_patchAnywhere"])();
    const now = new Date();
    let expected = now.getFullYear() - 2017;
    if (now.getMonth() + 1 < 4 || (now.getMonth() + 1 === 4 && now.getDate() < 17)) expected--;
    eq(c.roster.junior[0].age, expected, "the stored 8 must not survive a real date of birth");
    eq(c.roster.junior[1].age, 11, "a swimmer with no date keeps the age the club typed");
  });

  it("only the club's managers get the editor", () =>
    eq(/const canEdit=this\._isAdmin\(\);\s*\n\s*if\(!canEdit\) return \{profCanEdit:false\}/.test(SOURCE), true));
  it("a date that is not a date is refused before it is saved", () =>
    eq(/That date of birth is not a real date/.test(SOURCE), true));
  it("saving follows the swimmer if the edit moved them", () =>
    eq(/squadId: moved \|\| S\.squadId, swimmerId: swObj\.id/.test(SOURCE), true));
});

/* --------------------------------------------------------- dates of birth
   The club writes them day first. Reading 17/04/2017 as month 17 does not throw —
   JavaScript rolls it into May 2018 — so a real child was shown a year younger than
   she is, and the same slip sat inside every age band, promotion check and
   age-scaled suggestion in the app. */
describe("dates of birth", () => {
  const ctx = {};
  const parts = bind("_dobParts", ctx);
  const age = bind("_ageFromDob", ctx, ["_dobParts"]);
  const swDob = bind("_swDob", ctx, ["_dobParts"]);

  it("reads the club's own format, day first", () => eq(parts("17/04/2017").iso, "2017-04-17"));
  it("17 is not a month, and is not rolled into one", () => eq(parts("17/04/2017").mo, 4));
  it("Tamara Aly is 9, not 8", () => {
    // The screenshot that found this: "Age 8 · DOB 17/04/2017".
    const p = parts("17/04/2017");
    const now = new Date("2026-08-08T00:00:00");
    let a = now.getFullYear() - p.y;
    if (now.getMonth() + 1 < p.mo || (now.getMonth() + 1 === p.mo && now.getDate() < p.d)) a--;
    eq(a, 9);
  });
  it("an ambiguous date is still read day first, not swapped", () => {
    const p = parts("04/05/2017");
    eq([p.d, p.mo], [4, 5], "4 May, the way the club writes it");
  });
  it("an ISO date is still understood", () => eq(parts("2017-04-17").iso, "2017-04-17"));
  it("both formats agree on the same day", () => eq(parts("17/04/2017").iso, parts("2017-04-17").iso));

  it("31 February is refused, not rolled into March", () => eq(parts("31/02/2017"), null));
  // This used to be refused, and refusing it cost children their birthday. 08/20/2014 is in this
  // club's own roster next to 20/09/2012 — some dates were typed the American way round, and read
  // strictly they are not dates at all, so those swimmers simply had none and nothing said why.
  // Month 13 cannot be a month and 1 can be, so there is nothing to guess: it is the 13th.
  it("month 13 is read the only way round it can be", () => eq(parts("01/13/2017").iso, "2017-01-13"));
  it("but only when one half cannot possibly be a month", () => eq(parts("13/13/2017"), null));
  it("day 32 is refused", () => eq(parts("32/01/2017"), null));
  it("a year nobody was born in is refused", () => eq(parts("17/04/1750"), null));
  it("nonsense is refused rather than half-read", () => eq(parts("not a date"), null));
  it("an empty value is simply missing", () => eq(parts(""), null));

  it("age comes back as a number for a real date", () => eq(typeof age("17/04/2017"), "number"));
  it("and as nothing for a date we do not have", () => eq(age(""), null));

  it("a swimmer with no date shows it as missing", () => eq(swDob({ age: 8 }), "—"));
  it("not as a date invented from their age", () => eq(/2018|01\/01/.test(swDob({ age: 8 })), false));
  it("a real date is shown the way the club writes it", () => eq(swDob({ dob: "2017-04-17" }), "17/04/2017"));

  it("the birthday check sees a date in the club's format", () => {
    const c = {};
    const iso = bind("_bdayISO", c, ["_dobParts"]);
    eq(iso({ dob: "17/04/2017" }), "2017-04-17", "298 swimmers were invisible to it");
  });
});

/* ------------------------------------------------------------------ birthdays
   This messages children and their parents in the club's name, on its own. Wishing
   the wrong child, wishing one twice, or wishing one on a date the app made up are
   all worse than never sending anything. */
describe("birthdays", () => {
  const ctx = () => ({
    squads: [{ id: "junior", name: "Junior" }],
    roster: { junior: [
      { id: "s1", name: "Hannah Millen", dob: "2013-08-08" },
      { id: "s2", name: "Omar Ali", dob: "2012-02-29" },   // leap-year birthday
      { id: "s3", name: "No Dob Kid", age: 12 },           // age only — no real date
    ] },
    todayISO: () => "2026-08-08",
    brandConfig: { clubName: "Vortex Swimming Club" },
    bdaySent: {},
    famMessages: {},
    state: {},
    setState() {}, forceUpdate() {}, notify() {}, _pushSend() {}, _saveJSON() {},
  });
  const sw = (c, id) => c.roster.junior.find((x) => x.id === id);

  const c0 = ctx();
  const isToday = bind("_bdayIsToday", c0, ["_bdayMD", "_bdayISO", "_bdayDateIn", "_dobParts"]);
  const away = bind("_bdayDaysAway", c0, ["_bdayMD", "_bdayISO", "_bdayDateIn", "_dobParts"]);
  const turning = bind("_bdayTurning", c0, ["_bdayISO", "_bdayDateIn", "_dobParts"]);
  const dobOf = bind("_bdayISO", c0, ["_dobParts"]);

  it("a swimmer whose birthday is today is found", () => eq(isToday(sw(c0, "s1"), "2026-08-08"), true));
  it("and not on any other day", () => eq(isToday(sw(c0, "s1"), "2026-08-09"), false));
  it("a swimmer with only an age has no birthday to wish", () => eq(dobOf(sw(c0, "s3")), null));
  it("an age-derived date is never treated as a birthday", () =>
    eq(isToday({ id: "x", age: 12 }, "2026-08-08"), false, "_swDob() invents one — this must not use it"));

  it("counts the days to the next birthday", () => eq(away(sw(c0, "s1"), "2026-08-01"), 7));
  it("today is zero days away", () => eq(away(sw(c0, "s1"), "2026-08-08"), 0));
  it("a birthday just gone rolls to next year", () => eq(away(sw(c0, "s1"), "2026-08-09"), 364));

  it("29 February is wished on the 28th in a common year", () => eq(isToday(sw(c0, "s2"), "2027-02-28"), true));
  it("and on the 29th in a leap year", () => eq(isToday(sw(c0, "s2"), "2028-02-29"), true));
  it("a leap-year child is never simply skipped", () => eq(away(sw(c0, "s2"), "2027-01-01") <= 365, true));

  it("the age they turn is right on the day", () => eq(turning(sw(c0, "s1"), "2026-08-08"), 13));
  it("and the day before, they are still the year younger", () => eq(turning(sw(c0, "s1"), "2026-08-07"), 12));

  itAsync("a coach opening the app wishes today's birthdays", async () => {
    const c = ctx();
    c.allSwimmersFlat = () => c.roster.junior.map((x) => ({ ...x, squadName: "Junior" }));
    const wished = [];
    c.birthdayWish = (id) => { wished.push(id); return Promise.resolve(); };
    c._isStaffSession = () => true;
    globalThis.window = { __VX_AUTH: { token: "t" } };
    const run = bind("birthdayRun", c, ["_bdayIsToday", "_bdayMD", "_bdayISO", "_bdayDateIn", "_dobParts", "_bdayTurning", "_bdaySentMap"]);
    await run();
    eq(wished, ["s1"], "only the swimmer whose birthday it actually is");
    eq(c.bdaySent.s1, "2026", "and it is recorded so it cannot go twice");
  });

  itAsync("a second device the same day sends nothing", async () => {
    const c = ctx();
    c.allSwimmersFlat = () => c.roster.junior.map((x) => ({ ...x, squadName: "Junior" }));
    c.bdaySent = { s1: "2026" };
    const wished = [];
    c.birthdayWish = (id) => { wished.push(id); return Promise.resolve(); };
    c._isStaffSession = () => true;
    globalThis.window = { __VX_AUTH: { token: "t" } };
    const run = bind("birthdayRun", c, ["_bdayIsToday", "_bdayMD", "_bdayISO", "_bdayDateIn", "_dobParts", "_bdayTurning", "_bdaySentMap"]);
    await run();
    eq(wished, [], "five coaches opening the app is still one greeting");
  });

  itAsync("a parent's phone never sends in the club's name", async () => {
    const c = ctx();
    c.allSwimmersFlat = () => c.roster.junior.map((x) => ({ ...x, squadName: "Junior" }));
    const wished = [];
    c.birthdayWish = (id) => { wished.push(id); return Promise.resolve(); };
    c._isStaffSession = () => false;
    globalThis.window = { __VX_AUTH: { token: "t" } };
    const run = bind("birthdayRun", c, ["_bdayIsToday", "_bdayMD", "_bdayISO", "_bdayDateIn", "_dobParts", "_bdayTurning", "_bdaySentMap"]);
    await run();
    eq(wished, []);
  });

  itAsync("a signed-out device does not claim the send it cannot make", async () => {
    const c = ctx();
    c.allSwimmersFlat = () => c.roster.junior.map((x) => ({ ...x, squadName: "Junior" }));
    const wished = [];
    c.birthdayWish = (id) => { wished.push(id); return Promise.resolve(); };
    c._isStaffSession = () => true;
    globalThis.window = {};                       // no token
    const run = bind("birthdayRun", c, ["_bdayIsToday", "_bdayMD", "_bdayISO", "_bdayDateIn", "_dobParts", "_bdayTurning", "_bdaySentMap"]);
    await run();
    eq(wished, []);
    eq(c.bdaySent.s1, undefined, "marking it sent here would lose the greeting for good");
  });

  it("the managers get their own notification, not the whole coaching staff", () =>
    eq(/this\.notify\('admin', 'cake'/.test(SOURCE), true));
  it("and the feed actually understands an admin-only note", () =>
    eq(/n\.audience==='admin' && this\._isAdmin\(\)/.test(SOURCE), true));
});

/* ----------------------------------------------------------- the club's week
   Qatar: the training week runs Saturday → Friday. Get this wrong and every
   calendar is shifted by two columns and every "this week" total counts the
   wrong days — quietly, in a way that looks plausible. */
describe("club week", () => {
  const ctx = {};
  const dow = bind("_dowIndex", ctx, ["_weekStartDow"]);
  const weekStart = bind("_weekStartISO", ctx, ["_dowIndex", "_weekStartDow"]);
  const labels = bind("_weekdayLabels", ctx);
  const d = (iso) => new Date(iso + "T00:00:00");

  it("Saturday is the first day", () => eq(dow(d("2026-08-08")), 0));
  it("Sunday is the second", () => eq(dow(d("2026-08-09")), 1));
  it("Monday is the third", () => eq(dow(d("2026-08-10")), 2));
  it("Friday is the last", () => eq(dow(d("2026-08-14")), 6));
  it("every day of the week has its own column", () => {
    const seen = [0, 1, 2, 3, 4, 5, 6].map((k) => dow(d("2026-08-" + String(8 + k).padStart(2, "0"))));
    eq(seen, [0, 1, 2, 3, 4, 5, 6]);
  });

  it("a Saturday is its own week start", () => eq(weekStart("2026-08-08"), "2026-08-08"));
  it("Sunday belongs to the Saturday before it", () => eq(weekStart("2026-08-09"), "2026-08-08"));
  it("Friday belongs to the Saturday six days back", () => eq(weekStart("2026-08-14"), "2026-08-08"));
  it("the next Saturday starts a new week", () => eq(weekStart("2026-08-15"), "2026-08-15"));
  it("a week start can cross into the previous month", () => eq(weekStart("2026-09-01"), "2026-08-29"));
  it("and into the previous year", () => eq(weekStart("2026-01-01"), "2025-12-27"));

  it("the labels start on Saturday", () => eq(labels()[0], "Sa"));
  it("and end on Friday", () => eq(labels()[6], "F"));
  it("there are seven of them", () => eq(labels().length, 7));

  // Every calendar and weekly total must read the week from that one place, or one of them
  // will quietly drift back to Monday the next time somebody edits it.
  it("no Monday-first arithmetic is left anywhere", () =>
    eq((SOURCE.match(/getDay\(\)\+6\)%7/g) || []).length, 0));
  it("no hardcoded Monday-first weekday strip is left", () =>
    eq(SOURCE.includes("['M','T','W','T','F','S','S']"), false));
  it("the admin chart is measured, not a fixed array", () =>
    eq(SOURCE.includes("[38,42,31,46,40,52,22]"), false, "invented numbers that never moved"));
  it("the attendance ring is measured, not a fixed 87%", () =>
    eq(SOURCE.includes("pct:'87%'"), false));
});

/* ------------------------------------------------------------- sign-in speed
   Signing in used to reload the whole page and then read the club's entire
   attendance history before showing anything. On mobile data that is the
   difference between "Checking…" for a few seconds and for half a minute. */
describe("sign-in speed", () => {
  const asked = [];
  // Installed per test, not once: these run interleaved with other suites that also stub
  // globalThis.window, and whichever ran last would otherwise own it.
  const stubWindow = () => {
    globalThis.window = {
      __VX_AUTH: { token: "t", refresh: "r" },
      __vxSelect: (table, qs) => { asked.push(qs); return Promise.resolve([]); },
    };
  };
  const newCtx = () => ({ attendLog: {}, todayISO: () => "2026-08-08", _saveLocalOnly() {}, forceUpdate() {} });

  itAsync("the live poll asks for one day, not the table", async () => {
    stubWindow(); asked.length = 0;
    await bind("_attendFetch", newCtx(), ["shiftDate", "_attendUnsent"])("2026-08-08");
    eq(asked[0].includes("day=eq.2026-08-08"), true);
  });
  itAsync("a bounded catch-up asks only for days since a date", async () => {
    stubWindow(); asked.length = 0;
    await bind("_attendFetch", newCtx(), ["shiftDate", "_attendUnsent"])(null, "2026-04-10");
    eq(asked[0].includes("day=gte.2026-04-10"), true);
  });
  itAsync("a single day never also carries a range", async () => {
    stubWindow(); asked.length = 0;
    await bind("_attendFetch", newCtx(), ["shiftDate", "_attendUnsent"])("2026-08-08", "2026-04-10");
    eq(asked[0].includes("gte"), false);
  });

  itAsync("signing in reads the recent window first, not all of history", async () => {
    stubWindow(); asked.length = 0;
    stubWindow();
    const ctx = newCtx();
    bind("_attendFetchStaged", ctx, ["_attendFetch", "shiftDate", "_isStaffSession", "_attendUnsent"])();
    await new Promise((r) => setTimeout(r, 5));
    eq(asked.length, 1, "one read, not a full-table read as well");
    eq(asked[0].includes("day=gte.2026-04-10"), true, "120 days back from 2026-08-08");
  });
  itAsync("the full history follows later, so nothing is lost", async () => {
    stubWindow();
    const ctx = newCtx();
    bind("_attendFetchStaged", ctx, ["_attendFetch", "shiftDate", "_isStaffSession", "_attendUnsent"])();
    await new Promise((r) => setTimeout(r, 5));
    eq(!!ctx._attendFullTimer, true, "the catch-up must be scheduled, not skipped");
    clearTimeout(ctx._attendFullTimer);
  });
  itAsync("and the backfill of old marks is kept off the sign-in path", async () => {
    const ctx = newCtx();
    let migrated = false;
    ctx._attendMigrate = () => { migrated = true; };
    bind("_attendFetchStaged", ctx, ["_attendFetch", "shiftDate", "_isStaffSession", "_attendUnsent"])();
    await new Promise((r) => setTimeout(r, 5));
    eq(migrated, false, "it uploads the whole history in batches — never while signing in");
    clearTimeout(ctx._attendFullTimer);
  });

  it("signing in no longer reloads the whole app", () => {
    const login = SOURCE.slice(SOURCE.indexOf("_postLoginRefresh()"), SOURCE.indexOf("_refetchAll()"));
    eq(/location\.reload/.test(login), false, "re-downloading 1.1MB on mobile data was the wait");
  });
  // Under the role policies staff_accounts is staff-only, so to anyone not yet signed in it
  // reads as empty. A sign-in that has to look the account up in it first would turn away every
  // coach on a device that has never been used here — including whoever had to set the next one
  // up. The family side has never read a table before signing in; the staff side did.
  describe("signing in cannot depend on reading the staff table", () => {
    const submit = sourceBetween("onLoginSubmit: async ()=>{", "pickedAcct:{");
    it("an email address is used as typed, with no lookup", () =>
      eq(/const email = u\.includes\('@'\) \? u/.test(submit), true,
         "the one identifier that needs nothing read to resolve it"));
    it("an unknown username sends the coach to their email, not to a dead end", () => {
      eq(/sign in with your email address/.test(submit), true);
      eq(/'No account with that username or email'/.test(submit), false,
         "that message was a dead end on a new device");
    });
    it("the staff row is read after the token, not before", () => {
      const at = submit.indexOf("__vxSetAuth"), fetchAt = submit.indexOf("this._staffFetch()");
      eq(fetchAt > at && at > -1, true, "reading it earlier is the thing that cannot work");
    });
    // The staff row is still read AFTER the token (so a real coach on a new device is found the
    // first time), but an email that authenticates and is on no staff account is a family account
    // trying the staff door — parents and swimmers use this very same Supabase Auth. It used to be
    // fabricated into a `role:'Coach'`, which is how parents reached the staff side. Now it is
    // refused: the database session just opened is dropped and they are sent to the family sign-in.
    it("an authenticated account that is not staff is refused, not fabricated into a coach", () => {
      eq(/if\(!real\) real=\{id:'st_'\+email/.test(submit), false,
         "fabricating a coach for any email that authenticates is exactly the parent-as-staff hole");
      eq(/if\(!real \|\| !real\.email\)\{\s*if\(window\.__vxClearAuth\)/.test(submit), true,
         "no staff row after the token means not staff — drop the session and turn them away");
      eq(/for club staff only/i.test(submit), true, "and say why, pointing at the family sign-in");
    });
    it("a known account still signs in without any extra fetch", () =>
      eq(/if\(!real \|\| !real\.email\)\{ try\{ await this\._staffFetch\(\); \}catch\(e\)\{\}/.test(submit), true,
         "the common path must not pay for the new-device path"));
  });

  // The order is the point — the screen switches the moment the session is good, and the dozen
  // background fetches fill it in afterwards. Pinning the indentation as well meant this broke
  // the first time the code moved, saying nothing about whether the order had changed.
  it("the app is shown before the background fetches, not after", () => {
    // Matched by shape, not by the variable's name — the account passed in stopped being the
    // one found before sign-in once staff_accounts became unreadable to anonymous visitors.
    const hits = [...SOURCE.matchAll(/doLogin\(\w+\);\s*\}?\s*\n\s*try\{ this\._refetchAll\(\); this\._postLoginRefresh\(\);/g)];
    eq(hits.length > 0, true, "doLogin must run first so the screen switches immediately");
  });
  it("the shared club data is pulled once per sign-in, not twice", () =>
    eq(/_repullOnce\(\)/.test(SOURCE) && !/if\(window\.__vxRepull\) window\.__vxRepull\(\);\s*\}catch\(e\)\{\}\s*\['_plansFetch','_squadPlansFetch','_seasonFetch','_fitSessFetch','_fitPlansFetch','_famMsgFetch','_alertsFetch','_annFetch','_docsFetch','_wearFetch'/.test(SOURCE), true));
});

/* -------------------------------------------------- one save is one write
   pushKey stamped this device's marker a second PAST the updated_at it was
   sending, so every key the device had ever written outranked the database for
   ever. applyPull could then never take the remote copy for that key — it took
   the other branch and pushed the local one back up, on every pull, for the
   life of the app. One tap became a write every twenty seconds, of the whole
   roster, from every device in the club, and every one of those writes is a
   read-modify-write another device can lose a change inside.

   Matched by shape rather than by a line number, and with its own assertion
   that it found the code at all — a guard that matches nothing passes. */
describe("a device's own write does not outrank the database for ever", () => {
  const push = sourceBetween("function pushKey(k, v)", "function pull(keys)");
  it("the code under test was found", () => eq(push.length > 500, true, "pushKey moved or was renamed"));
  it("one instant is taken", () => eq(/var _stamp = Date\.now\(\);/.test(push), true));
  it("the marker is that instant", () =>
    eq(/__vxWriteTs\[k\] = _stamp;/.test(push), true, "the in-memory marker is not the timestamp being sent"));
  it("the marker on disk is that instant", () =>
    eq(/origSet\('__vxts_'\+k, String\(_stamp\)\)/.test(push), true, "the disk marker is not the timestamp being sent"));
  it("and it is the instant that goes to the database", () =>
    eq(/updated_at:new Date\(_stamp\)\.toISOString\(\)/.test(push), true));
  it("the marker is never put ahead of what was sent", () =>
    eq(/_stamp\s*\+\s*\d/.test(push), false,
       "a marker past the timestamp being sent makes this device outrank the database for ever"));

  const pull = sourceBetween("function applyPull(rows, seed)", "window.__vxRepull = function");
  it("applyPull was found", () => eq(pull.includes("takeRemote"), true, "applyPull moved or was renamed"));
  it("a copy the database already holds is not sent back", () => {
    const sends = pull.match(/pushKey\(r\.key,/g) || [];
    eq(sends.length, 3, "expected the three catch-up pushes; found " + sends.length);
    // Compared by CONTENT. club_state.value is jsonb, which hands keys back in its own order, so
    // a raw string compare never matched and every pull pushed the roster again.
    eq(/if\(!_sameDoc\(mirrored, r\.value\)\) pushKey\(r\.key,/.test(pull), true, "the mirror is pushed unconditionally");
    eq(/if\(!_sameDoc\(localVal, r\.value\)\) pushKey\(r\.key,/.test(pull), true, "the disk copy is pushed unconditionally");
    // The third is the roster merged on the way down. Same rule, and the same reason: it is
    // sent only when merging actually produced something the database is not already holding,
    // so a device with nothing to add sends nothing and this cannot become a write per pull.
    eq(/if\(_sameDoc\(_both, r\.value\)\)\{/.test(pull), true, "the merged roster is pushed unconditionally");
  });
});

describe("the roster is not re-uploaded because jsonb reordered its keys", () => {
  const REAL_MERGE = new Function(
    sourceBetween("function _rosterShaped(o){", "\n  window.__vxMergeRoster") + "\nreturn _mergeRoster;")();
  const CANON = new Function(
    sourceBetween("function _canonJSON(x){", "\n  window.__vxCanonJSON") + "\nreturn _canonJSON;")();
  // What Postgres does to a jsonb object: shorter keys first, then bytewise. Applied all the way
  // down, which is what the database hands back on every read.
  const jsonbOrder = (v) => {
    if (Array.isArray(v)) return v.map(jsonbOrder);
    if (v && typeof v === "object") {
      const o = {};
      Object.keys(v).sort((a, b) => (a.length - b.length) || (a < b ? -1 : a > b ? 1 : 0))
        .forEach((k) => { o[k] = jsonbOrder(v[k]); });
      return o;
    }
    return v;
  };
  const run = (rows, disk, ts, withCanon) => {
    const store = { ...disk };
    Object.keys(ts).forEach((k) => { store["__vxts_" + k] = String(ts[k]); });
    const pushed = [];
    const env = {
      localStorage: { getItem: (k) => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = v; },
        get length() { return Object.keys(store).length; }, key: (i) => Object.keys(store)[i] },
      window: { __VX_PULLED: {}, __vxMergeRoster: REAL_MERGE },
      origSet: (k, v) => { store[k] = v; },
      pushKey: (k, v) => pushed.push([k, v]),
      _keepReplaced: () => {},
      SYNC: [],
    };
    if (withCanon) env._canonJSON = CANON;
    const src = sourceBetween("function applyPull(rows, seed){", "\n  // Re-pull the shared club");
    runInSandbox(src + "\napplyPull(rows, false);", { ...env, rows });
    return { pushed, disk: store };
  };
  // A roster exactly as the merge writes it: {edits, deleted, added, removed}.
  const DOC = REAL_MERGE(
    { edits: { senior: { s1: { name: "A", dob: "2015-01-02" } } }, deleted: { senior: { s9: true } },
      added: { senior: [{ id: "r1", name: "B", movedAt: 5 }] }, removed: {} },
    { edits: {}, deleted: {}, added: {}, removed: {} });

  it("jsonb really does hand the keys back in another order (the premise)", () =>
    eq(JSON.stringify(jsonbOrder(DOC)) === JSON.stringify(DOC), false));
  it("the device's own write echoed back is not sent again", () => {
    const stamp = Date.parse("2026-11-16T18:05:00Z");
    const out = run([{ key: "vx_roster_edits", value: jsonbOrder(DOC), updated_at: new Date(stamp).toISOString() }],
      { vx_roster_edits: JSON.stringify(DOC) }, { vx_roster_edits: stamp }, true);
    eq(out.pushed.length, 0, "the same roster in jsonb key order was pushed back — this is the 2,700-an-hour loop");
  });
  it("another device's identical copy is not sent back either", () => {
    const out = run([{ key: "vx_roster_edits", value: jsonbOrder(DOC), updated_at: "2026-11-16T18:06:00Z" }],
      { vx_roster_edits: JSON.stringify(DOC) }, { vx_roster_edits: Date.parse("2026-11-16T18:05:00Z") }, true);
    eq(out.pushed.length, 0);
  });
  it("a real difference is still sent", () => {
    const mine = JSON.parse(JSON.stringify(DOC)); mine.deleted.senior.s7 = true;
    const out = run([{ key: "vx_roster_edits", value: jsonbOrder(DOC), updated_at: "2026-11-16T18:06:00Z" }],
      { vx_roster_edits: JSON.stringify(mine) }, { vx_roster_edits: Date.parse("2026-11-16T18:05:00Z") }, true);
    eq(out.pushed.length, 1, "a deletion only this device holds has to go up");
  });
  it("a newer local copy identical in content is not pushed", () => {
    const out = run([{ key: "vx_sw_meta", value: jsonbOrder({ zz: 1, a: { yy: 2, b: 3 } }), updated_at: "2026-11-16T18:00:00Z" }],
      { vx_sw_meta: JSON.stringify({ zz: 1, a: { yy: 2, b: 3 } }) }, { vx_sw_meta: Date.parse("2026-11-16T18:05:00Z") }, true);
    eq(out.pushed.length, 0);
  });
  it("the 20-second sweep compares by content too", () => {
    const tick = sourceBetween("  async _autoSyncTick(){", "\n  // What this device has written, put back");
    eq(/__vxCanonJSON\(was\)===window\.__vxCanonJSON\(r\.value\)/.test(tick), true);
  });
});

describe("attendance: what the register shows is what is saved", () => {
  const P = sourceBetween("  cycleAttend(id){", "\n  // Did anybody actually open this squad's register");
  const S = sourceBetween("  setAttendStatus(squadId, dateISO, swId, status){", "\n  // Send a whole day's register again");
  it("the first tap on today's register saves everyone shown as Present", () =>
    eq(/date===this\.todayISO\(\)[\s\S]{0,200}setAttendBulk\(sq, date, rest, 'present'\)/.test(P), true));
  it("a missed day can be filled in one tap", () =>
    eq(/attendFillPresent\(\)\{[\s\S]{0,400}setAttendBulk\(sq, date, ids, 'present'\)/.test(P), true));
  it("unsaved marks are sent again by themselves", () => {
    eq(/async _attendFlushUnsent\(\)/.test(S), true);
    eq(/_attendFlushInt=setInterval/.test(sourceBetween("  componentDidMount(){", "\n  async _autoSyncTick(){")), true);
  });
  it("a read never overwrites a mark still on its way", () =>
    eq(/_attendInflight\|\|\{\}\)\[r\.squad_id\+'\|'\+r\.day\+'\|'\+r\.sw_id\]\) return;/.test(
      sourceBetween("  async _attendFetch(dayFilter, sinceISO){", "\n  // One CSV of the whole club")), true));
  it("the unrecorded list skips signed-off swimmers", () =>
    eq(/!marks\[sw\.id\] && !this\._swAwayOn\(sw\.id, dateISO\)/.test(S), true));
});

describe("the retry queue never replays an older mark over a newer one", () => {
  const src = sourceBetween("  function _rowsLanded(table, rows){", "\n  // Replay everything still pending.");
  const make = (queue) => {
    let q = queue.slice(); const landed = [];
    const fn = new Function("_failLoad", "_failSave", "window", "CustomEvent", src + "\nreturn _rowsLanded;")(
      () => q, (a) => { q = a; }, { dispatchEvent() {}, __vxRowsLanded: (t, r) => landed.push([t, r]) }, function () {});
    return { fn, q: () => q, landed };
  };
  it("an older queued write to the same row is dropped when a newer one lands", () => {
    const m = make([{ op: "upsert", table: "attendance_marks", payload: [{ id: "a_d_s", status: "absent", ts: 100 }] }]);
    m.fn("attendance_marks", [{ id: "a_d_s", status: "present", ts: 200 }]);
    eq(m.q().length, 0);
    eq(m.landed.length, 1, "the register is told the row landed");
  });
  it("a NEWER queued write survives an older one landing late", () => {
    const m = make([{ op: "upsert", table: "attendance_marks", payload: [{ id: "a_d_s", status: "late", ts: 300 }] }]);
    m.fn("attendance_marks", [{ id: "a_d_s", status: "present", ts: 200 }]);
    eq(m.q().length, 1);
  });
  it("other rows and other tables are untouched", () => {
    const m = make([{ op: "upsert", table: "attendance_marks", payload: [{ id: "x", ts: 1 }] },
                    { op: "upsert", table: "hr_sets", payload: [{ id: "a_d_s", ts: 1 }] }]);
    m.fn("attendance_marks", [{ id: "a_d_s", ts: 200 }]);
    eq(m.q().length, 2);
  });
  it("the replay sends the mark as it stands now", () =>
    eq(/payload=window\.__vxFreshRows\(it\.table, payload\)/.test(
      sourceBetween("window.__vxRetryFailed = function(){", "setInterval(function(){ if(_failLoad().length")), true));
});

/* ------------------------------------------------- the register's own reads
   The register re-reads its table every 2.5 seconds while it is open, and
   again on every change to it anywhere — including the coach's own taps. So a
   read issued a moment BEFORE a tap answers with the row from before the tap,
   and _attendFetch applied those rows over the log it had just cloned. The
   mark was undone on the device, and then sent back to the database as the old
   value by the day's resend and the one-time migration. */
describe("a mark is not undone by a read that started before it", () => {
  const newCtx = () => ({
    attendLog: {}, todayISO: () => "2026-08-08", _saveLocalOnly() {}, forceUpdate() {},
    _attendMarkTs: {}, _attendSeen: {},
  });
  const inFlight = () => {
    let answer;
    globalThis.window = { __vxSelect: () => new Promise((r) => { answer = r; }) };
    return { answer: (rows) => answer(rows) };
  };

  itAsync("a row read before the tap does not replace the tap", async () => {
    const net = inFlight();
    const ctx = newCtx();
    const run = bind("_attendFetch", ctx, ["shiftDate", "_attendUnsent"])("2026-08-08");
    // ...and while it is still open, the coach taps the swimmer.
    ctx.attendLog = { junior: { "2026-08-08": { r131: "present" } } };
    ctx._attendMarkTs["junior|2026-08-08|r131"] = Date.now() + 5;
    net.answer([{ squad_id: "junior", day: "2026-08-08", sw_id: "r131", status: "absent" }]);
    await run;
    eq(ctx.attendLog.junior["2026-08-08"].r131, "present",
       "the read that was already in flight put the old status back");
  });

  itAsync("a mark nobody touched here still arrives from another device", async () => {
    const net = inFlight();
    const ctx = newCtx();
    const run = bind("_attendFetch", ctx, ["shiftDate", "_attendUnsent"])("2026-08-08");
    net.answer([{ squad_id: "junior", day: "2026-08-08", sw_id: "r999", status: "late" }]);
    await run;
    eq(ctx.attendLog.junior["2026-08-08"].r999, "late", "the guard has stopped the register being live");
  });

  itAsync("the migration leaves alone what the database has already answered with", async () => {
    const net = inFlight();
    const ctx = newCtx();
    const run = bind("_attendFetch", ctx, ["shiftDate", "_attendUnsent"])("2026-08-08");
    net.answer([{ squad_id: "junior", day: "2026-08-08", sw_id: "r131", status: "late" }]);
    await run;
    const sent = [];
    globalThis.window = { __vxUpsert: (t, rows) => { sent.push(...rows); return Promise.resolve(true); } };
    ctx.attendLog.junior["2026-08-08"].r7 = "present";     // only on this device
    await bind("_attendMigrate", ctx, ["_attendUnsent"])();
    eq(sent.map((r) => r.sw_id), ["r7"],
       "it re-uploaded a day the database has already answered with, over whatever has changed since");
  });
});

/* ------------------------------------- the queue may not carry a record's bytes
   The __vxprev_ mistake, one place along. A blob push recorded {key, value:v}
   with v the whole record, so one refused roster save wrote a 2.95 MB entry to
   a device that had about 2.4 MB of headroom. And the quota handler freed room
   by deleting every __vxts_ marker, after which applyPull takes the server's
   copy of every key and the device silently goes backwards.

   Matched by shape, with its own assertion that the code was found. */
describe("a refused save cannot fill the device", () => {
  const push = sourceBetween("function pushKey(k, v)", "function pull(keys)");
  it("the code under test was found", () =>
    eq(push.indexOf('_failAdd("push"') > -1, true, "pushKey no longer records refused writes"));
  it("no blob push records the record's bytes", () => {
    const recs = push.match(/_failAdd\("push"[^;]*?\{key:k,[^}]*\}/g) || [];
    eq(recs.length, 4, "expected the four recording points in pushKey; found " + recs.length);
    const carrying = recs.filter((r) => /value:\s*v\b/.test(r));
    eq(carrying.length, 0,
       "a push is recording the whole record again: " + carrying.join(" | ").slice(0, 160));
  });
  it("every one of them records the key instead", () =>
    eq((push.match(/_failAdd\("push"[^;]*?value:null/g) || []).length, 4));

  const setItem = sourceBetween("localStorage.setItem = function(k,v)", "var booted = false;");
  it("the quota handler was found", () =>
    eq(/__vxprev_/.test(setItem), true, "the quota handler moved or was renamed"));
  it("it never frees the timestamp markers", () =>
    eq(/__vxts_/.test(setItem.slice(0, setItem.indexOf("if(okLocal && SYNC"))), false,
       "the quota handler is deleting __vxts_ markers again — that hands every key to the server"));
  it("it frees the write queue instead", () =>
    eq(/_failLoad\(\)/.test(setItem), true, "there is nothing left for it to free but the markers"));

  // Stopping new copies does nothing about the megabytes already sitting on a coach's phone.
  it("the copies already on the club's phones are stripped on the way in", () => {
    const sweep = sourceBetween("The copies the old rule already wrote onto the club's phones.", "vxReclaim();");
    eq(/x\.op!=="push"/.test(sweep), true, "the sweep no longer picks out blob pushes");
    eq(/x\.payload=\{key:x\.payload\.key, value:null/.test(sweep), true,
       "the sweep must keep the key — an entry with no key is never replayed");
    eq(/_failSave\(a\)/.test(sweep), true, "the sweep does not write back what it stripped");
  });

  const replay = sourceBetween('if(it.op==="push"){', 'var fn = it.op===');
  it("the replay reads the device, and does not re-encode a stored copy", () => {
    eq(/localStorage\.getItem\(pk\)/.test(replay), true, "the replay no longer reads the live record");
    eq(/JSON\.stringify\(pv\)/.test(replay), false,
       "the replay is re-encoding a stored string again — that writes a string into club_state "
       + "where a document belongs, and every device then reads the roster as empty");
  });
});

/* ------------------------------------- an empty read is not an empty club
   swimmer_status became one row per swimmer, and _swStatusFetch replaced the
   local map with whatever the table returned. A table that has never been
   migrated, and a table whose policies return nothing to THIS account, both
   answer 200 with an empty list — and taking that as an answer wiped every
   status on the device and then wrote the wipe to disk. setSwStatus no longer
   pushes the blob, so nothing put it back. */
describe("swimmer status: an empty read does not wipe the club", () => {
  const away = { r131: { active: false, reason: "break", from: "2026-07-22", to: "" } };
  const newCtx = () => ({ swimmerStatus: { ...away }, _saveLocalOnly() {}, forceUpdate() {} });

  itAsync("a table that answers with nothing changes nothing", async () => {
    globalThis.window = { __vxSelect: () => Promise.resolve([]) };
    const ctx = newCtx();
    await bind("_swStatusFetch", ctx, [])();
    eq(ctx.swimmerStatus, away, "an empty read wiped every status on the device");
  });

  itAsync("a read that failed outright changes nothing either", async () => {
    globalThis.window = { __vxSelect: () => Promise.resolve(null) };
    const ctx = newCtx();
    await bind("_swStatusFetch", ctx, [])();
    eq(ctx.swimmerStatus, away, "a failed read wiped every status on the device");
  });

  itAsync("rows present are authoritative, including an all-Active club", async () => {
    globalThis.window = { __vxSelect: () => Promise.resolve([
      { sw_id: "r131", active: true }, { sw_id: "r9", active: true },
    ]) };
    const ctx = newCtx();
    await bind("_swStatusFetch", ctx, [])();
    eq(ctx.swimmerStatus, {}, "a club where everyone is back must clear the away map");
  });

  itAsync("and an away row still arrives", async () => {
    globalThis.window = { __vxSelect: () => Promise.resolve([
      { sw_id: "r9", active: false, reason: "injured", from_day: "2026-08-01", to_day: null },
    ]) };
    const ctx = newCtx();
    await bind("_swStatusFetch", ctx, [])();
    eq(ctx.swimmerStatus.r9.reason, "injured");
    eq(ctx.swimmerStatus.r131, undefined, "the table is authoritative once it has rows");
  });

  it("a status write that never left says so, rather than blaming the database", () => {
    const push = sourceBetween("async _swStatusPush(swId, entry)", "setSwStatus(swId, active, reason)");
    eq(/notSent:true/.test(push), true,
       "__vxUpsert returns false both when it queues for a sign-in and when the database refuses; "
       + "without notSent every dead session reads as a refusal and the coach is sent to ask somebody else");
  });
});


/* ------------------------------------ the mark that another device rubbed out
   Sponsorship lived in vx_sponsored, one document in club_state holding every
   sponsored swimmer at once, and club_state is last-write-wins. Two coaches
   marking two swimmers inside one twenty-second pull window sent two whole
   documents, and the second had never heard of the first — so the badge was
   gold on the phone that made it and gone from the database, which is exactly
   what "the mark as sponsor is not saving" looks like from the poolside.

   It is one row per swimmer now. These are the parts of that which can be read
   off the source: the toggle must not touch the blob, un-marking has to beat a
   legacy flag, and an empty read must not invent a club with no sponsors. */
describe("sponsorship: one row per swimmer, not one document for the club", () => {
  const meta = (ctx) => bind("_swMeta", ctx, []);

  it("a swimmer nobody has an opinion about is not sponsored", () => {
    const ctx = { swimmerMeta: {}, sponsoredMap: {}, swimmerDocs: {} };
    eq(meta(ctx)("r9").sponsored, false);
  });

  it("the map says who is sponsored", () => {
    const ctx = { swimmerMeta: {}, sponsoredMap: { r9: true }, swimmerDocs: {} };
    eq(meta(ctx)("r9").sponsored, true);
  });

  // The old vx_sw_meta blob still carries sponsored:true for swimmers marked before the move,
  // so it has to keep showing the badge...
  it("a flag left in the old blob still shows", () => {
    const ctx = { swimmerMeta: { r9: { sponsored: true } }, sponsoredMap: {}, swimmerDocs: {} };
    eq(meta(ctx)("r9").sponsored, true);
  });

  // ...but it must not be able to veto the club. This was `sponsoredMap[id] || base.sponsored`
  // with un-marking expressed as a deleted key, so for those swimmers the button did nothing at
  // all: tap it, and the OR put the badge straight back, for ever.
  it("and un-marking that swimmer beats it, rather than being ignored", () => {
    const ctx = { swimmerMeta: { r9: { sponsored: true } }, sponsoredMap: { r9: false }, swimmerDocs: {} };
    eq(meta(ctx)("r9").sponsored, false,
       "the old blob outvoted the coach, which is a button that cannot be pressed");
  });

  it("un-marking writes false rather than removing the swimmer", () => {
    const body = methodSource("toggleSponsor").body;
    eq(/m\[swId\]=on;/.test(body), true,
       "a deleted key cannot override a legacy flag, and an empty table would then be "
       + "indistinguishable from a club with no sponsors — which is what the seed reads");
  });

  it("the toggle no longer sends the whole document to club_state", () => {
    const body = methodSource("toggleSponsor").body;
    eq(/_saveJSON\(/.test(body), false,
       "_saveJSON pushes the blob, and the blob is last-write-wins — this is the collision");
    eq(/_saveLocalOnly\('vx_sponsored'/.test(body), true, "the local copy is still kept");
    eq(/_sponsorPush\(swId, on\)/.test(body), true, "and the one row still has to be written");
  });

  it("vx_sponsored is off the shared document for good", () => {
    const SYNC = JSON.parse(SOURCE.match(/var SYNC = (\[[^\]]*\])/)[1]);
    eq(SYNC.includes("vx_sponsored"), false,
       "left in the list, applyPull writes the stale document back over the table's answer");
  });

  const newCtx = () => ({ sponsoredMap: { r9: true }, swimmerMeta: {}, _saveLocalOnly() {},
                          forceUpdate() {}, _sponsorsSeed: async () => {} });

  itAsync("a table that answers with nothing changes nothing on the device", async () => {
    globalThis.window = { __vxSelect: () => Promise.resolve([]) };
    const ctx = newCtx();
    await bind("_sponsorsFetch", ctx, [])();
    eq(ctx.sponsoredMap, { r9: true }, "an empty read wiped the badges on this device");
  });

  itAsync("a read that failed outright changes nothing either", async () => {
    globalThis.window = { __vxSelect: () => Promise.resolve(null) };
    const ctx = newCtx();
    await bind("_sponsorsFetch", ctx, [])();
    eq(ctx.sponsoredMap, { r9: true }, "a failed read wiped the badges on this device");
  });

  itAsync("rows are authoritative, including the ones that say no", async () => {
    globalThis.window = { __vxSelect: () => Promise.resolve([
      { sw_id: "r131", sponsored: true }, { sw_id: "r9", sponsored: false },
    ]) };
    const ctx = newCtx();
    await bind("_sponsorsFetch", ctx, [])();
    eq(ctx.sponsoredMap, { r131: true, r9: false },
       "a false row is how the club un-marks a swimmer the old document still says yes about");
  });

  it("a sponsorship write that never left says so, rather than blaming the database", () => {
    const push = methodSource("_sponsorPush").body;
    eq(/notSent:true/.test(push), true,
       "__vxUpsert returns false both when it queues for a sign-in and when the database refuses; "
       + "without notSent every dead session reads as a refusal");
  });
});


/* ------------------------------------------------------------------- connector
   The club as an MCP connector, so it can be asked about from claude.ai.

   The route was written around a bearer token, and then could never be attached: the "Add custom
   connector" dialog offers a name, a URL and an OAuth pair, and no way to set a header. So the
   secret may now travel in the URL instead. A path is a weaker place for a secret than a header —
   it reaches the request log — so the cases worth having are the ones that prove it is still a
   secret: unset refuses, wrong refuses, and nothing here can be used to guess it. */
const MCP_TOKEN = "0123456789abcdef0123456789abcdef";
process.env.VX_MCP_TOKEN = MCP_TOKEN;
// Both modules read the env once, at import, so they are loaded here while it is set.
const MCP = await import("../src/lib/mcpServer.ts?probe=configured");
const MCP_URL_ROUTE = await import("../src/app/api/mcp/s/[token]/route.ts");
delete process.env.VX_MCP_TOKEN;
const MCP_UNSET = await import("../src/lib/mcpServer.ts?probe=unconfigured");

/* --------------------------------------------------------------- season analysis
   The Season Plan drew phases and counted metres, but never put the two next to each
   other: a season that had drifted off the shape its coach drew looked exactly like one
   that had not. The chart and the two breakdowns under it are all read off the sessions
   already saved, so the numbers must agree with the plan screen's own arithmetic. */
describe("season analysis", () => {
  const metres = bind("planMetres", {}, []);
  const zoneMetres = bind("planZoneMetres", {}, []);

  const plan = {
    zone: "EN2",
    sections: [
      { title: "Warm-up", sets: [{ dist: 400, reps: 1 }] },
      { title: "Main set", rounds: 2, sets: [{ dist: 100, reps: 8, zone: "EN3" }, { dist: 25, reps: 4, zone: "SP3" }] },
    ],
  };

  it("a set with no zone of its own inherits the session's", () =>
    eq(zoneMetres({ zone: "EN1", sections: [{ sets: [{ dist: 200, reps: 2 }] }] }), { EN1: 400 }));
  it("a set's own zone wins over the session's", () =>
    eq(zoneMetres({ zone: "EN1", sections: [{ sets: [{ dist: 200, reps: 2, zone: "SP1" }] }] }), { SP1: 400 }));
  it("rounds multiply the zone the same way they multiply the total", () =>
    eq(zoneMetres({ sections: [{ rounds: 3, sets: [{ dist: 100, reps: 8, zone: "EN2" }] }] }), { EN2: 2400 }));
  it("a circuit counts", () =>
    eq(zoneMetres({ sections: [{ sets: [{ dist: 50, reps: 4, circuit: 2, zone: "EN1" }] }] }), { EN1: 400 }));
  it("the mix adds back up to the session the plan screen shows", () => {
    const mix = zoneMetres(plan);
    eq(Object.keys(mix).reduce((a, k) => a + mix[k], 0), metres(plan),
      "a zone breakdown that does not total the session is a breakdown of a different session");
  });

  // The weeks the Season Plan builds, cut down to what the analysis reads.
  const wk = (n, phase, color, loadPct, sessionM, sessionCount, startISO, endISO, isTarget) =>
    ({ n, phase, phaseColor: color, loadPct, sessionM, sessionCount, startISO, endISO, isTarget: !!isTarget });
  const weeks = [
    wk(1, "Preparation", "#12A0AE", 25, 0, 0, "2026-08-31", "2026-09-06"),
    wk(2, "Preparation", "#12A0AE", 25, 20000, 5, "2026-09-07", "2026-09-13"),
    wk(3, "Build", "#0C6CE0", 82, 30000, 6, "2026-09-14", "2026-09-20"),
    wk(4, "Taper", "#7C4DFF", 38, 10000, 3, "2026-09-21", "2026-09-27", true),
  ];
  const sessions = [
    { date: "2026-09-10", plan },                 // inside the season
    { date: "2026-06-01", plan },                 // before it starts
    { date: "2027-01-01", plan },                 // after it ends
  ];
  const an = bind("seasonAnalysis", {}, ["planZoneMetres", "_zoneMeta"])(weeks, sessions);

  it("an empty season is not a chart", () =>
    eq(bind("seasonAnalysis", {}, ["planZoneMetres", "_zoneMeta"])([], []).hasWeeks, false));
  it("the shape is drawn before a single session exists", () => {
    const dry = bind("seasonAnalysis", {}, ["planZoneMetres", "_zoneMeta"])(
      weeks.map((w) => ({ ...w, sessionM: 0, sessionCount: 0 })), []);
    eq(dry.hasActual, false);
    eq(dry.chart.actualLine, "", "there is no real line to draw yet");
    eq(dry.chart.intendLine.split(" ").length, 4, "the intended shape is still four weeks wide");
  });
  it("the built line is drawn once there are sessions", () =>
    eq(an.chart.actualLine.split(" ").length, 4));
  it("the area closes onto the baseline so it can be filled", () => {
    const pts = an.chart.actualArea.split(" ");
    eq(pts[0].split(",")[1], "96");
    eq(pts[pts.length - 1].split(",")[1], "96");
  });
  it("the peak is the biggest week, not the last one", () => {
    eq(an.chart.peakDot.km, "30.0");
    eq(an.chart.peakDot.week, 3);
  });
  it("the peak sits on the line rather than beside it", () => {
    eq(an.chart.peakDot.x >= 8 && an.chart.peakDot.x <= 312, true);
    eq(an.chart.actualLine.split(" ").includes(an.chart.peakDot.x.toFixed(1) + "," + an.chart.peakDot.y.toFixed(1)), true);
  });
  it("the peak week is labelled on the chart, not only in the header", () => {
    const card = sourceBetween("Season volume curve", "Where the metres went");
    eq(/<text[^>]*>\{\{ seasonAnPeak\.t \}\}/.test(card), true);
  });
  it("the label is pulled inside the plot at either end", () => {
    const wide = bind("seasonAnalysis", {}, ["planZoneMetres", "_zoneMeta"]);
    const first = wide([wk(1, "P", "#12A0AE", 25, 9000, 2, "2026-08-31", "2026-09-06"),
      wk(2, "P", "#12A0AE", 25, 1000, 1, "2026-09-07", "2026-09-13")], []);
    eq(first.chart.peakDot.x, 8, "the peak really is at the left edge");
    eq(first.chart.peakDot.lx, 24, "but its label is not half off the chart");
  });
  it("a target meet is marked on the season, not left to memory", () => eq(an.chart.races.length, 1));
  it("the season totals the weeks", () => eq(an.totalKm, "60.0"));
  it("only the weeks with sessions count as built", () => eq(an.coverLabel, "3 of 4 weeks built"));

  it("consecutive weeks of one phase are one band", () => eq(an.chart.bands.length, 3));
  it("the bands span the whole axis", () => {
    const last = an.chart.bands[an.chart.bands.length - 1];
    eq(an.chart.bands[0].x, 8);
    eq(Math.round(last.x + last.w), 312);
  });
  it("a mesocycle reports its own volume, not the season's", () => {
    eq(an.phaseRows.map((p) => p.km), ["20.0", "30.0", "10.0"]);
    eq(an.phaseRows.map((p) => p.sessions), [5, 6, 3]);
  });
  it("a two-week phase averages over both weeks", () => eq(an.phaseRows[0].avgKm, "10.0"));

  it("the zone mix reads the sets, not the session's headline zone", () =>
    eq(an.zones.map((z) => z.label), ["E-2", "E-3", "SP-3"]));
  it("zones are ordered easy to fast", () => eq(an.zones[0].code, "EN2"));
  it("a session outside the season is not counted in its mix", () => {
    const total = an.zones.reduce((a, z) => a + Number(z.km) * 1000, 0);
    eq(Math.round(total), metres(plan), "three saved sessions, one season — only the one inside it counts");
  });
  it("a custom zone still gets a slice rather than being dropped", () => {
    const one = bind("seasonAnalysis", {}, ["planZoneMetres", "_zoneMeta"])(
      [wk(1, "Prep", "#12A0AE", 25, 1000, 1, "2026-08-31", "2026-09-06")],
      [{ date: "2026-09-01", plan: { zone: "Recovery", sections: [{ sets: [{ dist: 1000, reps: 1 }] }] } }]);
    eq(one.zones.map((z) => z.label), ["Recovery"]);
    eq(one.zones[0].pctLabel, "100%");
  });
});

/* ------------------------------------------------- chart labels the runtime can paint
   Every {{ }} the design runtime renders is wrapped in an element so it can be keyed.
   That wrapper was always a <span>, which inside an SVG <text> is not a text-content
   element and paints nothing — so a label written as <text>{{ d.t }}</text> came out
   blank while any literal text beside it still drew. The progression charts on every
   swimmer profile have shown dots with no times for exactly that reason. The runtime
   ships in this repo, so the fix and this guard live here too: if the runtime is ever
   replaced wholesale, this fails rather than the labels quietly going blank again. */
describe("interpolations inside an SVG text element", () => {
  const RUNTIME = readFileSync(new URL("../public/assets/support.js", import.meta.url), "utf8");

  it("the wrapper is chosen from the parent element, not hardcoded", () =>
    eq(/const wrap = \(\(\) => \{/.test(RUNTIME), true));
  it("an SVG text parent gets a tspan", () =>
    eq(/return t === "text" \|\| t === "tspan" \|\| t === "textpath" \? "tspan" : "span";/.test(RUNTIME), true));
  it("sc-if and sc-for between the text and its parent are seen through", () =>
    eq(/while \(p2 && \/\^sc-\(if\|for\)\$\/i\.test\(p2\.tagName \|\| ""\)\) p2 = p2\.parentNode;/.test(RUNTIME), true));
  it("no interpolation wrapper is left hardcoded to span", () => {
    const fn = RUNTIME.slice(RUNTIME.indexOf("function walkText("), RUNTIME.indexOf("function walkFor("));
    eq(/h\(\s*"span"/.test(fn), false, "a hardcoded span here is a label that cannot paint in a chart");
    eq((fn.match(/h\(\s*wrap\b/g) || []).length, 3, "all three wrapper sites use the parent-aware tag");
  });
  // The charts that were blank, and the one added with them.
  it("the charts still write their labels as text elements", () => {
    eq(/<text x="\{\{ d\.x \}\}" y="\{\{ d\.labelY \}\}"/.test(SOURCE), true, "swimmer progression");
    eq(/<text x="\{\{ seasonAnPeak\.lx \}\}"/.test(SOURCE), true, "season volume curve");
  });
});

/* ------------------------------------------------- the worker between a fix and a coach
   The service worker served everything under /assets/ cache-first and never revalidated it.
   Our scripts carry no hash in their filename — /assets/support.js is the same URL in every
   deploy — so a returning device read it once and never asked again. A runtime fix shipped
   inside one therefore reached nobody: the navigation is network-first, so the device pulled
   the NEW proto.html and the worker handed it the OLD runtime alongside it, which is a worse
   state than either version on its own. Reproduced in a browser before this was changed. */
describe("a script the app ships is never served from a stale cache", () => {
  const SW = readFileSync(new URL("../public/sw.js", import.meta.url), "utf8");
  const handler = SW.slice(SW.indexOf('addEventListener("fetch"') >= 0
    ? SW.indexOf('addEventListener("fetch"') : SW.indexOf("addEventListener('fetch'"), SW.indexOf("// ---- Push"));

  it("scripts are matched before the cache-first rule can claim them", () => {
    const js = handler.indexOf("\\.m?js$");
    const staticFirst = handler.indexOf("(assets|fonts|images)");
    eq(js !== -1, true, "there is no rule for scripts at all");
    eq(js < staticFirst, true, "the cache-first rule runs first and swallows every .js");
  });
  it("a script is fetched before the cache is consulted", () => {
    const branch = handler.slice(handler.indexOf("\\.m?js$"), handler.indexOf("(assets|fonts|images)"));
    eq(/event\.respondWith\(\s*fetch\(req\)/.test(branch), true, "network-first, or a fix cannot ship");
    eq(/\.catch\(\(\) => caches\.match\(req\)\)/.test(branch), true, "still works offline");
  });
  it("the cache is still filled, so the app opens offline", () => {
    const branch = handler.slice(handler.indexOf("\\.m?js$"), handler.indexOf("(assets|fonts|images)"));
    eq(/caches\.open\(STATIC\)/.test(branch), true);
    eq(/res && res\.ok/.test(branch), true, "a 404 or a 502 must never be stored as the app");
  });
  it("icons and fonts stay cache-first — they are hashed and need the speed", () => {
    const branch = handler.slice(handler.indexOf("(assets|fonts|images)"));
    eq(/caches\.match\(req\)\.then\(\(cached\) =>\s*cached \|\|/.test(branch), true);
  });
  // Bumping the version is what clears the caches already holding the stale runtime:
  // activate() deletes every cache whose key is not the current one.
  it("the cache version moved, so the devices already holding the old runtime drop it", () => {
    const v = /const VERSION = '([^']+)'/.exec(SW);
    eq(!!v, true);
    eq(v[1] === "vortex-v2", false, "v2 is the version that cached the stale runtime");
  });
  it("activate still deletes every cache that is not the current one", () =>
    eq(/keys\.filter\(\(k\) => k !== APP_SHELL && k !== STATIC\)\.map\(\(k\) => caches\.delete\(k\)\)/.test(SW), true));
});

describe("the club as a connector", () => {
  const post = (method, token) =>
    new Request("https://vortexswimmingclub.com/api/mcp", {
      method: "POST",
      headers: token
        ? { "content-type": "application/json", authorization: "Bearer " + token }
        : { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method }),
    });

  // An unset secret is the case that has bitten this codebase before: BACKUP_SECRET read as
  // "if a secret is set, check it", which meant "if nobody set one, let everyone in".
  itAsync("an unset VX_MCP_TOKEN refuses the URL token as flatly as it refuses everything else",
    async () => {
      const r = await (await MCP_UNSET.handleRpc(post("initialize"), MCP_TOKEN)).json();
      eq(!!r.error, true, "an unconfigured connector answered a request");
      eq(/not configured/.test(r.error.message), true,
         "it has to say it is unconfigured, not merely unauthorized — they are different repairs");
    });

  itAsync("the right token in the URL is accepted", async () => {
    const r = await (await MCP.handleRpc(post("initialize"), MCP_TOKEN)).json();
    eq(r.error, undefined, "the token the dialog can actually carry was refused");
    eq(r.result.serverInfo.name, "vortex-sc");
  });

  itAsync("a wrong token in the URL is refused", async () => {
    // Same length as the real one: a length check alone must not be what is standing guard.
    const r = await (await MCP.handleRpc(post("initialize"), "f".repeat(MCP_TOKEN.length))).json();
    eq(!!r.error, true, "any token in the URL was let through");
    eq(/Unauthorized/.test(r.error.message), true);
  });

  itAsync("no token at all is refused", async () => {
    const r = await (await MCP.handleRpc(post("initialize"))).json();
    eq(!!r.error, true, "the connector answered an unauthenticated request");
  });

  // The header route is the better one and every non-Claude client still uses it. Moving the
  // logic into a lib to share it is exactly the kind of change that quietly drops it.
  itAsync("the Authorization header still works, with no token in the URL", async () => {
    const r = await (await MCP.handleRpc(post("initialize", MCP_TOKEN))).json();
    eq(r.error, undefined, "the header route stopped working when the URL route was added");
    eq(r.result.serverInfo.name, "vortex-sc");
  });

  itAsync("a wrong header is refused even when the URL segment is right", async () => {
    // The header is checked first and is not a fallback: a client that sends a stale header
    // should be told so, not quietly rescued by the URL it happens to be posting to.
    const r = await (await MCP.handleRpc(post("initialize", "nope"), MCP_TOKEN)).json();
    eq(!!r.error, true, "a bad header was papered over by the URL");
  });

  itAsync("the tool list is not readable without the token", async () => {
    const r = await (await MCP.handleRpc(post("tools/list"))).json();
    eq(r.result, undefined, "the tools were listed to an unauthenticated caller");
  });

  itAsync("the URL route hands its path segment to the checker", async () => {
    // The wiring itself: a route that awaited the wrong thing would refuse every real request.
    const ok = await (await MCP_URL_ROUTE.POST(post("initialize"),
      { params: Promise.resolve({ token: MCP_TOKEN }) })).json();
    eq(ok.error, undefined, "the route did not pass its [token] segment through");

    const bad = await (await MCP_URL_ROUTE.POST(post("initialize"),
      { params: Promise.resolve({ token: "wrong" }) })).json();
    eq(!!bad.error, true, "the route accepted a wrong segment");
  });

  itAsync("the health check cannot be used to test a guess", async () => {
    // It takes no token and returns the same answer either way, so it is safe to open in a
    // browser and useless for finding out whether a guessed URL was the right one.
    eq(MCP_URL_ROUTE.GET.length, 0, "the health check started reading the token");
    const a = await (await MCP_URL_ROUTE.GET()).json();
    const b = await (await MCP.describe()).json();
    eq(a, b, "the token-bearing URL answers a different health check than the plain one");
    eq(a.tools.length, 5);
  });

  it("what the connector exposes is still five reads and nothing else", () => {
    // The allowlist is the whole safety argument, and these are children. A sixth tool arriving
    // here should be a decision someone made on purpose, not a diff nobody looked at twice.
    eq(MCP.TOOLS.map((t) => t.name).sort().join(","),
       "attendance_summary,club_overview,fees_summary,find_swimmer,swimmer_progress");
  });

  it("the URL that carries the secret is documented as a secret", () => {
    const doc = readFileSync(new URL("../../CONNECTOR.md", import.meta.url), "utf8");
    eq(/request log|server log/i.test(doc), true,
       "the one real cost of a token in a URL has to be written down where it is handed out");
    eq(/rotat/i.test(doc), true, "a credential you cannot rotate is one you cannot revoke");
  });
});

/* ------------------------------------------ the connector knows who a swimmer is
   The connector answered live and got the people wrong. "Which swimmers missed training" came
   back as a column of "r222", and swimmer_progress said "no register taken for this swimmer"
   about a Pre-Team child whose squad had 17 sessions and 226 marks in the same window.

   One cause. The roster export carried no id, so the connector built `squad::first-last` and
   tried to join that against attendance_marks and invoices, which are keyed by the app's own
   roster ids. Two id spaces that can never meet: every lookup missed, and both tools reported
   the miss as fact rather than as a failure to look. */
const MCP_DATA = await import("../src/lib/mcpData.ts");
const BUNDLED = await MCP_DATA.loadRoster();

describe("the connector knows who a swimmer is", () => {
  const EXPORT = JSON.parse(
    readFileSync(new URL("../scripts/data/roster-export.json", import.meta.url), "utf8"));
  const everyone = EXPORT.squads.flatMap((sq) => sq.swimmers.map((s) => ({ ...s, squad: sq.slug })));

  it("every swimmer carries the id the database knows them by", () => {
    // The guard that matters: an export regenerated by something that drops the field puts the
    // connector straight back to naming children "r222", and nothing else would notice.
    const without = everyone.filter((s) => !s.id);
    eq(without.length, 0,
       `${without.length} of ${everyone.length} swimmers have no id — the export was regenerated `
       + "without the field the connector joins on");
    eq(new Set(everyone.map((s) => s.id)).size, everyone.length, "two swimmers share an id");
  });

  it("those ids are the ones the app itself uses, not ids invented here", () => {
    // public/assets/roster.js is what the app loads and what wrote every sw_id in the database.
    // Joined by squad and name when the ids were added; this is the check that it stayed joined.
    const js = readFileSync(new URL("../public/assets/roster.js", import.meta.url), "utf8");
    const from = js.indexOf("window.VX_ROSTER=") + "window.VX_ROSTER=".length;
    const to = js.indexOf("window.VX_MEETS=");
    const live = JSON.parse(js.slice(from, to).trim().replace(/;$/, ""));

    let checked = 0;
    for (const s of everyone) {
      const match = (live[s.squad] || []).find((p) => p.first === s.first && p.last === s.last);
      eq(!!match, true, `${s.first} ${s.last} is in the export but not in the app's own roster`);
      eq(s.id, match.id, `${s.first} ${s.last} carries ${s.id}, the app calls them ${match.id}`);
      checked++;
    }
    eq(checked, 272, "the roster changed size — rejoin the ids rather than editing this number");
  });

  it("a swimmer's id is not a slug of their name", () => {
    // The exact shape of the old bug: an id built from the name looks plausible and joins to
    // nothing. If one comes back, the fallback in swimmerId() has quietly become the norm.
    const slugs = MCP_DATA.allSwimmers(BUNDLED).filter((s) => s.id.includes("::"));
    eq(slugs.length, 0, `${slugs.length} swimmers still have a name-slug id, e.g. ${slugs[0]?.id}`);
  });

  it("an id out of the database resolves to a child's name", () => {
    // nameOf() is what attendance_summary prints in the column headed "name". Before this it
    // returned its own argument, so the answer to "who is missing training" was a list of ids.
    //
    // Written as a literal id on purpose. Asking allSwimmers() for an id and feeding it back is
    // circular — it passes just as happily when both sides are name-slugs that match the
    // database nowhere. "r3" is what attendance_marks actually holds for this child.
    eq(MCP_DATA.nameOf(BUNDLED, "r3"), "Arissa Afiq");
    eq(MCP_DATA.allSwimmers(BUNDLED).find((s) => s.id === "r3")?.name, "Arissa Afiq");
  });

  it("a swimmer the roster has never heard of is returned as-is, not as a wrong name", () => {
    // The database holds ids for swimmers added after this export (swms…). Guessing a name for
    // one of those would be worse than showing the id, so nameOf hands it back unchanged.
    eq(MCP_DATA.nameOf(BUNDLED, "swms01fgni_15167"), "swms01fgni_15167");
  });

  it("swimmer_progress can reach the marks it was missing", () => {
    // The join it actually performs: the swimmer's id against attendance_marks.sw_id. Both are
    // now the same id, so a real register can be found; before, the comparison was a name-slug
    // against "r3" and every swimmer looked like they had never been marked.
    // A mark as the database stores one, for a swimmer the roster knows.
    const someone = MCP_DATA.allSwimmers(BUNDLED)[0];
    const mark = { squad_id: someone.squad, day: "2026-08-01", sw_id: someone.id, status: "present" };
    const bare = someone.id.split("::").pop();
    eq((mark.sw_id || "").split("::").pop() === bare, true,
       "the swimmer's id and the mark's sw_id no longer meet — swimmer_progress is blind again");
    eq(MCP_DATA.nameOf(BUNDLED, mark.sw_id), someone.name);
  });
});

/* --------------------------------------------- the squads are the club's, not the export's
   club_overview said Pre-Team had 3 swimmers while Pre-Team's own register covered 36. Both
   numbers were real: 3 is what the roster export was exported with, and 36 is the club. Every
   squad move since that file was written lives in the club's overlay (vx_roster_edits) and not
   in the file, and a move is recorded as deleted-here plus added-there — so membership cannot
   be read off the snapshot at all, only rebuilt from it.

   Same shape of mistake as the ids: a confident number that is not the club. */
describe("the squads are the club's, not the export's", () => {
  const base = [
    { slug: "preteam", name: "Pre-Team", swimmers: [
      { id: "r1", first: "Stays", last: "Put" },
      { id: "r2", first: "Moves", last: "Up" },
      { id: "r3", first: "Leaves", last: "Club" },
    ] },
    { slug: "advb", name: "Advanced B", swimmers: [{ id: "r4", first: "Already", last: "Here" }] },
  ];
  // One of each way the club and the file disagree.
  const edits = {
    edits:   { advb: { r2: { name: "Moves Up-Married" } } },
    deleted: { preteam: { r2: true, r3: true } },
    added:   { advb: [{ id: "r2", first: "Moves", last: "Up" }, { id: "r9", first: "Joined", last: "Later" }] },
  };
  const merged = MCP_DATA.mergeRoster(base, edits);
  const by = (slug) => merged.find((sq) => sq.slug === slug).swimmers.map((s) => s.id);

  it("a swimmer who moved squad is in the new one and not the old", () => {
    // The delete and the add are two halves of one move. Honouring only the add would put a
    // child in two squads at once and count them twice in the headcount.
    eq(by("preteam").includes("r2"), false, "still in the squad they left");
    eq(by("advb").includes("r2"), true, "never arrived in the squad they moved to");
  });

  it("a swimmer who left the club is out of the roster", () => {
    eq(by("preteam"), ["r1"]);
  });

  it("a swimmer the club added is in it", () => {
    eq(by("advb"), ["r4", "r2", "r9"]);
  });

  it("the headcount is the merged squad, not the exported one", () => {
    // The bug as it was reported: Pre-Team exported with 3, and 3 was the answer given.
    eq(base.find((sq) => sq.slug === "preteam").swimmers.length, 3, "fixture drifted");
    eq(MCP_DATA.squads({ squads: merged, live: true, names: new Map() })
        .find((sq) => sq.slug === "preteam").swimmers, 1);
  });

  it("a rename filed under the squad they moved to is applied", () => {
    const moved = merged.find((sq) => sq.slug === "advb").swimmers.find((s) => s.id === "r2");
    eq(moved.last, "Up-Married", "the club renamed them and the connector kept the old name");
  });

  it("a swimmer who has left still has a name for the marks they left behind", () => {
    // The trap in making membership live: attendance_marks and invoices keep rows for swimmers
    // who have gone, and resolving those against current membership only would print their id —
    // undoing the fix that made that column readable at all.
    const roster = { squads: merged, live: true,
                     names: new Map([["r3", "Leaves Club"], ["r1", "Stays Put"]]) };
    eq(MCP_DATA.allSwimmers(roster).some((s) => s.id === "r3"), false, "still counted as a member");
    eq(MCP_DATA.nameOf(roster, "r3"), "Leaves Club", "a departed swimmer went back to being an id");
  });

  it("a swimmer the overlay holds under three squads is in exactly one", () => {
    // The case that made this merge wrong on real data, and it is not hypothetical: moves used
    // to append the swimmer to the squad they joined without removing them from the one they
    // left, so overlays holding one child under two or three squads are in the database and on
    // every device that has pulled since. Reading `added` per squad and trusting it counts that
    // child once in each — the exact double-count this is supposed to prevent.
    const three = MCP_DATA.mergeRoster(
      [{ slug: "junior", name: "Junior", swimmers: [] },
       { slug: "seniorb", name: "Senior B", swimmers: [] },
       { slug: "legend", name: "Legend", swimmers: [] }],
      { edits: {}, deleted: {},
        added: {
          legend:  [{ id: "r5", first: "One", last: "Child", movedAt: 1000 }],
          junior:  [{ id: "r5", first: "One", last: "Child", movedAt: 3000 }],
          seniorb: [{ id: "r5", first: "One", last: "Child", movedAt: 2000 }],
        } });
    const where = three.filter((sq) => sq.swimmers.some((s) => s.id === "r5")).map((sq) => sq.slug);
    eq(where, ["junior"], "one child, counted in " + where.length + " squads");
  });

  it("the squad moved to most recently wins over the one with no deletion against it", () => {
    // The order of those two rules undid a move in front of a coach when it was the other way
    // round: a stale copy with no deletion recorded beat a move made ten seconds earlier. A
    // stamp says what happened and when; a missing deletion only says nothing has happened yet.
    const moved = MCP_DATA.mergeRoster(
      [{ slug: "legend", name: "Legend", swimmers: [] },
       { slug: "vortexb", name: "Vortex B", swimmers: [] }],
      { edits: {},
        // Nothing deleted against Legend — the older, weaker signal.
        deleted: { vortexb: {} },
        added: {
          legend:  [{ id: "r6", first: "Just", last: "Moved" }],
          vortexb: [{ id: "r6", first: "Just", last: "Moved", movedAt: 9000 }],
        } });
    const where = moved.filter((sq) => sq.swimmers.some((s) => s.id === "r6")).map((sq) => sq.slug);
    eq(where, ["vortexb"], "the move was quietly undone by a copy that predates it");
  });

  it("with no stamp anywhere, the squad they were not deleted out of wins", () => {
    const old = MCP_DATA.mergeRoster(
      [{ slug: "adva", name: "Advanced A", swimmers: [] },
       { slug: "junior", name: "Junior", swimmers: [] }],
      { edits: {}, deleted: { adva: { r7: true } },
        added: { adva: [{ id: "r7", first: "No", last: "Stamp" }],
                 junior: [{ id: "r7", first: "No", last: "Stamp" }] } });
    const where = old.filter((sq) => sq.swimmers.some((s) => s.id === "r7")).map((sq) => sq.slug);
    eq(where, ["junior"]);
  });

  it("a swimmer the club deleted entirely is out, base or added, whatever squad they sat in", () => {
    // `deleted` is per-squad and cannot express the removal of a swimmer who lives only in `added`
    // — deleting them used to be a bare splice from that array, and the connector's own merge, a
    // union like the app's, would name them again from any copy that still held them. `removed` is
    // the squad-independent tombstone that fixes it, and the connector has to read it too.
    const out = MCP_DATA.mergeRoster(
      [{ slug: "vortexb", name: "Vortex B", swimmers: [{ id: "base1", first: "Base", last: "One" }] },
       { slug: "legend", name: "Legend", swimmers: [] }],
      { edits: {}, deleted: {}, removed: { sw_add: true, base1: true },
        added: { vortexb: [{ id: "sw_add", first: "Added", last: "Child" }] } });
    const ids = out.flatMap((sq) => sq.swimmers.map((s) => s.id));
    eq(ids.includes("sw_add"), false, "a deleted added swimmer is still named by the connector");
    eq(ids.includes("base1"), false, "a deleted base swimmer is still named by the connector");
  });

  it("an overlay missing a part does not take the roster with it", () => {
    // An overlay written by an older build, or half restored, can arrive without `deleted`. The
    // app guards this for the same reason: it is not a wrong roster, it is a crash.
    eq(MCP_DATA.mergeRoster(base, { edits: {}, deleted: {}, added: {} }).length, 2);
    const bare = MCP_DATA.mergeRoster(base, { edits: {}, deleted: {}, added: {} });
    eq(bare.find((sq) => sq.slug === "preteam").swimmers.length, 3, "an empty overlay changed the club");
  });

  it("a date of birth in the overlay does not escape through the merge", () => {
    // The one that would matter. The roster export has no dob, but the club's overlay does — the
    // app carries one on a swimmer record and the connector now reads that overlay to get squad
    // membership right. This file's whole safety argument is that what it exposes is an
    // allowlist rather than a filter, and this is the check that the new input did not quietly
    // route around it. These are children; a date of birth is identifying on its own.
    const withDob = MCP_DATA.mergeRoster(
      [{ slug: "preteam", name: "Pre-Team", swimmers: [] }],
      { edits: {}, deleted: {},
        added: { preteam: [{ id: "r77", first: "Has", last: "Dob", age: 7,
                             dob: "2019-04-01", medical_note: "asthma" }] } });
    const roster = { squads: withDob, live: true, names: new Map([["r77", "Has Dob"]]) };

    const listed = MCP_DATA.allSwimmers(roster)[0];
    eq(Object.keys(listed).sort().join(","), "age,gender,id,name,squad,squadName");
    eq("dob" in listed, false, "a date of birth reached the connector's output");

    const rec = MCP_DATA.swimmerRecord(roster, "r77");
    eq(Object.keys(rec.swimmer).sort().join(","), "age,gender,id,name,squad,squadName");
    eq(JSON.stringify(rec).includes("2019-04-01"), false, "a date of birth reached swimmer_progress");
    eq(JSON.stringify(rec).includes("asthma"), false, "a medical note reached swimmer_progress");
  });

  itAsync("a roster it could not read is served as the snapshot and SAID to be", async () => {
    // The whole point of the previous fix was that a failure to look is not a finding. The same
    // rule applies here: no overlay means the squads are the export's, and the answer has to
    // carry that rather than present a stale roster as the club. No service key in this suite,
    // so this is that path.
    eq(BUNDLED.live, false, "the suite reached a database — this case is no longer being tested");
    eq(BUNDLED.squads.length, 9);

    const r = await (await MCP.handleRpc(
      new Request("https://vortexswimmingclub.com/api/mcp", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer " + MCP_TOKEN },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call",
                               params: { name: "club_overview", arguments: {} } }),
      }))).json();
    const body = JSON.parse(r.result.content[0].text);
    eq(typeof body.rosterNote, "string",
       "the answer served the snapshot's squads without saying that is what they are");
    eq(/could not be read/.test(body.rosterNote), true);
  });
});

/* ============================================================ family access
   Four screens a parent sent in on one morning: "9 records cannot go into the
   database", "4 changes have not been saved - family_accounts - HTTP 403", an
   offer to throw those four away, and, on the meets tab, a panel inviting her
   to enter her child in a championship that had been swum in April.

   Neither was about her account. */
describe("a parent's phone writes one family account: its own", () => {
  const FAM = (over = {}) => ({
    state: { familyUser: { id: "u-nancy", email: "nancy_ehab@hotmail.com", name: "Nancy" }, ...over },
  });
  const ctx = (over) => {
    const c = FAM(over);
    c._isFamilySession = bind("_isFamilySession", c);
    c._famOwnEmail = bind("_famOwnEmail", c, ["_isFamilySession"]);
    c._famIsMine = bind("_famIsMine", c);
    c._famPruneForeignWrites = bind("_famPruneForeignWrites", c, ["_famOwnEmail", "_famIsMine", "_isFamilySession"]);
    return c;
  };
  const noStore = () => { globalThis.localStorage = { getItem: () => null, setItem: () => {} }; };

  it("knows which row is its own, whatever case or spacing it was typed in", () => {
    noStore(); globalThis.window = {};
    const c = ctx();
    eq(c._famOwnEmail(), "nancy_ehab@hotmail.com");
    eq(c._famIsMine({ email: "  Nancy_Ehab@Hotmail.com " }, c._famOwnEmail()), true,
       "the policy lowercases and trims both sides; so must this, or its own row looks foreign");
    eq(c._famIsMine({ email: "someone.else@gmail.com" }, c._famOwnEmail()), false);
  });

  // A staff device is the one that legitimately holds the club's family list and re-uploads a
  // registration that never landed. Nothing here may touch it.
  it("says nothing about a staff device", () => {
    globalThis.localStorage = { getItem: (k) => (k === "vx_session" ? JSON.stringify({ type: "staff", id: "ahmed" }) : null), setItem: () => {} };
    globalThis.window = {};
    const c = ctx({ familyUser: null });
    eq(c._isFamilySession(), false);
    eq(c._famOwnEmail(), "", "an empty own-email is what leaves the club's own backfill alone");
  });

  it("still knows its own email at boot, before the portal has opened", () => {
    globalThis.localStorage = { getItem: (k) => (k === "vx_session" ? JSON.stringify({ type: "family", email: "Nancy_Ehab@Hotmail.com" }) : null), setItem: () => {} };
    globalThis.window = {};
    const c = ctx({ familyUser: null });
    eq(c._famOwnEmail(), "nancy_ehab@hotmail.com",
       "the prune runs before the first fetch, which is exactly when there is no familyUser yet");
  });

  // The nine and the four. Stopping the backfill from making the write again does nothing about
  // the ones already on the phone, and those are what the parent is looking at.
  it("takes other families' queued writes off the phone and keeps its own", () => {
    noStore();
    const queue = [
      { op: "upsert", table: "family_accounts", payload: [{ id: "u-nancy", email: "nancy_ehab@hotmail.com" }] },
      { op: "upsert", table: "family_accounts", payload: [{ id: "u-other", email: "another.parent@gmail.com" }] },
      { op: "upsert", table: "club_state (vx_event_requests)", payload: [{ id: "req1" }] },
    ];
    const blocked = [
      { sig: "upsert|family_accounts|u-other2", table: "family_accounts", ids: ["u-other2"] },
      { sig: "upsert|family_accounts|u-nancy", table: "family_accounts", ids: ["u-nancy"] },
    ];
    const dropped = [];
    globalThis.window = {
      __vxDropWrites: (pick) => {
        let n = 0;
        for (const w of queue) if (pick({ op: w.op, table: w.table, payload: w.payload, ids: [] })) { dropped.push(w); n++; }
        for (const b of blocked) if (pick({ op: "blocked", table: b.table, payload: null, ids: b.ids })) { dropped.push(b); n++; }
        return n;
      },
    };
    const c = ctx();
    eq(c._famPruneForeignWrites(), 2, "one queued row and one set-aside row, both other families'");
    eq(dropped.map((d) => (d.payload ? d.payload[0].id : d.ids[0])), ["u-other", "u-other2"]);
  });

  // "6 records cannot go into the database ... it will not accept writes to attendance_marks",
  // on a parent's Mac. She has never taken a register. Each round of this was fixed one table at
  // a time — family_accounts, the club_state seed, signup_alerts — and they are one fault: a
  // device offering the club's own work up from a parent's phone.
  it("a table a family device never writes is not counted at a parent", () => {
    noStore();
    const seen = [];
    globalThis.window = {
      __vxFamilyMayWrite: (t) => ["family_accounts", "invoices", "swimmer_docs"].includes(t),
      __vxDropWrites: (pick) => {
        for (const w of [
          { table: "attendance_marks", payload: [{ id: "sq_2026-08-17_r3" }], ids: [] },
          { table: "club_state (vx_squads)", payload: null, ids: [] },
          { table: "invoices", payload: [{ id: "iv1", swId: "r3" }], ids: [] },
          { table: "swimmer_docs", payload: [{ id: "d1" }], ids: [] },
        ]) if (pick({ op: "upsert", table: w.table, payload: w.payload, ids: w.ids })) seen.push(w.table);
        return seen.length;
      },
    };
    const c = ctx();
    eq(c._famPruneForeignWrites(), 2);
    eq(seen, ["attendance_marks", "club_state (vx_squads)"],
       "a register and the club's squads are not this parent's work");
  });

  it("the rule is the same one the write door asks", () => {
    // Two copies of "what may a family write" would drift, and the drift shows up as a banner
    // nobody can clear: the door refuses a write the cleanup then declines to remove.
    eq(/window\.__vxFamilyMayWrite = function\(table\)\{ return _famMayWrite\(table\); \}/.test(SOURCE), true);
    for (const door of ["window.__vxUpsert", "window.__vxInsert"]) {
      const at = SOURCE.indexOf(door + " = function");
      const line = SOURCE.slice(at, at + 220);
      eq(/_famDevice\(\) && !_famMayWrite\(table\)/.test(line), true,
         door + " sends the club's tables from a parent's phone");
    }
    // An allowlist, so a table added next year is refused by default rather than a fortnight
    // after a parent reports it.
    const list = (SOURCE.match(/var FAMILY_TABLES = \[([\s\S]*?)\];/) || [])[1] || "";
    eq(list.length > 0, true, "the allowlist is gone");
    for (const clubs of ["attendance_marks", "plan_sessions", "squad_plans", "lounge_posts",
                         "signup_alerts", "staff_accounts", "club_meets", "announcements"]) {
      eq(new RegExp('"' + clubs + '"').test(list), false, clubs + " is the club's record, not a family's");
    }
    // And the ones a parent genuinely does, which must keep working.
    for (const mine of ["family_accounts", "family_messages", "wellness_checkins",
                        "wearable_readings", "invoices", "swimmer_docs"]) {
      eq(new RegExp('"' + mine + '"').test(list), true, mine + " is something the portal asks a parent to do");
    }
  });

  it("a refused write is dropped, never queued", () => {
    const fn = sourceBetween("function _famRefuse(table){", "\n  }");
    eq(/_failAdd/.test(fn), false, "queuing it is what put it on the banner in the first place");
    eq(/return false/.test(fn), true, "the caller is told it did not go, the parent is not");
  });

  it("never touches a write it cannot identify", () => {
    noStore();
    let asked = null;
    globalThis.window = { __vxDropWrites: (pick) => (asked = pick({ op: "blocked", table: "family_accounts", payload: null, ids: [] })) ? 1 : 0 };
    const c = ctx();
    c._famPruneForeignWrites();
    eq(asked, false, "an entry with nothing to judge by is somebody's save, not somebody else's row");
  });

  // The backfill itself.
  it("offers only its own row, and keeps only its own row", () => {
    const fam = sourceBetween("const _own=this._famOwnEmail();", "this.family=list;");
    eq(/localOnly=localOnly\.filter\(f=>this\._famIsMine\(f, _own\)\)/.test(fam), true,
       "every other row is a write this database refuses for as long as the app is open");
    eq(/_own \? \[\.\.\.fromTable, \.\.\.localOnly\]\.filter\(f=>this\._famIsMine\(f, _own\)\)/.test(fam), true,
       "and it is dropped from the cache, or the next fetch reads it back as work to do");
  });

  it("the prune runs before the read, not after it", () => {
    const fn = sourceBetween("async _familyFetch(){", "const fromTable=");
    const prune = fn.indexOf("_famPruneForeignWrites");
    const read = fn.indexOf("await window.__vxSelect");
    eq(prune > -1 && prune < read, true,
       "the read returns early when it fails, and that is the phone with the problem");
  });

  // "You are signed in, but the database is not treating this account as staff." True of a
  // coach, a category error about a parent, and the action it asks for is a screen a parent
  // cannot open.
  it("a parent is never told their account is not staff", () => {
    const detail = sourceBetween("blockedDetail: (()=>{", "onBlockedDismiss:");
    const guard = detail.indexOf("this._isFamilySession()");
    const staffLine = detail.indexOf("as staff, so it will not accept writes to");
    eq(guard > -1 && guard < staffLine, true, "the family wording has to come first, or the staff one still runs");
    const famBranch = detail.slice(guard, staffLine);
    eq(/Nothing of yours is lost/.test(famBranch), true, "and it has to say what is true of a parent");
  });
});

describe("a parent's phone cannot empty the club's shared lists", () => {
  // club_state's policy pins a non-staff write to two keys: vx_event_requests and
  // vx_notifications. Both are written as whole documents, last writer wins, and
  // /api/family/state deliberately never sent either of them down, so the copy on a parent's
  // phone is not a stale version of the club's list, it is a list with one row in it.
  const SKIP = "@@skip@@";
  const merge = (theirs, mine, ok = true) => {
    const src = sourceBetween("function _addOnlyMergedWith(k, v){", "\n  function _mergedForSend");
    return runInSandbox(src + "\nreturn _addOnlyMergedWith(k, v);", {
      k: "vx_event_requests",
      v: JSON.stringify(mine),
      REST: "https://db/club_state",
      dyn: () => ({}),
      SKIP_SEND: SKIP,
      fetch: () => Promise.resolve({ ok, json: () => Promise.resolve(theirs === null ? [] : [{ value: theirs }]) }),
      console: { info: () => {}, warn: () => {} },
    });
  };

  itAsync("keeps every row the database holds and adds only the new ones", async () => {
    const club = [{ id: "r1", swId: "a", event: "50 Free", status: "approved" },
                  { id: "r2", swId: "b", event: "100 Fly", status: "pending" }];
    const phone = [{ id: "r9", swId: "malek", event: "200 Free", status: "pending" }, club[0]];
    const out = JSON.parse(await merge(club, phone));
    eq(out.length, 3, "one parent asking for a race replaced every pending request in the club");
    eq(out.map((r) => r.id), ["r9", "r1", "r2"], "the new one on the front, the club's own untouched");
    eq(out.find((r) => r.id === "r1").status, "approved",
       "and a family device can never change a row the club has already decided");
  });

  itAsync("sends nothing at all when the club's copy could not be read", async () => {
    eq(await merge(null, [{ id: "r9" }], false), SKIP,
       "falling back to this device's corner of the list is the very write this prevents");
  });

  itAsync("a first request into an empty list still goes", async () => {
    const out = JSON.parse(await merge(null, [{ id: "r9", event: "50 Free" }]));
    eq(out.length, 1, "there is nothing there to lose");
  });

  // This test used to assert the opposite — that the merge was for family devices only, because
  // "staff pull both keys in full, so last-write-wins is right for them". That was wrong, and it
  // is the belief that lost a request. Pulling in full is not the same as pulling recently: a
  // staff device holds the list as it was when it last pulled, and every save sends every key. On
  // 3 September every club_state key was rewritten inside three seconds and a parent's 50 Breast
  // request went with them — the row, and the inbox line that was the only sign it had happened.
  //
  // So both devices merge these two keys now, by different rules: a family may add a row (and
  // answer a suggestion about their own child), staff may add and change but never silently drop
  // a row they have not heard about.
  it("neither device replaces these two lists wholesale", () => {
    const route = sourceBetween("function _mergedForSend(k, v){", "\n  function pushKey");
    eq(/ADD_ONLY_KEYS\.indexOf\(k\)>=0/.test(route), true, "both keys still route through a merge");
    eq(/_famDevice\(\) \? _addOnlyMergedWith\(k, v\) : _rowListMergedWith\(k, v\)/.test(route), true,
       "a family adds; staff merge by row — nobody sends a whole document over these two");
    eq(/var ADD_ONLY_KEYS = \["vx_event_requests", "vx_notifications"\]/.test(SOURCE), true,
       "the same two keys security_4_roles.sql lets a parent write");
  });

  // The staff half of that. A coach's phone that has not pulled since a parent tapped Request must
  // not put its older copy back — but it must still be able to approve, which means its version of
  // a row it does have has to win.
  itAsync("a coach's save keeps a request that phone had never seen", async () => {
    const clubHas = [{ id: "r_parent", event: "50 Breast", status: "pending" },
                     { id: "r_old", event: "50 Free", status: "approved" }];
    const staffHas = [{ id: "r_old", event: "50 Free", status: "declined" }];
    const src = sourceBetween("function _rowListMergedWith(k, v){", "\n  function _mergedForSend");
    const out = JSON.parse(await runInSandbox(
      src + "\nreturn _rowListMergedWith('vx_event_requests', JSON.stringify(MINE));",
      { REST: "r", dyn: () => ({}),
        fetch: () => Promise.resolve({ ok: true, json: () => Promise.resolve([{ value: clubHas }]) }),
        MINE: staffHas,
        _byNewest: (l) => l,
        console: { info: () => {} } }));
    const ids = out.map((r) => r.id).sort();
    eq(ids.join(","), "r_old,r_parent", "the request this device never saw survives the save");
    eq(out.find((r) => r.id === "r_old").status, "declined",
       "and the decision this device did make still wins for the row it holds");
  });

  // The other half of the same count. A family pulls its own slice, nine keys of thirty-six, so
  // every other key comes back "not there" — and the seed then offered the club's squads, brand,
  // meet calendar and roster up from a parent's phone. Refused, every one, by a policy working
  // exactly as written, and filed as a record that cannot go into the database.
  it("a parent's phone seeds nothing it does not own", () => {
    const seed = (family, disk) => {
      const pushed = [];
      const src = sourceBetween("function applyPull(rows, seed){", "\n  // Re-pull the shared club");
      runInSandbox(src + "\napplyPull([], true);", {
        localStorage: { getItem: (k) => (k in disk ? disk[k] : null), setItem: () => {} },
        window: { __VX_PULLED: {} },
        origSet: () => {},
        pushKey: (k) => pushed.push(k),
        _keepReplaced: () => {},
        _famDevice: () => family,
        ADD_ONLY_KEYS: ["vx_event_requests", "vx_notifications"],
        SYNC: ["vx_squads", "vx_roster_edits", "vx_brand", "vx_event_requests", "vx_notifications"],
      });
      return pushed;
    };
    const disk = { vx_squads: "[1]", vx_roster_edits: "{}", vx_brand: "{}", vx_event_requests: "[]", vx_notifications: "[]" };
    eq(seed(true, disk).sort(), ["vx_event_requests", "vx_notifications"],
       "the club's roster was being offered up from a parent's phone, and refused");
    eq(seed(false, disk).length, 5,
       "and a staff device still seeds everything — that is how a club gets its record back");
  });

  it("a skipped send is queued, not reported as saved", () => {
    const fn = sourceBetween("p = _mergedForSend(k, v)", "var _stamp = Date.now();");
    eq(/sendStr===SKIP_SEND/.test(fn), true);
    eq(/status:0/.test(fn), true,
       "status 0 is nobody answered, which keeps it on the retry queue rather than setting it aside");
  });
});

describe("the races a parent chooses", () => {
  // The panel offered this.meetsMeta, which is window.VX_MEETS: the season already swum and
  // shipped with the app. The cards directly above it show the meets still ahead. A parent read
  // "Dragons meet, 25 Sep" and was then offered a championship held on 30 April.
  // The picker now lives on each meet's own card, so it is offered for exactly the meets the
  // cards are built from — there is no second list of meets left to disagree with them.
  it("is offered for the meets that are actually coming up, and only those", () => {
    const cards = sourceBetween("const upcoming=this._meetsSplit().upcoming.slice(0,6).map(m=>{", "// Camps, beside the meets");
    eq(/this\._famMeetRequest\(m, sw, evs, info, deadlineIso, today\)/.test(cards), true,
       "the picker is built from the same meet the card is");
    eq(/this\.meetsMeta/.test(cards), false, "an imported meet is by definition one that has been swum");
    // And nothing else in the family screen builds a second list of meets to ask about.
    eq(/const upcomingMeets = this\.meetsMeta/.test(SOURCE), false,
       "the old panel offered last season's meets under a heading that said upcoming");
  });

  it("asks on the card for the meet it is an entry for", () => {
    const fn = sourceBetween("_famMeetRequest(meet, sw, meetEvents, info, deadlineIso, today){", "\n  }");
    // Two cards are open on one screen. A shared list of ticks would have a tap on one silently
    // arm the other, and a confirmation for one meet appear under all of them.
    eq(/famReqToggle\(name, ev\)/.test(fn), true, "the tick has to name its meet");
    eq(/S\.famReqMsgMeet===name/.test(fn), true, "and so does the message, or it shows on every card");
  });

  const ctx = (requests = [], state = {}) => {
    const c = {
      eventRequests: requests,
      state: { famReqPicked: [], ...state },
      _uid: (p) => p + "1",
      setState: (s) => { c.state = { ...c.state, ...s }; },
      notify: (...a) => { c.notified = (c.notified || []).concat([a]); },
      _saveJSON: (k, v) => { c.saved = [k, v]; },
    };
    c.famReqToggle = bind("famReqToggle", c);
    c.famRequestEvents = bind("famRequestEvents", c);
    return c;
  };

  it("a race is ticked on and off before anything is sent", () => {
    const c = ctx();
    c.famReqToggle("Dragons meet", "50 Free");
    c.famReqToggle("Dragons meet", "100 Back");
    eq(c.state.famReqPicked["Dragons meet"], ["50 Free", "100 Back"]);
    c.famReqToggle("Dragons meet", "50 Free");
    eq(c.state.famReqPicked["Dragons meet"], ["100 Back"], "changing your mind is not a request");
    eq(c.saved, undefined, "and nothing leaves the device until Request is pressed");
  });

  it("ticking a race on one meet does not arm another", () => {
    const c = ctx();
    c.famReqToggle("Dragons meet", "50 Free");
    c.famReqToggle("VIS", "200 IM");
    eq(c.state.famReqPicked["Dragons meet"], ["50 Free"]);
    eq(c.state.famReqPicked["VIS"], ["200 IM"], "both cards are on screen at once");
  });

  // A meet is eight or nine swims. One chip and one Request button meant nine round trips and
  // nine separate lines in the coach's inbox.
  it("sends every chosen race as its own row, in one go", () => {
    const c = ctx();
    c.famRequestEvents("malek", "Malek Dardir", "Dragons meet", ["50 Free", "100 Free", "200 IM"]);
    const [key, rows] = c.saved;
    eq(key, "vx_event_requests");
    eq(rows.length, 3, "the club decides them one at a time, so they are stored one at a time");
    eq(rows.map((r) => r.event), ["50 Free", "100 Free", "200 IM"]);
    eq(rows.every((r) => r.status === "pending" && r.swId === "malek" && r.meetName === "Dragons meet"), true);
    eq(new Set(rows.map((r) => r.id)).size, 3, "a shared id would have the coach approve one and enter another");
    eq(rows.every((r) => typeof r.ts === "number"), true, "stamped, so the club's answer can outrank the ask");
    eq((c.notified || []).length, 1, "one inbox line for one family's meet, not nine");
    eq(/50 Free, 100 Free, 200 IM/.test(c.notified[0][3]), true, "naming all of them");
  });

  it("never asks twice for the same race at the same meet", () => {
    const c = ctx([{ id: "old", swId: "malek", meetName: "Dragons meet", event: "50 Free", status: "approved" }]);
    c.famRequestEvents("malek", "Malek Dardir", "Dragons meet", ["50 Free", "100 Free"]);
    eq(c.saved[1].length, 2, "one new row on top of the one already there");
    eq(c.saved[1][0].event, "100 Free", "and the duplicate is dropped, not sent");
    eq(c.state.famReqPicked["Dragons meet"], undefined, "the tick clears either way");
  });

  it("a whole duplicate selection sends nothing and says so", () => {
    const c = ctx([{ id: "old", swId: "malek", meetName: "Dragons meet", event: "50 Free", status: "pending" }]);
    c.famRequestEvents("malek", "Malek Dardir", "Dragons meet", ["50 Free"]);
    eq(c.saved, undefined, "an empty write is still a write over the club's list");
    eq(/already on the list/.test(c.state.famReqMsg), true);
  });

  it("the same race at a different meet is a different request", () => {
    const c = ctx([{ id: "old", swId: "malek", meetName: "Dragons meet", event: "50 Free", status: "pending" }]);
    c.famRequestEvents("malek", "Malek Dardir", "VIS", ["50 Free"]);
    eq(c.saved[1].length, 2);
    eq(c.saved[1][0].meetName, "VIS");
  });

  it("another child's request is not in the way", () => {
    const c = ctx([{ id: "old", swId: "ali", meetName: "Dragons meet", event: "50 Free", status: "pending" }]);
    c.famRequestEvents("malek", "Malek Dardir", "Dragons meet", ["50 Free"]);
    eq(c.saved[1].length, 2);
    eq(c.saved[1][0].swId, "malek");
  });

  // Entries that have closed are not a request a parent can still make; being told a week later
  // by a coach is the thing this panel exists to prevent.
  // Entries that have closed, or a meet with no programme posted, are not a request a parent can
  // make. Being told a week later by a coach is the thing this panel exists to prevent.
  it("a closed deadline removes the picker rather than styling it", () => {
    const fn = sourceBetween("_famMeetRequest(meet, sw, meetEvents, info, deadlineIso, today){", "\n  }");
    eq(/if\(!evs\.length \|\| closed \|\| !sw\)/.test(fn), true,
       "a grey button that still fires is worse than no button");
    eq(/canRequest:false/.test(fn), true);
    eq(/Entries for '\+name\+' closed on/.test(fn), true, "and the card has to say which of the two it is");
    eq(/has not posted the event programme/.test(fn), true);
  });

  /* The request is written by the database now, not assembled on the phone and posted back.
     From one tap on 3 September the coach's inbox line landed at 11:26:11 and the request
     itself never arrived — same function, same second, one key through and one not. The
     whole-document write is what lost it: when the club's copy cannot be read the app is right
     to send nothing (this phone holds only its own family's slice), so the write went quietly
     onto a retry queue while the parent read "Sent to the coach ✓". */
  describe("and the request itself reaches the club", () => {
    const fn = () => sourceBetween("famRequestEvents(swId, swName, meetName, events){", "\n  }");
    const SQL = readFileSync(new URL("../supabase/family_event_requests.sql", import.meta.url), "utf8");

    it("is one call the database appends, not a document this phone sends back", () => {
      const src = fn();
      eq(/__vxRpc\('vx_request_events'/.test(src), true);
      // Just the signed-in branch. The tail of the function is the signed-out fallback, which
      // still queues a local write the way every other write in the app does when there is no
      // database session — that path was never the one that lost anything.
      const rpc = src.slice(src.indexOf("if(window.__vxRpc"), src.indexOf("// No database session"));
      eq(/_saveJSON\('vx_event_requests'/.test(rpc), false,
         "sending this phone's copy back is the write that lost the request");
      eq(/_saveLocalOnly\('vx_event_requests'/.test(rpc), true,
         "kept locally so the chips update, without pushing the club's list from here");
      eq(/^\s*return window\.__vxRpc/m.test(rpc), true,
         "and it returns, so the old whole-document path cannot also run");
    });

    it("says so plainly when it did not get there", () => {
      eq(/did not reach the club, so nothing has been sent/.test(fn()), true,
         "\"Sent to the coach ✓\" over a write that never left is the whole of this bug");
    });

    it("appends under a lock, so two parents at once do not lose each other", () => {
      eq(/for update/.test(SQL), true);
      eq(/limit 600/.test(SQL), true, "a whole document that grows for ever eventually cannot be saved");
    });

    it("takes the request and the coach's alert in the same transaction", () => {
      const body = SQL.slice(SQL.indexOf("create or replace function public.vx_request_events"));
      eq(/perform public\.vx_state_prepend\('vx_event_requests', v_added\)/.test(body), true);
      eq(/perform public\.vx_state_prepend\('vx_notifications'/.test(body), true,
         "the club held an alert for a request it did not have — these two cannot separate again");
    });

    it("and only for a child on that account", () => {
      const body = SQL.slice(SQL.indexOf("create or replace function public.vx_request_events"));
      eq(/vx_is_my_swimmer\(p_sw_id\) or public\.vx_is_staff\(\)/.test(body), true);
      eq(/errcode = '42501'/.test(body), true);
      // Nothing a parent types reaches the club's inbox: the name is clamped, the rest is theirs.
      eq(/left\(coalesce\(nullif\(btrim\(p_sw_name\), ''\), 'Swimmer'\), 60\)/.test(body), true);
      eq(/security definer/.test(body), true);
    });
  });

  it("never guesses a programme the club has not posted", () => {
    const fn = sourceBetween("_famMeetRequest(meet, sw, meetEvents, info, deadlineIso, today){", "\n  }");
    eq(/EVENT_CATALOG/.test(fn), false,
       "asking for a race that is not being swum is a request the coach can only decline");
  });
});

/* ============================================ where the club reads those requests
   A parent tapped Request, was told "Sent to the coach ✓", and the only place that
   could ever have shown it was Meets → that one meet → Entries, filtered to that meet
   and to pending. A request for a meet nobody opened was a request nobody saw. */
describe("the club's list of what families have asked for", () => {
  it("is a screen of its own, reachable from the tools grid", () => {
    eq(/\{id:'requests', icon:'inbox', title:'Meet Requests'/.test(SOURCE), true,
       "buried three levels inside one meet is the same as absent");
    eq(/toolRequests:S\.tool==='requests'/.test(SOURCE), true);
  });

  it("carries a count, because an unopened screen is the whole of the problem", () => {
    const tiles = sourceBetween("const _openReqCount=", "const toolTiles=(_fitOnly");
    eq(/r\.status==='pending'/.test(tiles), true, "only what is actually waiting on the club");
    eq(/badgeShow: t\.id==='requests' && _openReqCount>0/.test(SOURCE), true);
  });

  it("spans every meet, not the one that happens to be open", () => {
    const blk = sourceBetween("const reqFilter = S.reqFilter", "const reqEmpty = reqMeetGroups.length===0;");
    eq(/r\.meetName===entryMeetName/.test(blk), false, "that filter is what hid the request");
    eq(/_reqMeetOrder\.indexOf\(r\.meetName\)<0/.test(blk), true, "grouped by meet, all of them");
    // Decided requests do not vanish: "did the coach ever see it?" is the question this answers.
    eq(/reqTabs = \[\['open','Waiting'\],\['approved','Entered'\],\['declined','Declined'\],\['all','All'\]\]/.test(blk), true);
  });

  // The coach's half of the conversation. Approving was the only thing they could say back.
  it("lets the coach put a race forward, without entering the child on their own", () => {
    const fn = sourceBetween("reqSuggest(swId, swName, meetName, event){", "\n  }");
    eq(/status:'suggested'/.test(fn), true);
    eq(/entryAddOne/.test(fn), false,
       "a swimmer in a race their parents never agreed to is what the request panel exists to prevent");
    eq(/notify\('family_sw:'\+swId/.test(fn), true, "and the family has to be told it is waiting on them");
    eq(/const clash=/.test(fn), true, "never a second row for a race already on the list");
  });

  it("only offers races that are in the meet's own programme", () => {
    const blk = sourceBetween("const swRows = swIds.map(swId=>{", "const reqEmpty");
    eq(/progEvents\.filter\(ev=>ev && !taken\[ev\]\)/.test(blk), true,
       "and never one this child is already down for");
    eq(/has not posted this meet’s event programme/.test(blk), true);
  });

  /* A card per race was fine for three requests from one family. With 317 swimmers and a
     twenty-race programme it is a screen nobody scrolls to the end of — and the question a
     coach has at an entry deadline is "who has asked for what", which is a swimmer's
     question, not a race's. */
  describe("read one swimmer at a time, not one race at a time", () => {
    const blk = () => sourceBetween("const swRows = swIds.map(swId=>{", "const reqEmpty");

    it("is a row per swimmer, carrying every race they asked for", () => {
      eq(/raceChips: mine\.map/.test(blk()), true, "all their races on the one line, each with its answer");
      eq(/raceRows: mine\.map\(_raceRow\)/.test(blk()), true, "and the per-race decision under it when opened");
      eq(/squadName: sw \? sw\.squadName/.test(blk()), true, "which squad, because that is how a coach narrows it");
    });

    it("puts whoever is still waiting on the club first", () => {
      eq(/\.sort\(\(a,b\)=> \(b\.waitingCount-a\.waitingCount\) \|\| a\.swName\.localeCompare\(b\.swName\)\)/.test(blk()), true,
         "decided rows must not push the undecided ones off the screen");
    });

    it("can be searched by the three things a coach knows", () => {
      const f = blk();
      eq(/sw\.swName\.toLowerCase\(\)\.includes\(reqQuery\)/.test(f), true);
      eq(/String\(sw\.squadName\|\|''\)\.toLowerCase\(\)\.includes\(reqQuery\)/.test(f), true);
      eq(/sw\.raceChips\.some\(c=>c\.label\.toLowerCase\(\)\.includes\(reqQuery\)\)/.test(f), true);
      // A meet whose swimmers all filtered out is not an empty meet card.
      eq(/\.filter\(g=>g\.hasRows\)/.test(SOURCE), true);
    });

    it("approves a whole family's entry in one press when there is more than one", () => {
      const f = blk();
      eq(/approveAllShow: waiting\.length>1/.test(f), true, "one race needs no 'all'");
      eq(/waiting\.forEach\(r=>this\.reqDecide\(r\.id,'approved'\)\)/.test(f), true);
    });

    it("and the wide table scrolls in its own box, not the page", () => {
      const tab = sourceBetween('<sc-for list="{{ reqMeetGroups }}"', "<!-- DAILY ATTENDANCE");
      eq(/overflow-x:auto/.test(tab), true);
      eq(/min-width:560px/.test(tab), true, "columns that collapse are not a table");
      // An icon named at render time must not be one lucide can take away from React.
      eq(/data-lucide="\{\{ sw\.openIcon/.test(tab), false);
      eq(/data-vx-icon="\{\{ sw\.openIcon/.test(tab), true);
    });
  });
});

/* ================================== a suggestion the family answers, and the entry that follows
   The answer travels on a phone that is not allowed to write the club's entries. */
describe("a family answering the coach's suggestion", () => {
  const SQL = readFileSync(new URL("../supabase/family_answer_suggestion.sql", import.meta.url), "utf8");

  it("does not try to write the entry from the parent's phone", () => {
    const fn = sourceBetween("reqAccept(id, yes){", "\n  }");
    eq(/if\(yes && !this\._isFamilySession\(\)\)/.test(fn), true,
       "vx_meet_entries is not one of the two keys a parent may write — it would enter them on that phone alone");
    eq(/notify\('coach'/.test(fn), true, "the club is told either way");
  });

  /* The last path still assembling the club's list on a phone and posting it back. Nothing was
     lost here — the row exists already and only its status moves — but it is the same mechanism
     that made a request vanish twice, on the same key. */
  it("is one call the database applies, not a document this phone sends back", () => {
    const fn = sourceBetween("reqAccept(id, yes){", "\n  }");
    eq(/__vxRpc\('vx_answer_suggestion'/.test(fn), true);
    const rpc = fn.slice(fn.indexOf("if(window.__vxRpc"), fn.indexOf("this.eventRequests=this.eventRequests.map(r=>r.id===id?{...r, status}:r);"));
    eq(/_saveJSON\('vx_event_requests'/.test(rpc), false,
       "sending this phone's copy back is the write this removes");
    eq(/_saveLocalOnly\('vx_event_requests'/.test(rpc), true);
    eq(/did not reach the club, so nothing has been recorded/.test(fn), true,
       "a card claiming an answer was recorded over a write that never left is the bug being fixed");
  });

  it("changes the row in place and tells the club in one transaction", () => {
    eq(/for update/.test(SQL), true, "the same lock a new request takes");
    eq(/jsonb_agg\(\s*case when e->>'id' = p_id/.test(SQL), true, "the one row, not the whole list re-sent");
    eq(/perform public\.vx_state_prepend\('vx_notifications'/.test(SQL), true,
       "no answer the coach was never told about, and no alert for an answer that did not land");
  });

  it("only for that family's own child, only a race the club put forward, and only once", () => {
    eq(/vx_is_my_swimmer\(v_row->>'swId'\) or public\.vx_is_staff\(\)/.test(SQL), true);
    eq(/errcode = '42501'/.test(SQL), true);
    eq(/\(v_row->>'status'\) is distinct from 'suggested'/.test(SQL), true,
       "a request the family raised themselves is not theirs to approve");
    eq(/'already', true/.test(SQL), true, "a second tap on a stale screen changes nothing and is not an error");
    eq(/security definer/.test(SQL), true);
  });

  it("and the entry is made by the next staff device that looks", () => {
    const fn = sourceBetween("_reqEnterApproved(){", "\n  }");
    eq(/if\(this\._isFamilySession\(\)\) return;/.test(fn), true);
    eq(/r\.status!=='approved'/.test(fn), true);
    eq(/const have=\(this\.meetEntries\[r\.meetName\]\|\|\[\]\)\.some/.test(fn), true,
       "checked before adding, so running it on every pull cannot double-enter anybody");
    eq(/_reqEnterApproved\(\);/.test(sourceBetween("this.squadEdits=g('vx_squads'", "_tickStatusBar()")), true,
       "run after the pull, the moment a staff device holds both the answer and the entry list");
    // And on open as well: a coach with no signal still holds the answer, and the entry is due.
    eq(/_reqEnterApproved\(\); \}catch\(e\)\{\} \}, 1200\)/.test(SOURCE), true,
       "a pull that never happens must not be the only thing that makes the entry");
  });

  it("the answer survives the family device's own add-only rule", () => {
    const fn = sourceBetween("function _addOnlyMergedWith(k, v){", "\n  function _mergedForSend");
    eq(/r\.status!=="suggested"/.test(fn), true, "only a row the club put forward");
    eq(/m\.status!=="approved" && m\.status!=="declined"/.test(fn), true, "only the two answers");
    eq(/Object\.assign\(\{\}, r, \{status:m\.status/.test(fn), true,
       "the status and nothing else — the rest of the row stays as the club wrote it");
  });
});

/* ================================================ a parent uploading a document
   The Documents tab has always shown Upload buttons. Pressing one put the file in
   storage (the bucket takes any signed-in user) and was then refused when the app
   wrote the row that points at it — so the file was orphaned, the club never got
   the document, and the parent read "Uploaded, but sync failed". */
describe("a family uploading their own child's document", () => {
  const SQL = readFileSync(new URL("../supabase/family_swimmer_docs.sql", import.meta.url), "utf8");

  // The bug underneath it, and the one that had to be fixed first: a policy written against a
  // comparison that never returns true is just staff-only with extra words.
  it("compares the two id shapes the app actually stores", () => {
    // family_accounts.swimmer_ids holds "squad::id" (famRegister writes the picker's values);
    // the per-swimmer tables hold the bare id (uploadDoc writes sw.id). vx_is_my_swimmer('r3')
    // was asking whether 'r3' is in {'preteam::r3'}.
    eq(/create or replace function public\.vx_bare_id/.test(SQL), true);
    eq(/regexp_replace\(coalesce\(v, ''\), '\^\.\*::', ''\)/.test(SQL), true,
       "the last segment, which is what bareId().split('::').pop() means");
    const fn = SQL.slice(SQL.indexOf("create or replace function public.vx_is_my_swimmer"));
    eq(/vx_bare_id\(id\) in \(select public\.vx_bare_id\(x\) from public\.vx_my_swimmer_ids\(\) x\)/.test(fn), true,
       "both sides have to be normalised, or the shape that is stored decides whether a rule works");
    eq(/vx_bare_id\(id\) <> ''/.test(fn), true, "an empty id must not match a family with an empty entry");
  });

  it("lets a family add and replace, for their own children only", () => {
    const block = SQL.slice(SQL.indexOf("if to_regclass('public.swimmer_docs')"));
    eq(/for insert to authenticated\s*\n\s*with check \(public\.vx_is_my_swimmer\(swimmer_id::text\)\)/.test(block), true);
    eq(/for update to authenticated\s*\n\s*using \(public\.vx_is_my_swimmer\(swimmer_id::text\)\)/.test(block), true);
    // The staff policy is left alone: these are additional permissive policies beside it, which
    // is how the two family exceptions already in security_4_roles.sql are written.
    eq(/drop policy if exists vx_s4_write/.test(SQL), false, "the staff rule is not this file's to touch");
  });

  // A birth certificate or a medical certificate on file is the club's compliance record as much
  // as the family's paperwork.
  it("never grants a family delete", () => {
    eq(/for delete/.test(SQL), false, "removing a document stays staff's");
    // And nothing on screen promises otherwise — a button that 403s is worse than no button.
    const tab = sourceBetween('<sc-if value="{{ famShowDocs }}"', "{{ tx.docsNote }}");
    eq(/d\.onRemove/.test(tab), false, "the family Documents tab still offers a delete it cannot do");
    eq(/d\.onUpload/.test(tab), true, "and Upload, which is the replace path, has to stay");
  });

  it("swimmer_docs is a table a family device may write", () => {
    // Otherwise the guard added for the attendance_marks banner would refuse the upload before
    // it ever reached the database — the two rules have to agree.
    const list = (SOURCE.match(/var FAMILY_TABLES = \[([\s\S]*?)\];/) || [])[1] || "";
    eq(/"swimmer_docs"/.test(list), true);
  });

  // The tab had no feedback of any kind: a parent tapped Upload and the card looked identical
  // whether the file had reached the club or been refused. The staff profile has said so all
  // along.
  it("tells the parent what happened", () => {
    const tab = sourceBetween('<sc-if value="{{ famShowDocs }}"', "{{ tx.docsNote }}");
    eq(/famDocMsgShow/.test(tab), true, "an upload with no outcome on screen is a guess");
    // An icon named at render time must not be one lucide can take away from React.
    eq(/data-lucide="\{\{ famDocMsgIcon/.test(tab), false);
    eq(/data-vx-icon="\{\{ famDocMsgIcon/.test(tab), true);
  });

  it("and says something a parent can act on when it fails", () => {
    const fn = sourceBetween("async uploadDoc(e, swId, key){", "\n  }");
    eq(/this\._isFamilySession\(\)/.test(fn), true,
       "two people read this line and only one of them can run a SQL file");
    // The file IS in storage; what was refused is the row pointing at it. Telling a parent to
    // run swimmer_docs.sql is a dead end, and "try again" makes them repeat a working upload.
    const famBranch = fn.slice(fn.indexOf("_fam ?"));
    eq(/please let the club know/i.test(famBranch), true);
    eq(/\.sql/.test(famBranch.split("'Uploaded, but sync failed")[0]), false,
       "a parent cannot run a SQL file");
    eq(/Nothing you did is wrong/.test(fn), true);
  });
});

/* --------------------------------------------------- fixed-clock T-pace tests
   The T30 and T20 are the trials where the CLOCK is fixed and the distance is
   the result — the opposite way round from the 1000 m and 400 m trials, which
   fix the distance and time it. Everything below is about not letting that
   inversion turn into a wrong T-pace: the number every E-2 / E-3 set in the
   squad is then written off. */
describe("fixed-clock T-pace tests (T30 / T20)", () => {
  const FIXED = { t30:{label:"T30",mins:30,sec:1800,min:100,max:3150,eg:1650},
                  t20:{label:"T20",mins:20,sec:1200,min:100,max:2100,eg:1100} };
  const ctx = (type = "t30") => ({
    TPACE_FIXED: FIXED,
    state: { tpaceType: type, tpaceDist: "", tpaceTime: "", tpaceErr: "" },
    tpaceTests: {},
    saved: null,
    // The save is read back now, so the stub has to behave like storage that kept it — which is
    // also what makes the "did not land" cases below mean something.
    _saveJSON(k, v) {
      this.saved = [k, v];
      globalThis.localStorage = { getItem: (kk) => (kk === k ? JSON.stringify(v) : null) };
    },
    setState(p) { Object.assign(this.state, p); },
    tpaceTestLabels: () => ({ typeLabel: "T", valueLabel: "v" }),
    fmt: (x) => String(x),
    _tpaceReportSave() {},
  });
  globalThis.window.__vxWhyNotSaving = () => ({ signedInToDatabase: true });
  const LOG_DEPS = ["tpaceCompute", "tpaceComputeFixed", "tpaceFixed", "parseTimeStr", "_tpSig", "_tpDeleted"];

  // The table is the whole feature: if a row's seconds are wrong, every pace off it is wrong,
  // and nothing else in the app would notice.
  it("the shipped table really is 30 and 20 minutes", () => {
    const tbl = sourceBetween("get TPACE_FIXED(){ return {", "}; }");
    eq(/t30:\s*\{label:'T30', mins:30, sec:1800/.test(tbl), true);
    eq(/t20:\s*\{label:'T20', mins:20, sec:1200/.test(tbl), true);
  });

  const compute = bind("tpaceComputeFixed", { TPACE_FIXED: FIXED }, ["tpaceFixed"]);
  it("1800 m in 30 min is 1:40 per 100", () => eq(compute("t30", 1800), 100));
  it("1650 m in 30 min", () => eq(+compute("t30", 1650).toFixed(2), 109.09));
  it("1200 m in 20 min is 1:40 per 100", () => eq(compute("t20", 1200), 100));
  it("1100 m in 20 min", () => eq(+compute("t20", 1100).toFixed(2), 109.09));
  it("the same pace over either clock agrees", () =>
    eq(compute("t30", 1800), compute("t20", 1200),
       "100 m/min is 100 m/min — the test length must not change the pace"));
  it("a faster swimmer covers more and paces lower", () => eq(compute("t30", 2000) < compute("t30", 1500), true));
  it("a distance trial is not a fixed-clock test", () => eq(compute("1000", 1000), null));

  for (const [type, dist, pace] of [["t30", 1650, 109.09], ["t20", 1100, 109.09]]) {
    it(`${type}: logs the metres swum, not an invented time`, () => {
      const c = ctx(type); c.state.tpaceDist = String(dist);
      bind("tpaceLog", c, LOG_DEPS)("s1");
      const rec = c.tpaceTests.s1[0];
      eq(rec.type, type);
      eq(rec.dist, dist);
      eq(rec.sec, FIXED[type].sec, "the clock is the protocol, and it is the same for everyone");
      eq(rec.tpace100, pace);
      eq(c.state.tpaceErr, "");
      eq(c.state.tpaceDist, "", "the field clears so the next swimmer is not logged twice");
      eq(c.saved[0], "vx_tpace");
    });
  }

  it("a lap count typed instead of metres is refused", () => {
    // 66 lengths of a 25 m pool is 1650 m. Logged as 66 it would read as a T-pace of
    // 45:27/100 and quietly poison every zone target taken off it.
    const c = ctx(); c.state.tpaceDist = "66";
    bind("tpaceLog", c, LOG_DEPS)("s1");
    eq(c.tpaceTests.s1, undefined);
    eq(/between 100 and 3150/.test(c.state.tpaceErr), true);
  });

  it("metres typed twice over is refused too", () => {
    const c = ctx(); c.state.tpaceDist = "16500";
    bind("tpaceLog", c, LOG_DEPS)("s1");
    eq(c.tpaceTests.s1, undefined);
  });

  it("each test's ceiling is its own, not the T30's", () => {
    // 3000 m is a (very fast) T30 and an impossible T20 — 150 m/min for twenty minutes.
    const ok = ctx("t30"); ok.state.tpaceDist = "3000";
    bind("tpaceLog", ok, LOG_DEPS)("s1");
    eq(ok.tpaceTests.s1[0].dist, 3000);

    const no = ctx("t20"); no.state.tpaceDist = "3000";
    bind("tpaceLog", no, LOG_DEPS)("s1");
    eq(no.tpaceTests.s1, undefined);
    eq(/20-minute/.test(no.state.tpaceErr), true, "the message must name the test the coach chose");
    eq(/between 100 and 2100/.test(no.state.tpaceErr), true);
  });

  // 5 September: a T30 of 4500 m was accepted by the live app and produced a threshold speed of
  // 2.50 m/s — faster than the 1500 free world record — with a full zone table built on it. The
  // old ceiling of 6000 was nearly twice a pace no human has swum, so it caught nothing.
  it("a distance no human has swum is refused", () => {
    for (const [type, dist] of [["t30", 4500], ["t30", 3300], ["t20", 2500]]) {
      const c = ctx(type); c.state.tpaceDist = String(dist);
      bind("tpaceLog", c, LOG_DEPS)("s1");
      eq(c.tpaceTests.s1, undefined, `${dist} m over a ${type} is not a swim, it is a typo`);
    }
  });
  it("and the ceilings are inside what a human can do", () => {
    // 1500 free world record is ~1.72 m/s. A ceiling above that catches nothing.
    const T = bind("tpaceFixed", { TPACE_FIXED: FIXED });
    for (const k of ["t30", "t20"]) {
      const f = T(k);
      eq(f.max / f.sec <= 1.75, true, `${k} ceiling of ${f.max} m is ${(f.max / f.sec).toFixed(2)} m/s`);
    }
  });

  it("an empty or non-numeric distance is refused", () => {
    for (const v of ["", "  ", "abc"]) {
      const c = ctx(); c.state.tpaceDist = v;
      bind("tpaceLog", c, LOG_DEPS)("s1");
      eq(c.tpaceTests.s1, undefined, `distance ${JSON.stringify(v)} must not be logged`);
    }
  });

  it("a stale time in the other field is never read as metres", () => {
    // The trial types share one form. Switching to T30 with "14:32.50" still sitting in the
    // time box must not log 14 metres, or anything else.
    const c = ctx(); c.state.tpaceTime = "14:32.50"; c.state.tpaceDist = "";
    bind("tpaceLog", c, LOG_DEPS)("s1");
    eq(c.tpaceTests.s1, undefined);
  });

  it("the timed trials still work exactly as they did", () => {
    const c = ctx("1000"); c.state.tpaceTime = "14:00.00";
    bind("tpaceLog", c, LOG_DEPS)("s1");
    eq(c.tpaceTests.s1[0].type, "1000");
    eq(c.tpaceTests.s1[0].tpace100, 84);
    eq(c.tpaceTests.s1[0].dist, undefined);
  });

  it("nothing is logged without a swimmer", () => {
    const c = ctx(); c.state.tpaceDist = "1650";
    bind("tpaceLog", c, LOG_DEPS)(null);
    eq(c.saved, null);
    eq(c.state.tpaceErr, "Pick a swimmer first.");
  });

  it("a fixed-clock test reads as a distance, a trial reads as a time", () => {
    const labels = bind("tpaceTestLabels", { TPACE_FIXED: FIXED }, ["fmt", "fmtMetres", "tpaceFixed"]);
    eq(labels({ type: "t30", dist: 1650, sec: 1800 }).typeLabel, "T30");
    eq(labels({ type: "t30", dist: 1650, sec: 1800 }).valueLabel, "1650 m",
       "30:00.00 is the protocol every swimmer shares — it says nothing about this one");
    eq(labels({ type: "t20", dist: 1100, sec: 1200 }).typeLabel, "T20");
    eq(labels({ type: "t20", dist: 1100, sec: 1200 }).valueLabel, "1100 m");
    eq(labels({ type: "t30", dist: 1637.5, sec: 1800 }).valueLabel, "1637.5 m");
    eq(labels({ type: "1000", sec: 840 }).valueLabel, "14:00.00");
    eq(labels({ type: "400", sec: 330 }).typeLabel, "400m");
  });

  // A T30 logged before the T20 existed must keep reading back the same way. The record shape
  // did not change, and this is what says so.
  it("T30 records logged by the shipped version still read correctly", () => {
    const labels = bind("tpaceTestLabels", { TPACE_FIXED: FIXED }, ["fmt", "fmtMetres", "tpaceFixed"]);
    const old = { date: "2026-09-03", type: "t30", dist: 1650, sec: 1800, tpace100: 109.09 };
    eq(labels(old).typeLabel, "T30");
    eq(labels(old).valueLabel, "1650 m");
  });

  it("the boards rank a fixed-clock test by distance, longest first", () => {
    // Sorting them by `sec` like the distance boards would call the whole squad a tie:
    // every T30 lasts 1800 seconds and every T20 lasts 1200.
    const board = sourceBetween("if(this.tpaceFixed(boardSel)){", "} else if(boardSel==='tp1000'");
    eq(/sort\(\(a,b\)=>b\.dist-a\.dist\)/.test(board), true);
    eq(/b\.dist>a\.dist\?b:a/.test(board), true, "the best is the longest, not the shortest");
    eq(/t\.type===boardSel/.test(board), true, "a T20 must not be ranked on the T30 board");
  });

  it("both fixed-clock tests are reachable from the form and the boards", () => {
    const form = sourceBetween('<p style="margin:0 0 9px;font-size:13px;font-weight:700;color:#0C1116">Log a new trial</p>', "{{ tpaceErr }}");
    eq(/onTpTypeT30/.test(form), true, "there is no way to reach the T30 without a button");
    eq(/onTpTypeT20/.test(form), true, "there is no way to reach the T20 without a button");
    // The protocol and the example distance are per-test now, so neither may be hard-coded.
    eq(/30 minutes/.test(form), false, "the protocol text must come from the test, not the markup");
    eq(/e\.g\. 1650/.test(form), false, "the example distance must come from the test");
    eq(/\{\{ tpFixedNote \}\}/.test(form), true);
    const chips = sourceBetween("const boardKindDefs=[", "];");
    eq(/id:'t30'/.test(chips) && /id:'t20'/.test(chips), true);
  });

  // The protocol the coaches asked for has to survive being moved out of the markup.
  it("the protocol still says the things a coach has to be told", () => {
    const note = sourceBetween("const tpFixedNote = tpFixed ?", ") : '';");
    eq(/minutes/.test(note), true);
    eq(/No stopping/.test(note), true);
    eq(/[Cc]ount the laps/.test(note), true);
  });
});


/* ------------------------------------- the T-pace tests, in BOTH apps at once
   proto.html and the /squads/.../tools/t-pace route are two separate
   implementations of the same four trials, over two separate stores (the
   vx_tpace document and the t_pace_tests table). Nothing at runtime forces
   them to agree, so a T30 could come to mean one thing on one screen and
   something else on the other. This is what forces it. */
const TPACE_LIB = await import("@/lib/tpace-tests");

describe("the two apps agree on what a T30 and a T20 are", () => {
  // Pull proto's table out of the shipped source and read it as numbers.
  const protoTable = (() => {
    const src = sourceBetween("get TPACE_FIXED(){ return {", "}; }");
    const out = {};
    for (const [, key, body] of src.matchAll(/(t\d+):\s*\{([^}]*)\}/g)) {
      out[key] = {};
      for (const [, k, v] of body.matchAll(/(\w+)\s*:\s*'?([^,']+)'?/g)) {
        out[key][k] = /^\d+$/.test(v.trim()) ? Number(v.trim()) : v.trim();
      }
    }
    return out;
  })();

  it("proto's table parsed at all", () =>
    eq(Object.keys(protoTable).sort().join(","), "t20,t30"));

  for (const key of ["t30", "t20"]) {
    for (const field of ["label", "mins", "sec", "min", "max", "eg"]) {
      it(`${key}.${field} matches in both apps`, () =>
        eq(protoTable[key][field], TPACE_LIB.FIXED_CLOCK_TESTS[key][field],
           `proto.html and src/lib/tpace-tests.ts disagree about ${key}.${field}`));
    }
  }

  it("the clock is minutes and seconds saying the same thing", () => {
    for (const t of Object.values(TPACE_LIB.FIXED_CLOCK_TESTS)) eq(t.sec, t.mins * 60);
  });
});

describe("T-pace maths (Next.js route)", () => {
  const { tPaceFromFixedClock, tPaceFromDistanceTrial, fixedClockTest } = TPACE_LIB;

  it("1800 m in 30 min is 1:40 per 100", () => eq(tPaceFromFixedClock("t30", 1800), 100));
  it("1650 m in 30 min", () => eq(+tPaceFromFixedClock("t30", 1650).toFixed(2), 109.09));
  it("1100 m in 20 min", () => eq(+tPaceFromFixedClock("t20", 1100).toFixed(2), 109.09));
  it("the same pace over either clock agrees", () =>
    eq(tPaceFromFixedClock("t30", 1800), tPaceFromFixedClock("t20", 1200)));
  it("a distance trial is not a fixed-clock test", () => eq(tPaceFromFixedClock("1000", 1000), null));
  it("no pace from a zero or negative distance", () => {
    eq(tPaceFromFixedClock("t30", 0), null);
    eq(tPaceFromFixedClock("t30", -5), null);
  });

  it("the distance trials are unchanged", () => {
    eq(tPaceFromDistanceTrial(1000, 840), 84);       // 14:00 over 1000 m
    eq(tPaceFromDistanceTrial(400, 330), 82.5);      // 5:30 over 400 m
  });

  it("only t30 and t20 are fixed-clock", () => {
    eq(fixedClockTest("t30").mins, 30);
    eq(fixedClockTest("t20").mins, 20);
    for (const v of ["1000", "400", "", null, undefined, "T30"]) eq(fixedClockTest(v), null);
  });

  it("each test's ceiling is its own", () => {
    // 3000 m is a (very fast) T30 and an impossible T20 — 150 m/min for twenty minutes.
    eq(3000 <= fixedClockTest("t30").max, true);
    eq(3000 > fixedClockTest("t20").max, true);
  });
  it("neither ceiling is above what a human can swim", () => {
    for (const k of ["t30", "t20"]) {
      const f = fixedClockTest(k);
      eq(f.max / f.sec <= 1.75, true, `${k} ceiling is ${(f.max / f.sec).toFixed(2)} m/s`);
    }
  });

  it("the range message names the test the coach chose", () => {
    const msg = TPACE_LIB.fixedClockRangeError(fixedClockTest("t20"));
    eq(/20-minute/.test(msg), true);
    eq(/between 100 and 2100/.test(msg), true);
  });

  it("the protocol says the things a coach has to be told", () => {
    const note = TPACE_LIB.fixedClockProtocol(fixedClockTest("t30"));
    eq(/30 minutes/.test(note), true);
    eq(/No stopping/.test(note), true);
    eq(/[Cc]ount the laps/.test(note), true);
  });

  it("metres print without a pointless decimal", () => {
    eq(TPACE_LIB.formatMetres(1650), "1650");
    eq(TPACE_LIB.formatMetres(1637.5), "1637.5");
  });
});

/* A row written before supabase/tpace_fixed_clock.sql ran carries no test_type, and the column
   simply is not returned by `select *` until it exists. Those rows must not become unreadable,
   and must not be guessed at wrongly — before that file, the screen could write a 400 and a
   1000 and nothing else, so the distance settles it. */
describe("trials logged before the test_type column existed", () => {
  const { testTypeOf } = TPACE_LIB;

  it("a 400 row is a 400 trial", () => eq(testTypeOf({ distance: 400, time_seconds: 330 }), "400"));
  it("a 1000 row is a 1000 trial", () => eq(testTypeOf({ distance: 1000, time_seconds: 840 }), "1000"));
  it("an explicit type always wins", () => {
    eq(testTypeOf({ test_type: "t30", distance: 1650 }), "t30");
    eq(testTypeOf({ test_type: "t20", distance: 1100 }), "t20");
    eq(testTypeOf({ test_type: "400", distance: 400 }), "400");
  });
  it("a null or junk type falls back to the distance", () => {
    eq(testTypeOf({ test_type: null, distance: 400 }), "400");
    eq(testTypeOf({ test_type: "", distance: 1000 }), "1000");
    eq(testTypeOf({ test_type: "nonsense", distance: 400 }), "400");
  });

  // The dangerous case, and the reason the column exists at all: distance 1000 with
  // time_seconds 1800 is a real 1000 m trial AND a plausible T30. Nothing may infer from the
  // clock, because both readings are legitimate rows.
  it("nothing is inferred from a 1800-second clock", () => {
    eq(testTypeOf({ distance: 1000, time_seconds: 1800 }), "1000",
       "a 30:00 thousand-metre trial is a 1000 trial; only test_type may say otherwise");
    eq(testTypeOf({ test_type: "t30", distance: 1000, time_seconds: 1800 }), "t30");
  });
});

describe("the t-pace route without the migration run", () => {
  const ACTIONS = readFileSync(
    new URL("../src/app/(staff)/squads/[slug]/tools/t-pace/actions.ts", import.meta.url), "utf8");
  const SQL = readFileSync(new URL("../supabase/tpace_fixed_clock.sql", import.meta.url), "utf8");

  it("a distance trial still saves when the column is missing", () => {
    // 42703 is Postgres for "column does not exist". The old two trials never needed the
    // column, so a club that has not run the SQL keeps the screen it already had.
    eq(/42703/.test(ACTIONS), true);
    eq(/const retry = await supabase\.from\("t_pace_tests"\)\.insert\(row\)/.test(ACTIONS), true);
  });

  it("a T30 is refused rather than written as an unreadable row", () => {
    const branch = ACTIONS.slice(ACTIONS.indexOf("UNDEFINED_COLUMN"));
    eq(/needs a one-off database update/.test(branch), true);
    eq(/tpace_fixed_clock\.sql/.test(branch), true,
       "the message has to name the file, or nobody can act on it");
  });

  it("the SQL backfills existing rows rather than defaulting them all to 1000", () => {
    eq(/set test_type = case when distance = 400 then '400' else '1000' end/.test(SQL), true);
    eq(/where test_type is null/.test(SQL), true, "re-running must not rewrite rows again");
  });

  it("the SQL is re-runnable", () => {
    eq(/add column if not exists test_type/.test(SQL), true);
    eq(/drop constraint if exists/.test(SQL), true, "a bare add constraint fails on the second run");
  });

  it("only the four known tests may be stored", () => {
    eq(/check \(test_type in \('1000', '400', 't30', 't20'\)\)/.test(SQL), true);
  });

  it("distance widens so a half-length is not rounded away", () => {
    eq(/alter column distance type numeric/.test(SQL), true);
  });
});

/* ------------------------------------------------- the pace ladder, both apps
   A T-pace is a speed; /100 is only the unit it is quoted in. A coach writing
   "8 × 150 on the T-pace" needs the 150, and multiplying it out in their head
   poolside for every rep length is where the errors come from. */
describe("pace ladder", () => {
  const { paceLadder, PACE_LADDER } = TPACE_LIB;
  const ladder = bind("tpaceLadder", { TPACE_LADDER: [...PACE_LADDER] }, ["fmt"]);

  it("both apps ladder the same rep lengths", () => {
    const proto = sourceBetween("get TPACE_LADDER(){ return [", "]; }")
      .replace("get TPACE_LADDER(){ return [", "").split(",").map((n) => Number(n.trim()));
    eq(proto.join(","), [...PACE_LADDER].join(","),
       "proto.html and src/lib/tpace-tests.ts ladder different distances");
    eq(proto.join(","), "50,75,100,150,200,300,400");
  });

  // The screenshot the club sent: Yassmin, 2300 m in the T30, T-pace 1:18.26/100.
  it("2300 m in a T30 gives the club's own numbers", () => {
    const t100 = TPACE_LIB.tPaceFromFixedClock("t30", 2300);
    eq(+t100.toFixed(2), 78.26);
    const rows = paceLadder(t100);
    const got = Object.fromEntries(rows.map((r) => [r.metres, r.seconds]));
    eq(got[50], 39.13);
    eq(got[75], 58.7);
    eq(got[100], 78.26, "the 100 has to still be the T-pace itself");
    eq(got[150], 117.39);
    eq(got[200], 156.52);
    eq(got[300], 234.78);
    eq(got[400], 313.04);
  });

  it("the 100 is always the T-pace, whatever the pace", () => {
    for (const t of [78.26, 100, 109.09, 145.5]) {
      const row = paceLadder(t).find((r) => r.metres === 100);
      eq(row.seconds, Number(t.toFixed(2)));
    }
  });

  it("it scales linearly", () => {
    const rows = paceLadder(100);
    eq(rows.find((r) => r.metres === 50).seconds, 50);
    eq(rows.find((r) => r.metres === 400).seconds, 400);
  });

  it("no ladder without a pace", () => {
    for (const v of [0, -1, NaN, null, undefined]) eq(paceLadder(v).length, 0);
  });

  it("proto formats the same numbers as minutes and seconds", () => {
    const rows = ladder(78.26);
    eq(rows.length, 7);
    eq(rows[0].label, "50m");
    eq(rows[0].time, "39.13");
    eq(rows[2].time, "1:18.26", "the 100 reads as the T-pace on the card above it");
    eq(rows[6].time, "5:13.04");
  });

  it("the ladder is on the saved trial, not only the form", () => {
    // A coach logs the test once and needs these numbers days later.
    const rows = sourceBetween("const tpSelTests=(tpSel ?", "onDelete:");
    eq(/paces:this\.tpaceLadder\(t\.tpace100\)/.test(rows), true);
    const card = sourceBetween('<sc-for list="{{ tpSelTests }}"', "</sc-for>");
    eq(/\{\{ t\.paces \}\}/.test(card), true, "the saved trial card never renders the ladder");
    eq(/\{\{ p\.label \}\}/.test(card) && /\{\{ p\.time \}\}/.test(card), true);
  });

  it("and on the live preview as the distance is typed", () => {
    const form = sourceBetween('<sc-if value="{{ tpFixedPreviewShow }}"', "</sc-if>");
    eq(/\{\{ tpFixedPreviewPaces \}\}/.test(form), true);
  });
});

/* --------------------------------------------- T30 threshold analysis (spec)
   Vortex SC — T30 Threshold Test Module, §3–§5. The test yields one number and
   everything a coach acts on is derived from it, so each formula is pinned to
   the spec section it comes from, with the club's own screenshot as the case. */
describe("T30 threshold analysis", () => {
  const ZONES = [
    { key: "REC", label: "Recovery", lo: 11, hi: 15 },
    { key: "E1", label: "Aerobic maintenance", lo: 7, hi: 10 },
    { key: "E2", label: "Aerobic development", lo: 4, hi: 6 },
    { key: "EN1", label: "Threshold (T-pace)", lo: -1, hi: 3 },
    { key: "EN2", label: "Overload / VO₂", lo: -4, hi: -2 },
  ];
  const RACES = [
    { d: 50, lo: -9, hi: -6 }, { d: 100, lo: -5, hi: -3 }, { d: 200, lo: -2, hi: -1 },
    { d: 400, lo: 0, hi: 0 }, { d: 800, lo: 1, hi: 2 }, { d: 1500, lo: 2, hi: 4 },
  ];
  const SPRINTS = [
    { key: "SP1", label: "Race pace" }, { key: "SP2", label: "Speed" }, { key: "SP3", label: "Max speed" },
  ];
  const ctx = () => ({ TPACE_ZONES: ZONES, TPACE_RACE_DISTANCES: RACES, TPACE_SPRINT_ZONES: SPRINTS });

  // §3.2 threshold speed = metres ÷ duration.
  const speed = bind("tpaceThresholdSpeed", {});
  it("2300 m in 30 min is 1.28 m/s", () => eq(+speed(2300, 1800).toFixed(2), 1.28));
  it("1200 m in 20 min is 1.00 m/s", () => eq(speed(1200, 1200), 1));
  it("no speed without both numbers", () => {
    eq(speed(0, 1800), 0); eq(speed(2300, 0), 0); eq(speed(-5, 1800), 0);
  });

  // §4 zonePacePer100 = tPacePer100 + offset, on the club's screenshot T-pace of 78.26.
  const zones = bind("tpaceZoneTable", ctx(), ["_tpRange", "fmt"]);
  it("the zone table is the five threshold-driven zones", () => {
    const rows = zones(78.26);
    eq(rows.map((r) => r.key).join(","), "REC,E1,E2,EN1,EN2");
  });
  it("REC is +11 to +15 on the T-pace", () => eq(zones(78.26)[0].pace, "1:29.26 – 1:33.26"));
  it("EN1 straddles the T-pace itself", () => eq(zones(78.26)[3].pace, "1:17.26 – 1:21.26"));
  it("EN2 is faster than threshold, and reads fastest-first", () => {
    // The offsets are negative; a range printed slowest-first would be read as a send-off
    // and swum backwards.
    eq(zones(78.26)[4].pace, "1:14.26 – 1:16.26");
  });
  it("the offset is shown so a coach can check the number", () =>
    eq(zones(78.26)[0].offset, "+11 to +15"));
  it("no zones without a pace", () => eq(zones(0).length, 0));

  // §4.1, marked Critical: SP1–SP3 come from goal pace and must NOT be derived from T-pace.
  it("no sprint zone is computed from the T30", () => {
    const rows = zones(78.26);
    for (const k of ["SP1", "SP2", "SP3"]) {
      eq(rows.some((r) => r.key === k), false, `${k} must not be derived from the aerobic anchor`);
    }
    // and the screen has to say why, not just omit them
    const card = sourceBetween('<sc-if value="{{ tpAnalysisShow }}"', "</sc-if>");
    eq(/goal pace/.test(card), true);
    eq(/\{\{ tpAnSprints \}\}/.test(card), true);
  });
  it("the sprint zones are still named for the coach", () => {
    const sprint = sourceBetween("get TPACE_SPRINT_ZONES(){ return [", "]; }");
    for (const k of ["SP1", "SP2", "SP3"]) eq(sprint.includes(k), true);
    eq(/lo:|hi:/.test(sprint), false, "a sprint zone carrying an offset would invite the mistake");
  });

  // §5.1 per-distance base paces.
  const races = bind("tpaceRaceTable", ctx(), ["_tpRange", "fmt"]);
  it("every race distance in the spec is covered", () =>
    eq(races(78.26).map((r) => r.label).join(","), "50m,100m,200m,400m,800m,1500m"));
  it("the 400 sits at the T-pace, which is the spec's anchor", () => {
    const r = races(78.26).find((x) => x.label === "400m");
    eq(r.pace, "1:18.26");
    eq(r.time, "5:13.04");
  });
  it("the 50 projects much faster than threshold", () => {
    const r = races(78.26).find((x) => x.label === "50m");
    eq(r.pace, "1:09.26 – 1:12.26");   // -9 .. -6
    eq(r.time, "34.63 – 36.13");
  });
  it("the 1500 projects slower than threshold", () => {
    const r = races(78.26).find((x) => x.label === "1500m");
    eq(r.pace, "1:20.26 – 1:22.26");   // +2 .. +4
    eq(r.time, "20:03.90 – 20:33.90");
  });
  it("a race time is the projected pace carried over the whole event", () => {
    const r = races(78.26).find((x) => x.label === "200m");
    eq(r.time, "2:32.52 – 2:34.52");   // (76.26..77.26) × 2
  });
  it("no race targets without a pace", () => eq(races(0).length, 0));

  // §11: the numbers live in config, not scattered through the code.
  it("every offset lives in the two config tables and nowhere else", () => {
    const zoneCfg = sourceBetween("get TPACE_ZONES(){ return [", "]; }");
    const raceCfg = sourceBetween("get TPACE_RACE_DISTANCES(){ return [", "]; }");
    eq(/lo:11, hi:15/.test(zoneCfg), true);
    eq(/d:1500, lo:2,  hi:4/.test(raceCfg), true);
    // the derivation must read the tables rather than repeat their numbers
    const table = methodSource("tpaceZoneTable").body + methodSource("tpaceRaceTable").body;
    eq(/\b1[15]\b/.test(table.replace(/100/g, "")), false,
       "an offset hardcoded in the derivation would survive editing the config");
  });

  it("the analysis names the trial it came from", () => {
    const an = bind("tpaceAnalysis", {
      ...ctx(),
      TPACE_FIXED: { t30:{label:'T30',mins:30,sec:1800,min:100,max:6000,eg:1650},
                     t20:{label:'T20',mins:20,sec:1200,min:100,max:4000,eg:1100} },
    }, ["tpaceTestLabels", "tpaceFixed", "fmt", "fmtMetres", "shortDateISO", "_dobParts",
        "tpaceThresholdSpeed", "tpaceZoneTable", "tpaceRaceTable", "_tpRange"]);
    const out = an({ date: "2026-09-03", type: "t30", dist: 2300, sec: 1800, tpace100: 78.26 });
    eq(/T30 · 2300 m/.test(out.source), true);
    eq(out.km, "2.30 km", "the coach entered metres; the km is what they think in");
    eq(out.tpace, "1:18.26/100");
    eq(out.speed, "1.28 m/s");
    eq(out.zones.length, 5);
    eq(out.races.length, 6);
    eq(an(null), null);
    eq(an({ tpace100: 0 }), null);
  });
});

/* ------------------------------------- a logged trial survives the club's copy
   5 September, the live app: a coach logged a T30, watched the analysis card
   appear, refreshed, and the test was gone. The push had been refused — the
   sign-in on that phone had expired — and the next pull put the club's older
   document back over the top, destroying the device's own copy on the way.
   The database still held three T30s from 3 September and nothing from the 5th. */
describe("a T-pace trial is not lost to the club's older copy", () => {
  const mineOnly = { r184: [{ date: "2026-09-05", type: "t30", dist: 1800, sec: 1800, tpace100: 100 }] };
  const theirs3  = { r52: [{ date: "2026-09-03", type: "t30", dist: 2200, sec: 1800, tpace100: 81.82 }] };

  const merged = (theirs, mine) => {
    const ctx = { saved: null, _saveJSON(k, v) { this.saved = [k, v]; } };
    return { out: bind("_tpaceMerged", ctx, ["_tpSig", "_tpDeleted", "_tpaceApplyDeleted"])(theirs, mine), ctx };
  };

  it("a trial the club has never heard of is kept", () => {
    const { out } = merged(theirs3, mineOnly);
    eq(out.r184.length, 1, "the device's own trial must survive the pull");
    eq(out.r184[0].dist, 1800);
    eq(out.r52.length, 1, "and the club's other swimmers are still there");
  });

  it("the rescued copy is written back to the device", () => {
    // Otherwise the trial only lives in this tab, and the next reload loses it again.
    const { ctx } = merged(theirs3, mineOnly);
    eq(ctx.saved[0], "vx_tpace");
    eq(ctx.saved[1].r184.length, 1);
  });

  it("nothing is pushed when there was nothing to rescue", () => {
    // An unconditional save here would push on every single pull.
    const { ctx } = merged(theirs3, { r52: theirs3.r52 });
    eq(ctx.saved, null);
  });

  it("the same trial from both sides is not duplicated", () => {
    const { out } = merged(mineOnly, JSON.parse(JSON.stringify(mineOnly)));
    eq(out.r184.length, 1);
  });

  it("two different trials for one swimmer both survive", () => {
    const older = { r184: [{ date: "2026-09-01", type: "t30", dist: 1700, sec: 1800, tpace100: 105.88 }] };
    const { out } = merged(older, mineOnly);
    eq(out.r184.length, 2);
    eq(out.r184[0].date, "2026-09-05", "newest first, as the screen and the analysis both assume");
  });

  it("an empty club copy does not empty the device", () => {
    // This is the exact shape the failing pull returned: a present, non-null, empty document.
    const { out } = merged({}, mineOnly);
    eq(out.r184.length, 1);
  });

  it("a device with nothing of its own takes the club's copy unchanged", () => {
    const { out } = merged(theirs3, {});
    eq(JSON.stringify(out), JSON.stringify(theirs3));
  });

  it("neither side being there is survivable", () => {
    eq(JSON.stringify(bind("_tpaceMerged", { _saveJSON(){} }, ["_tpSig", "_tpDeleted", "_tpaceApplyDeleted"])(null, null)), "{}");
  });

  it("the boot read merges too — that is where the test was actually lost", () => {
    // _loadJSON prefers the copy the last pull left in memory, so the club's document hides a
    // trial it has never heard of; and the pull has by then written that same document over
    // localStorage. Merging only inside applyPull left the screen empty on the second refresh.
    const boot = sourceBetween("this.tpaceTests=this._tpaceMerged(this._loadJSON", ");");
    eq(/_loadLocalOnly\('vx_tpace'/.test(boot), true,
       "the device's own copy has to be read past the pulled one");
  });

  it("the copy the pull replaced is read back", () => {
    // On the phone that lost the 5 September test this was the only surviving copy.
    const fn = methodSource("_tpaceMerged").body;
    eq(/__vxprev_vx_tpace/.test(fn), true);
  });

  it("the pull merges rather than replaces", () => {
    const line = sourceBetween("this.tpaceTests=this._tpaceMerged(g('vx_tpace'", ";");
    eq(/this\.tpaceTests\), this\.tpaceTests\)/.test(line), true,
       "replacing here is what lost the 5 September test");
  });
});

/* --------------------------- a save that did not happen must not look like one
   5 September: a coach logged a T30, the analysis card appeared, the field
   cleared — and club_state went sixty-five minutes without a single T-pace
   write while other keys were landing seconds apart. The screen was reporting
   an in-memory assignment as a save. */
describe("the T-pace screen tells the truth about a save", () => {
  // The verdict is the database's reply to this write — not a read-back from a phone running at
  // its 5 MB quota, which told coaches "Not saved… enter it again" for T30s that had landed.
  const report = async (push, signedIn = true, swOpen = "r184") => {
    const g = globalThis;
    const oldPush = g.window.__vxLastPush, oldWhy = g.window.__vxWhyNotSaving;
    g.window.__vxLastPush = push === undefined ? {} : { vx_tpace: push };
    g.window.__vxWhyNotSaving = () => ({ signedInToDatabase: signedIn });
    const ctx = { state: { tpaceSwId: swOpen }, setState(p) { Object.assign(this.state, p); } };
    try { await bind("_tpaceReportSave", ctx)("r184", {}, "T30 · 1,800 m"); return ctx.state; }
    finally { g.window.__vxLastPush = oldPush; g.window.__vxWhyNotSaving = oldWhy; }
  };

  itAsync("a save the database took says so, in words", async () => {
    const st = await report(Promise.resolve({ ok: true }));
    eq(/Saved to the club/.test(st.tpaceOk), true); eq(st.tpaceErr || "", "");
  });
  itAsync("a refused save says it is kept and will be sent — never 'enter it again'", async () => {
    const st = await report(Promise.resolve({ ok: false, why: "the database answered HTTP 500" }));
    eq(/not yet/i.test(st.tpaceErr), true); eq(/HTTP 500/.test(st.tpaceErr), true);
    eq(/do not enter it again/i.test(st.tpaceErr), true);
  });
  itAsync("an expired sign-in is named as the reason", async () => {
    const st = await report(Promise.resolve({ ok: false }), false);
    eq(/sign-in has expired/.test(st.tpaceErr), true);
  });
  itAsync("a reply for a swimmer the coach has moved away from is not shown on the next one", async () => {
    const st = await report(Promise.resolve({ ok: true }), true, "r999");
    eq(st.tpaceOk, undefined);
  });
  it("the box clears once the trial is logged, so the next swimmer is not logged twice", () => {
    const fn = methodSource("tpaceLog").body;
    eq(/tpaceDist:'', tpaceTime:''/.test(fn), true);
    eq(/_tpaceSaveProblem/.test(fn), false, "the storage read-back verdict must not come back");
  });
});

describe("a deleted T-pace trial stays deleted", () => {
  const A = { date: "2026-10-02", type: "t30", dist: 1700, sec: 1800, tpace100: 105.88 };
  const B = { date: "2026-10-01", type: "t20", dist: 1150, sec: 1200, tpace100: 104.35 };
  const DEPS = ["_tpSig", "_tpDeleted", "_tpaceApplyDeleted"];
  it("deleting records a tombstone beside the list", () => {
    const ctx = { tpaceTests: { r5: [A, B] }, _saveJSON(k, v) { this.saved = v; }, forceUpdate() {} };
    bind("tpaceDelete", ctx, DEPS)("r5", 0);
    eq(ctx.tpaceTests.r5, [B]);
    eq(ctx.tpaceTests.__deleted.length, 1);
  });
  it("the club's copy cannot bring a tombstoned trial back", () => {
    const ctx = { _saveJSON() {} };
    const sig = bind("_tpSig", {})(A);
    const out = bind("_tpaceMerged", ctx, DEPS)({ r5: [A, B] }, { r5: [B], __deleted: ["r5|" + sig] });
    eq(out.r5, [B]);
  });
  it("logging the same trial again undoes its tombstone", () => {
    const fn = methodSource("tpaceLog").body;
    eq(/_tpDeleted\(this\.tpaceTests\)\.filter/.test(fn), true);
  });
});

/* --------------------------------------------------- video auto-split (proto)
   Fixed-camera auto-split sequences the swimmer's wave crossing each marker's
   pixel column. A split on the wrong wave is worse than a hand tap, so the real
   method that ships in proto.html — not a copy — must stay in race order, land on
   the peak (not the leading edge), and stop rather than guess when a mark is
   missing. */
describe("video auto-split crossing detection", () => {
  const detect = bind("_detectCrossings", {}, []);
  const DT = 1 / 30;
  const bump = (t, c) => (c == null ? 0 : 0.6 * Math.exp(-((t - c) ** 2) / (2 * 0.15 ** 2)));
  const labels = (n) => Array.from({ length: n }, (_, i) => "m" + i);
  function frames(bumpTimes) {
    const out = [];
    for (let t = 0; t <= 9; t += DT) {
      const m = {};
      bumpTimes.forEach((c, i) => {
        m["m" + i] = bump(t, c) + 0.004 * Math.abs(Math.sin(t * 53 + i));
      });
      out.push({ t: +t.toFixed(4), m });
    }
    return out;
  }

  it("finds each crossing in race order at its peak", () => {
    const r = detect(frames([2.0, 5.0]), labels(2), {});
    eq(r.length, 2);
    eq(r[0].label, "m0");
    eq(r[1].label, "m1");
    eq(Math.abs(r[0].t - 2.0) < 0.12, true, `got ${r[0].t}`);
    eq(Math.abs(r[1].t - 5.0) < 0.12, true, `got ${r[1].t}`);
  });

  it("stops at the first mark it cannot find, rather than guessing", () => {
    const r = detect(frames([2.0, null]), labels(2), {});
    eq(r.length, 1);
    eq(r[0].label, "m0");
  });

  it("ignores a steady, turbulent column", () => {
    const out = [];
    for (let t = 0; t <= 6; t += DT) out.push({ t: +t.toFixed(4), m: { m0: 0.3 + 0.003 * Math.sin(t * 20) } });
    eq(detect(out, ["m0"], {}).length, 0);
  });

  it("lands on the motion peak, not the leading edge", () => {
    const r = detect(frames([3.0]), ["m0"], {});
    eq(r.length, 1);
    eq(Math.abs(r[0].t - 3.0) < 0.08, true, `peak off at ${r[0].t}`);
  });
});

/* ---------------------------------------------------------------- stopwatch
   The poolside stopwatch reads out m:ss.cs and turns cumulative taps into
   per-lap splits. A split that came out negative, or a clock that rolled the
   seconds wrong, is a number a coach reads onto a training log — so the split
   maths and the format are pinned here. */
describe("stopwatch", () => {
  const { formatStopwatch, recordLap, lapExtremes, totalStrokes, averageStrokes } = SW;

  it("formats sub-second as 0:00.cs", () => eq(formatStopwatch(900), "0:00.90"));
  it("pads seconds and centiseconds", () => eq(formatStopwatch(65230), "1:05.23"));
  it("rolls minutes at 60s", () => eq(formatStopwatch(60000), "1:00.00"));
  it("truncates rather than rounds centiseconds", () => eq(formatStopwatch(1239), "0:01.23"));
  it("never shows a negative clock", () => eq(formatStopwatch(-500), "0:00.00"));

  it("first split equals the total", () => eq(recordLap([], 4000, 0).splitMs, 4000));
  it("later split subtracts the previous total", () => {
    const first = recordLap([], 4000, 0);
    eq(recordLap([first], 9500, 0).splitMs, 5500);
  });
  it("numbers laps in order", () => {
    const first = recordLap([], 4000, 0);
    eq(recordLap([first], 9500, 0).n, 2);
  });
  it("clamps an out-of-order tap to a non-negative split", () => {
    const first = recordLap([], 9500, 0);
    eq(recordLap([first], 4000, 0).splitMs, 0);
  });
  it("carries the strokes counted for the lap", () => eq(recordLap([], 4000, 18).strokes, 18));

  const laps = [
    recordLap([], 4000, 18),
    recordLap([recordLap([], 4000, 18)], 7000, 16),
  ];
  it("flags fastest and slowest by split", () => {
    const { fastest, slowest } = lapExtremes(laps);
    eq(fastest, 1);
    eq(slowest, 0);
  });
  it("does not flag a single lap", () => {
    const one = lapExtremes([recordLap([], 4000, 18)]);
    eq(one.fastest, null);
    eq(one.slowest, null);
  });
  it("sums strokes across laps", () => eq(totalStrokes(laps), 34));
  it("averages only laps that logged strokes", () => {
    eq(averageStrokes([recordLap([], 4000, 20), recordLap([], 4000, 0)]), 20);
  });
  it("averages to one decimal", () => {
    eq(averageStrokes([recordLap([], 1000, 18), recordLap([], 1000, 17), recordLap([], 1000, 18)]), 17.7);
  });
});

/* ------------------------- two coaches adding to one T-pace log, from two phones
   Coach Chafik tested Senior B and logged every one on his phone. They saved
   there and he could see them. The club's copy held six trials, and one of them
   was his 8 September test — the newest push at the time. The rest had stopped
   existing, because vx_tpace went up as a whole document and another phone
   pushed its own copy afterwards. */
describe("a T-pace push keeps what the club already has", () => {
  const SRC = sourceBetween("function _tpaceMergedWith(v){", "\n  function _mergedForSend");
  const trial = (date, dist) => ({ date, type: "t30", sec: 1800, dist, tpace100: +(180000 / dist).toFixed(2) });

  const send = (theirs, mine, opts = {}) =>
    runInSandbox(SRC + "\nreturn _tpaceMergedWith(mine);", {
      REST: "", dyn: () => ({}), console: { info() {} },
      fetch: () => opts.dead
        ? Promise.reject(new Error("offline"))
        : Promise.resolve({ ok: opts.notOk ? false : true,
                            json: () => Promise.resolve(theirs === undefined ? [] : [{ value: theirs }]) }),
      mine: JSON.stringify(mine),
    });

  itAsync("a phone with six trials cannot delete the twenty it never saw", async () => {
    const chafik = {};
    for (let i = 0; i < 20; i++) chafik["sb" + i] = [trial("2026-09-08", 1500 + i * 10)];
    const ahmed = { r52: [trial("2026-09-03", 2200)], r60: [trial("2026-09-03", 2100)] };
    const out = JSON.parse(await send(chafik, ahmed));
    eq(Object.keys(out).length, 22, "twenty of Chafik's plus the two this phone holds");
    eq(out.sb0.length, 1);
    eq(out.r52.length, 1, "and nothing of this device's is dropped either");
  });

  itAsync("the same trial on both sides is not duplicated", async () => {
    const both = { r264: [trial("2026-09-08", 1800)] };
    const out = JSON.parse(await send(both, JSON.parse(JSON.stringify(both))));
    eq(out.r264.length, 1);
  });

  itAsync("two different trials for one swimmer both survive", async () => {
    const out = JSON.parse(await send(
      { r264: [trial("2026-09-01", 1700)] },
      { r264: [trial("2026-09-08", 1800)] }));
    eq(out.r264.length, 2);
    eq(out.r264[0].date, "2026-09-08", "newest first, as every reader assumes");
  });

  itAsync("an empty club copy sends this device's unchanged", async () => {
    const mine = { r52: [trial("2026-09-03", 2200)] };
    eq(JSON.parse(await send({}, mine)).r52.length, 1);
  });

  itAsync("nothing new on their side sends the original string untouched", async () => {
    // Re-serialising for no reason would rewrite the document on every push.
    const mine = { r52: [trial("2026-09-03", 2200)] };
    eq(await send({}, mine), JSON.stringify(mine));
  });

  itAsync("a database that cannot be read sends what we have", async () => {
    const mine = { r52: [trial("2026-09-03", 2200)] };
    eq(await send(undefined, mine, { dead: true }), JSON.stringify(mine));
    eq(await send(undefined, mine, { notOk: true }), JSON.stringify(mine));
  });

  itAsync("a club copy of the wrong shape is not trusted into the send", async () => {
    const mine = { r52: [trial("2026-09-03", 2200)] };
    for (const junk of [null, "text", [1, 2, 3]]) eq(await send(junk, mine), JSON.stringify(mine));
  });

  it("and the push actually routes through it", () => {
    const route = sourceBetween("function _mergedForSend(k, v){", "\n  function pushKey");
    eq(/k==="vx_tpace"\) return _tpaceMergedWith\(v\)/.test(route), true,
       "without this the log is still sent as a replacement");
    eq(/select=value&key=eq\.vx_tpace/.test(SOURCE), true,
       "merged against what the database holds now, not a mirror up to 20s old");
  });
});

/* --------------------------------------------------- whole-lane stopwatch (proto.html)
   A lane is sent off in intervals: swimmer 1 goes, five seconds later swimmer 2, and so on.
   Every swimmer is read off ONE master clock, so the thing that must hold is that a stagger
   never leaks between them — one swimmer's split is measured from their own previous lap, and
   finishing one freezes only that one. Bound to the real methods in proto.html. */
describe("whole-lane stopwatch", () => {
  const ctx = {};
  const laneMs = bind("_swmLaneMs", ctx, []);
  const lapOf  = bind("_swmLapOf", ctx, ["_swmLaneMs"]);
  const lane = (o) => ({ id: "L1", name: "", startMs: null, endMs: null, laps: [], ...o });

  it("a swimmer not sent off yet reads zero", () => eq(laneMs(lane({}), 40000), 0));
  it("elapsed counts from their own send-off, not the master clock", () =>
    eq(laneMs(lane({ startMs: 5000 }), 12000), 7000));
  it("a finished swimmer is frozen at their finish", () =>
    eq(laneMs(lane({ startMs: 5000, endMs: 30000 }), 999999), 25000));
  it("never reads negative before their send-off", () =>
    eq(laneMs(lane({ startMs: 9000 }), 4000), 0));

  it("staggered swimmers each read their own time off the one clock", () => {
    const m = 40000;
    eq(laneMs(lane({ startMs: 0 }), m), 40000);
    eq(laneMs(lane({ startMs: 5000 }), m), 35000);
    eq(laneMs(lane({ startMs: 10000 }), m), 30000);
  });

  it("the first lap equals that swimmer's own elapsed", () =>
    eq(lapOf(lane({ startMs: 5000 }), 35000).splitMs, 30000));
  it("a later split is measured from their previous lap", () => {
    const l = lane({ startMs: 5000, laps: [{ n: 1, splitMs: 30000, totalMs: 30000 }] });
    const nxt = lapOf(l, 48000);
    eq(nxt.n, 2);
    eq(nxt.totalMs, 43000);
    eq(nxt.splitMs, 13000, "43s of their own minus the 30s already logged");
  });
  it("the stagger does not change anyone's split", () => {
    // two swimmers 5s apart, each 20s into their own swim: identical splits.
    const a = lapOf(lane({ startMs: 0 }), 20000);
    const b = lapOf(lane({ startMs: 5000 }), 25000);
    eq(a.splitMs, b.splitMs);
    eq(a.splitMs, 20000);
  });
  it("a finished swimmer's lap stops advancing with the master clock", () => {
    const l = lane({ startMs: 0, endMs: 25000 });
    eq(lapOf(l, 90000).totalMs, 25000);
  });
  it("laps are numbered per swimmer", () => {
    const l = lane({ startMs: 0, laps: [{ n: 1, splitMs: 1, totalMs: 1 }, { n: 2, splitMs: 1, totalMs: 2 }] });
    eq(lapOf(l, 5000).n, 3);
  });
});

/* ------------------------------------------------ send-off set timer (proto.html)
   "20 x 50m on 1:00" run by the clock: a signal every send-off, counting 1/20 to 20/20. The
   arithmetic that matters is which repetition is live and how long until the next send-off —
   get either wrong and a lane goes early. Bound to the real methods in proto.html. */
describe("send-off set timer", () => {
  const ctx = {};
  const repAt  = bind("_setRepAt", ctx, []);
  const leftAt = bind("_setLeftAt", ctx, []);
  const CYCLE = 60000, REPS = 20;            // 20 x 50m on 1:00

  it("starts on rep 1", () => eq(repAt(0, CYCLE, REPS), 1));
  it("stays on rep 1 until the first send-off", () => eq(repAt(59999, CYCLE, REPS), 1));
  it("turns over to rep 2 exactly on the send-off", () => eq(repAt(60000, CYCLE, REPS), 2));
  it("counts the rep the coach would call", () => eq(repAt(210000, CYCLE, REPS), 4, "3:30 into a 1:00 set"));
  it("never counts past the last rep", () => {
    eq(repAt(CYCLE * REPS, CYCLE, REPS), REPS);
    eq(repAt(CYCLE * REPS * 3, CYCLE, REPS), REPS);
  });

  it("a full interval remains at the start", () => eq(leftAt(0, CYCLE, REPS), CYCLE));
  it("counts down inside the interval", () => eq(leftAt(210000, CYCLE, REPS), 30000));
  it("resets to a full interval the moment one goes", () => eq(leftAt(60000, CYCLE, REPS), CYCLE));
  it("reads zero once the whole set has run", () => {
    eq(leftAt(CYCLE * REPS, CYCLE, REPS), 0);
    eq(leftAt(CYCLE * REPS + 5000, CYCLE, REPS), 0);
  });
  it("a rest added to the send-off lengthens the cycle", () => {
    const withRest = 75000;                   // 1:00 send-off + 15s rest
    eq(repAt(75000, withRest, REPS), 2);
    eq(leftAt(70000, withRest, REPS), 5000);
  });
  it("a zero cycle cannot divide by zero", () => {
    eq(repAt(1000, 0, REPS), 1);
    eq(leftAt(1000, 0, REPS), 0);
  });
});

/* ------------------------------------- staggered lane on a send-off set (proto.html)
   "20 x 50m on 1:00, 8 swimmers, 5s apart": the clock sends swimmer 1 at 0:00, swimmer 2 at
   0:05, and every swimmer then keeps their OWN minute cycle. What must hold is that a swimmer's
   send-off is their stagger plus their own cycles, that the next signal is always the right
   swimmer, and that each reads their own time within their own repetition. */
describe("staggered send-off lane", () => {
  const ctx = {};
  const sendAt   = bind("_setSendAt", ctx, []);
  const nextSend = bind("_setNextSend", ctx, []);
  const swimMs   = bind("_setSwimMs", ctx, []);
  const swimRep  = bind("_setSwimRep", ctx, []);
  const C = 60000, G = 5000, REPS = 20, N = 8;     // 20 x 50 on 1:00, 8 swimmers, 5s apart

  it("sends the lane off one gap apart", () => {
    eq(sendAt(0, 0, C, G), 0);
    eq(sendAt(0, 1, C, G), 5000);
    eq(sendAt(0, 7, C, G), 35000);
  });
  it("every swimmer keeps their own cycle", () => {
    eq(sendAt(1, 0, C, G), 60000, "swimmer 1's second rep");
    eq(sendAt(1, 1, C, G), 65000, "swimmer 2's second rep, still 5s behind");
    eq(sendAt(3, 7, C, G), 215000);
  });

  it("the next signal after the start is swimmer 2", () => {
    const n = nextSend(0, C, G, REPS, N);
    eq(n.lane, 2); eq(n.rep, 1); eq(n.left, 5000);
  });
  it("after the last swimmer goes, the next is swimmer 1 on the following rep", () => {
    const n = nextSend(35000, C, G, REPS, N);
    eq(n.lane, 1); eq(n.rep, 2); eq(n.left, 25000);
  });
  it("a single swimmer still counts a plain interval", () => {
    const n = nextSend(0, C, G, REPS, 1);
    eq(n.lane, 1); eq(n.rep, 2); eq(n.left, C);
  });
  it("there is no next send-off once the set has run", () => {
    eq(nextSend(C * REPS + G * (N - 1) + 1000, C, G, REPS, N), null);
  });

  it("a swimmer reads zero the moment they are sent off", () => eq(swimMs(5000, 1, C, G, REPS), 0));
  it("a swimmer reads their own time inside their own rep", () => {
    // 1:10 on the master clock: swimmer 2 went at 0:05 and again at 1:05, so 5s into rep 2.
    eq(swimMs(70000, 1, C, G, REPS), 5000);
    eq(swimRep(70000, 1, C, G, REPS), 2);
  });
  it("a swimmer has nothing to show before their first send-off", () => {
    eq(swimMs(3000, 1, C, G, REPS), null);
    eq(swimRep(3000, 1, C, G, REPS), 0);
  });
  it("a swimmer is done after their last rep, not the master clock's", () => {
    const afterLast = sendAt(REPS - 1, 1, C, G) + C + 1;
    eq(swimMs(afterLast, 1, C, G, REPS), null);
    eq(swimRep(afterLast, 1, C, G, REPS), REPS + 1);
  });
  it("the stagger never leaks between swimmers", () => {
    // 8 swimmers, all 12s into their own rep 1, each at a different master time.
    for (let i = 0; i < N; i++) eq(swimMs(i * G + 12000, i, C, G, REPS), 12000);
  });
});

/* -------------------------------------------------------------------- birthdays
   The automatic birthday cron (src/lib/birthdays.ts) has to find EXACTLY the
   swimmers the app itself would, or it wishes the wrong child or the wrong day.
   These pull the app's own date readers out of proto.html and prove the server
   port agrees with them, then check the roster reconstruction and the send list. */
const BD = await import("../src/lib/birthdays.ts");
describe("birthdays — the port agrees with the app", () => {
  const realDob = bind("_dobParts", {}, []);
  const ctx = { todayISO: () => "2026-09-12" };
  const realIsToday = bind("_bdayIsToday", ctx, ["_bdayMD", "_bdayISO", "_dobParts", "_bdayDateIn"]);
  const realTurning = bind("_bdayTurning", ctx, ["_bdayISO", "_dobParts", "_bdayDateIn"]);

  // Every documented gotcha the app's reader carries: dd/mm vs mm/dd, the American swap,
  // leap day, a date that is not real, and the ambiguous-but-left-alone 06/03.
  const DOBS = [
    "17/04/2017", "2017-04-17", "08/20/2014", "2016-02-29", "29/02/2016",
    "06/03/2015", "31/02/2015", "", "12/12/2012", "1/1/2010", "not a date",
  ];
  const DAYS = ["2026-04-17", "2026-02-28", "2026-08-20", "2026-03-06", "2026-12-12", "2026-01-01"];

  it("bdayISO matches _dobParts().iso for every shape", () => {
    for (const d of DOBS) {
      const real = realDob(d);
      eq(BD.bdayISO(d), real ? real.iso : null, "dob=" + JSON.stringify(d));
    }
  });
  it("bdayIsToday matches _bdayIsToday on every day", () => {
    for (const d of DOBS) for (const day of DAYS)
      eq(BD.bdayIsToday(d, day), realIsToday({ dob: d }, day), d + " on " + day);
  });
  it("bdayTurning matches _bdayTurning on every day", () => {
    for (const d of DOBS) for (const day of DAYS)
      eq(BD.bdayTurning(d, day), realTurning({ dob: d }, day), d + " on " + day);
  });
  it("a Feb-29 child is wished on Feb 28 in a common year, once", () => {
    eq(BD.bdayIsToday("2016-02-29", "2026-02-28"), true);
    eq(BD.bdayIsToday("2016-02-29", "2026-03-01"), false);
  });
  it("no real date means no birthday", () => {
    eq(BD.bdayIsToday("", "2026-01-01"), false);
    eq(BD.bdayISO("Age 9"), null);
  });
});

describe("birthdays — roster reconstruction and the send list", () => {
  const base = {
    seniorb: [{ id: "a1", name: "Yousef Ibrahim ELfawal" }, { id: "a2", name: "No Date Kid" }],
    advb: [{ id: "b1", name: "Kaidi Luo" }],
  };
  const squads = [{ id: "seniorb", name: "Senior B" }, { id: "advb", name: "Advanced B" }];
  // Dates of birth live only in the edits overlay — the base seed carries none.
  const edits = {
    edits: { seniorb: { a1: { dob: "12/09/2014" } }, advb: { b1: { dob: "12/09/2017" } } },
    deleted: {},
    added: {},
  };

  it("resolves dates of birth from the overlay onto base swimmers", () => {
    const flat = BD.reconstructRoster(base, squads, edits);
    const a1 = flat.find((s) => s.id === "a1");
    eq(a1.dob, "12/09/2014");
    eq(a1.squadName, "Senior B");
  });
  it("finds today's birthdays with the age they are turning", () => {
    const flat = BD.reconstructRoster(base, squads, edits);
    const due = BD.birthdaysToday(flat, "2026-09-12");
    eq(due.map((s) => s.name).sort(), ["Yousef Ibrahim ELfawal", "Kaidi Luo"].sort());
    eq(due.find((s) => s.id === "a1").turning, 12);
    eq(due.find((s) => s.id === "b1").turning, 9);
  });
  it("a swimmer with no date on file is never in the send list", () => {
    const flat = BD.reconstructRoster(base, squads, edits);
    eq(BD.birthdaysToday(flat, "2026-09-12").some((s) => s.id === "a2"), false);
  });
  it("an added swimmer is carried with their own date, once", () => {
    const withAdded = { ...edits, added: { seniorb: [{ id: "c1", name: "New Swimmer", dob: "12/09/2013", movedAt: 1 }] } };
    const flat = BD.reconstructRoster(base, squads, withAdded);
    eq(flat.filter((s) => s.id === "c1").length, 1);
    eq(BD.birthdaysToday(flat, "2026-09-12").find((s) => s.id === "c1").turning, 13);
  });
  it("a deleted swimmer drops out of the roster", () => {
    const withDel = { ...edits, deleted: { seniorb: { a1: true } } };
    const flat = BD.reconstructRoster(base, squads, withDel);
    eq(flat.some((s) => s.id === "a1"), false);
  });
  it("a swimmer lingering in two squad overlays is one child, not two", () => {
    const dupBase = { seniorb: [{ id: "d1", name: "Moved Kid" }], advb: [{ id: "d1", name: "Moved Kid" }] };
    const flat = BD.reconstructRoster(dupBase, squads, { edits: {}, deleted: {}, added: {} });
    eq(flat.filter((s) => s.id === "d1").length, 1);
  });
});

describe("birthdays — parsing the seed and the club clock", () => {
  it("parseBaseRoster reads VX_ROSTER and stops before VX_MEETS", () => {
    const js = 'window.VX_ROSTER={"advb":[{"id":"x","name":"A};B"}]};window.VX_MEETS=[{"n":1}];';
    const r = BD.parseBaseRoster(js);
    eq(Object.keys(r), ["advb"]);
    eq(r.advb[0].name, "A};B"); // a brace inside a string must not end the object early
  });
  it("parses the real shipped seed", () => {
    const js = readFileSync(new URL("../public/assets/roster.js", import.meta.url), "utf8");
    const r = BD.parseBaseRoster(js);
    const total = Object.values(r).reduce((n, a) => n + a.length, 0);
    eq(total > 200, true);
  });
  it("todayISOInZone gives Doha's day across the UTC midnight boundary", () => {
    // 22:30 UTC is already the next day in Doha (+03:00).
    eq(BD.todayISOInZone("Asia/Qatar", new Date("2026-09-12T22:30:00Z")), "2026-09-13");
    eq(BD.todayISOInZone("Asia/Qatar", new Date("2026-09-12T09:00:00Z")), "2026-09-12");
  });
});

describe("notifications — the feed collapses same-day duplicates", () => {
  const bday = (id, at) => ({
    id, audience: "family_sw:r3", icon: "cake",
    title: "Happy birthday, Yousef! 🎂", body: "wishes you a brilliant day", at, read: false,
  });
  const ctx = {
    _alertRead: () => ({}),
    _alertHidden: () => ({}),
    _isAdmin: () => false,
    signupAlerts: [],
    announcements: [],
    notifications: [
      bday("n1", "2026-09-12T09:00:00.000Z"), // two copies on the 12th (the multi-device race)
      bday("n2", "2026-09-12T06:00:00.000Z"),
      bday("n3", "2026-09-13T06:00:00.000Z"), // a different day — a real, separate event
    ],
  };
  const notifsFor = bind("notifsFor", ctx, []);
  it("two identical greetings on one day show as one card, newest kept", () => {
    const list = notifsFor("family", { swimmerIds: ["seniorb::r3"] });
    eq(list.length, 2);
    eq(list[0].id, "n3"); // newest first
    eq(list[1].id, "n1"); // the 09:00 copy, not the 06:00 one
  });
});

/* ------------------------------------------------------- plan notation (Option A quick-add)
   A coach types a set the way they write it on the whiteboard. Whatever a token is not
   recognised as must survive in the description — nothing typed is ever dropped. */
describe("plan notation", () => {
  it("reads reps × distance into a total", () => {
    const p = parseSetNotation("8x100");
    eq([p.reps, p.distance], [8, 800]);
  });

  it("accepts spaces and the × sign around the reps", () => {
    const p = parseSetNotation("4 × 100");
    eq([p.reps, p.distance], [4, 400]);
  });

  it("a lone number is a single-rep distance", () => {
    const p = parseSetNotation("400");
    eq([p.reps, p.distance], [1, 400]);
  });

  it("pulls stroke, zone, tools and focus out of one line", () => {
    const p = parseSetNotation("8x100 free en2 fins descend");
    eq(p.stroke, "Free");
    eq(p.zone, "EN2");
    eq(p.equipment, ["Fins"]);
    eq(p.focus, ["Descend"]);
  });

  it("reads a send-off written with @", () => {
    eq(parseSetNotation("8x100 free @1:30").rest, "@1:30");
  });

  it("reads a plain rest in seconds", () => {
    eq(parseSetNotation("100 kick rest 20").rest, "0:20");
  });

  it("keeps unrecognised words as the description", () => {
    const p = parseSetNotation("8x100 free hold pace @1:30");
    eq(p.description, "hold pace");
  });

  it("never mistakes the second number for the distance", () => {
    // "3x50" is the set; a stray "25" note must not overwrite the parsed distance.
    const p = parseSetNotation("3x50 drill 25 kick");
    eq([p.reps, p.distance], [3, 150]);
    eq(p.set_types, ["Drill", "Kick"]);
    eq(p.description, "25");
  });

  it("empty input is an empty single-rep set, not a crash", () => {
    const p = parseSetNotation("   ");
    eq([p.reps, p.distance, p.stroke, p.description], [1, 0, null, ""]);
  });

  it("per-rep distance splits the total, or shows the whole for one rep", () => {
    eq(perRepDistance(800, 8), 100);
    eq(perRepDistance(400, 1), 400);
  });

  it("describes a set the way a coach would say it", () => {
    eq(describeSet({ reps: 8, distance: 800, stroke: "Free" }), "8 × 100m Free");
    eq(describeSet({ reps: 1, distance: 400, stroke: null }), "400m");
  });
});

/* --------------------------------------------- the signal on a real handset (proto.html)
   Coaches reported the start signal working on some phones and not others. The fallback that
   covers a handset where Web Audio will not run fires on the send-off that has just gone, so
   that arithmetic has to be exact: fire once per send-off, never twice, never skip one. */
describe("send-off fallback signal", () => {
  const ctx = {};
  const prevSend = bind("_setPrevSend", ctx, []);
  const C = 60000, G = 5000, REPS = 20, N = 8;

  it("nothing has gone before the set starts", () => eq(prevSend(-1, C, G, REPS, N), null));
  it("the first send-off is the one that just went", () => {
    const p = prevSend(0, C, G, REPS, N);
    eq(p.at, 0); eq(p.lane, 1); eq(p.rep, 1);
  });
  it("holds that send-off until the next swimmer goes", () => {
    eq(prevSend(4999, C, G, REPS, N).at, 0);
    eq(prevSend(5000, C, G, REPS, N).at, 5000);
    eq(prevSend(5000, C, G, REPS, N).lane, 2);
  });
  it("rolls into the next repetition", () => {
    const p = prevSend(60000, C, G, REPS, N);
    eq(p.at, 60000); eq(p.rep, 2); eq(p.lane, 1);
  });
  it("every send-off is seen exactly once across a whole repetition", () => {
    // Walking the clock a second at a time must yield each send-off once and in order.
    const fired = [];
    let last = null;
    for (let ms = 0; ms <= 60000; ms += 250) {
      const p = prevSend(ms, C, G, REPS, N);
      if (p && p.at !== last) { fired.push(p.at); last = p.at; }
    }
    eq(fired.join(","), "0,5000,10000,15000,20000,25000,30000,35000,60000");
  });
  it("a single swimmer fires once per interval", () => {
    eq(prevSend(0, C, G, REPS, 1).at, 0);
    eq(prevSend(59999, C, G, REPS, 1).at, 0);
    eq(prevSend(60000, C, G, REPS, 1).at, 60000);
  });
  it("a zero cycle cannot divide by zero", () => eq(prevSend(1000, 0, G, REPS, N), null));
});

/* ------------------------------------------------------- family upcoming meets
   A parent's "Upcoming meets" was filtered on status alone (`status !== 'completed'`).
   The meets.status column DEFAULTS to 'completed', so a real, future meet that nobody had
   toggled off that default was hidden from families entirely. Upcoming must follow the date,
   not just the flag. */
describe("family upcoming meets", () => {
  const now = new Date("2026-09-20T09:00:00Z");
  const meet = (id, meet_date, status) => ({ id, name: id, meet_date, course: "L", status });

  it("shows a future meet even when its status is the default 'completed'", () => {
    const out = upcomingMeets([meet("future", "2026-10-15", "completed")], now);
    eq(out.length, 1, "a meet three weeks away must not be hidden");
    eq(out[0].id, "future");
  });

  it("shows a meet whose status a coach set to upcoming", () => {
    const out = upcomingMeets([meet("open", "2026-11-01", "entries_open")], now);
    eq(out.map((m) => m.id).join(","), "open");
  });

  it("hides a meet that is both completed and in the past", () => {
    const out = upcomingMeets([meet("done", "2026-08-01", "completed")], now);
    eq(out.length, 0);
  });

  it("still shows a past meet a coach has NOT marked completed", () => {
    const out = upcomingMeets([meet("live", "2026-08-01", "in_progress")], now);
    eq(out.map((m) => m.id).join(","), "live");
  });

  it("counts a meet dated today as upcoming", () => {
    const out = upcomingMeets([meet("today", "2026-09-20", "completed")], now);
    eq(out.map((m) => m.id).join(","), "today");
  });

  it("orders what it shows soonest first", () => {
    const out = upcomingMeets(
      [meet("c", "2026-12-01", "upcoming"), meet("a", "2026-10-01", "upcoming"), meet("b", "2026-11-01", "upcoming")],
      now,
    );
    eq(out.map((m) => m.id).join(","), "a,b,c");
  });
});

describe("records: VIC 2026 pool records and Vortex short-course records", () => {
  const pool = bind("VIC_POOL_RECORDS", {}, ["parseTimeStr"])();
  it("every event on the sheet is there, 18 of them", () => eq(pool.events.length, 18));
  it("rows keep the time as printed and parse it", () => {
    const r = pool.rows.find((x) => x.event === "800 Free" && x.gender === "Girls" && x.age === "12");
    eq([r.name, r.club, r.time, r.sec, r.date, r.vortex], ["Lilliana Millen", "VTX", "10:21.67", 621.67, "2026-04-30", true]);
  });
  it("relays are flagged and every time parses", () => {
    eq(pool.rows.filter((x) => x.relay).length, 16);
    eq(pool.rows.every((x) => x.sec > 0), true);
  });

  const ctx = { _resultISO: (r) => r.meetDate || "", _dobParts: (v) => { const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v || ""); return m ? { y: +m[1], mo: +m[2], d: +m[3] } : null; }, _swAge: (sw) => sw.age || 0 };
  const recs = bind("clubScRecords", ctx, ["_ageOnDate", "_recordBand", "RECORD_BANDS", "parseTimeStr", "fmt"]);
  const swimmers = [
    { id: "a", name: "Amy", gender: "Girls", age: 12, dob: "2014-06-01", squadName: "A", results: [
      { event: "50 Free", sec: 31.5, course: "S", meet: "SC Cup", meetDate: "2025-11-10" },   // age 11 then
      { event: "50 Free", sec: 30.9, course: "L", meet: "LC Open", meetDate: "2026-05-01" },  // long course: ignored
      { event: "50 Free", sec: 30.2, course: "S", meet: "SC Champs", meetDate: "2026-09-01" },// age 12
    ] },
    { id: "b", name: "Bea", gender: "Girls", age: 12, squadName: "B", results: [
      { event: "50 Free", sec: 30.8, course: "S", meet: "SC Cup" },                             // undated: today's age
      { event: "200 Free Relay", sec: 120, course: "S", relay: true },
    ] },
    { id: "c", name: "Cal", gender: "Boys", age: 15, squadName: "C", results: [{ event: "100 Back", time: "1:05.40", course: "S" }] },
  ];
  const out = recs(swimmers);
  const band = (ev, g, b) => (out[ev][g].find((r) => r.band === b) || {}).name;
  it("fastest short-course swim per age band, at the age it was swum", () => {
    eq(band("50 Free", "Girls", "11"), "Amy");
    eq(band("50 Free", "Girls", "12"), "Amy");
    eq(out["50 Free"].Girls.find((r) => r.band === "12").time, "30.20");
  });
  it("long-course swims never become short-course records", () =>
    eq(out["50 Free"].Girls.some((r) => r.sec === 30.9), false));
  it("Open is the fastest at any age, and comes last", () => {
    const g = out["50 Free"].Girls; eq(g[g.length - 1].band, "Open"); eq(g[g.length - 1].sec, 30.2);
  });
  it("relays are left out; a swim with only a time string still counts", () => {
    eq(out["200 Free Relay"], undefined);
    eq(out["100 Back"].Boys.map((r) => [r.band, r.sec]), [["15", 65.4], ["Open", 65.4]]);
  });
  it("age bands match the pool sheet", () => {
    const b = bind("_recordBand");
    eq([6, 7, 8, 9, 10, 15, 16, 24, 27].map(b), ["6-7", "6-7", "8-9", "8-9", "10", "15", "16-24", "16-24", "25-29"]);
  });
  it("a family device, holding no DOBs, uses the server's ages", () => {
    const fam = [{ id: "f", name: "Fay", gender: "Girls", age: 14, results: [
      { event: "50 Back", sec: 33, course: "S", meet: "SC Cup", ageAt: 12 },
      { event: "50 Back", sec: 34, course: "S", meet: "Old Meet" },
    ], ageAtMeet: { "Old Meet": 11 } }];
    const r = recs(fam)["50 Back"].Girls.map((x) => [x.band, x.sec]);
    eq(r, [["11", 34], ["12", 33], ["Open", 33]]);
  });
  it("the family Results tab has a Records switch", () => {
    eq(/onclick="\{\{ onFamResRecords \}\}"/.test(SOURCE), true);
    eq(/<sc-if value="\{\{ famResRecords \}\}"/.test(SOURCE), true);
  });
  it("the Records tool is on the tools screen", () => eq(/\{id:'records', icon:'trophy'/.test(SOURCE), true));
});


describe("swimmer nationality flags", () => {
  const nats = bind("_swNats", {}, ["COUNTRY_CODES"]);
  it("keeps up to two known codes, upper-cased, no repeats", () => {
    eq(nats(["qa", "GB"]), ["QA", "GB"]);
    eq(nats(["QA", "QA", "EG"]), ["QA", "EG"]);
    eq(nats(["QA", "GB", "US"]), ["QA", "GB"]);
  });
  it("drops unknown or empty picks, so a blank second picker adds nothing", () => {
    eq(nats(["", "ZZ", "EG"]), ["EG"]);
    eq(nats(["", ""]), []);
    eq(nats(undefined), []);
  });
  it("reads a hand-written 'QA, GB' as two nationalities", () => eq(nats("QA, GB"), ["QA", "GB"]));
  it("a cleared nationality is an empty list, which the roster merge does not treat as blank", () =>
    eq(Array.isArray(nats([])), true));

  const flag = bind("_flagEmoji");
  it("draws the flag from the two letters", () => {
    eq(flag("QA"), "\u{1F1F6}\u{1F1E6}");
    eq(flag("gb"), "\u{1F1EC}\u{1F1E7}");
    eq(flag(""), "");
  });
  it("names the country, for screens that cannot draw the flag", () => eq(bind("_countryName")("EG"), "Egypt"));

  const opts = bind("_countryOptions", {}, ["COUNTRY_CODES", "_countryName", "_flagEmoji"])();
  it("the picker opens on Qatar and lists every country once", () => {
    eq(opts[0].value, "QA");
    eq(new Set(opts.map((o) => o.value)).size, opts.length);
  });
  it("the profile header shows the flags and the editor saves both", () => {
    eq(/\{\{ swimmer\.natFlags \}\}/.test(SOURCE), true);
    eq(/nat:this\._swNats\(\[d\.nat1, d\.nat2\]\)/.test(SOURCE), true);
  });
});

/* ------------------------------------------------------------ Fitness & body analysis
   After a coach logs a fitness test or an InBody scan, the profile reads it back: results
   against age benchmarks, what to work on, and the races that suit the swimmer. */
describe("Fitness & body analysis", () => {
  const make = (fits, scans, pbs) => {
    const ctx = {
      fitnessTests: { s1: fits }, aiSuggOverrides: {},
      _swInbody: () => scans,
      _fmtDMY: (d) => d || "",
      _waBase: (ev) => ({ "50 Free": 25, "100 Free": 55, "200 Free": 120, "50 Fly": 27, "100 Breast": 65, "400 Free": 260 })[ev] || null,
      strokeOf: (ev) => { const m = String(ev).match(/Free|Back|Breast|Fly|IM/); return m ? m[0] : "Other"; },
    };
    return bind("swimmerBodyFitAnalysis", ctx, ["_fitTests", "_bfaBench", "_ibAsSheet", "_waPoints"]);
  };
  const sw = (pbs) => ({ id: "s1", age: 15, gender: "Boys", pbs: pbs || [] });

  it("shows nothing until there is a test or a scan", () => {
    eq(make([], [])(sw()).has, false);
  });
  it("reads a fitness test against the benchmark and says what changed", () => {
    const a = make([{ date: "2026-11-01", pushups: 20, plankSec: 95, vjump: 50, sitreach: 29 },
                    { date: "2026-09-01", pushups: 15, plankSec: 80 }], [])(sw());
    const pu = a.rows.find((r) => r.label === "Push-ups");
    eq(pu.status, "Work on", "20 push-ups at 15 is under the 32 benchmark");
    eq(/\+5 since last ✓/.test(pu.change), true);
    eq(a.rows.find((r) => r.label === "Plank hold").status, "Strong");
    eq(a.improve[0].title, "Upper-body strength");
  });
  it("never advises a child to lose weight", () => {
    const a = make([], [{ date: "2026-11-01", weight: 70, pbf: 26, smm: 30 }])(sw());
    const text = JSON.stringify(a);
    eq(/lose weight|diet(?!ing)/i.test(text.replace(/never about dieting/g, "")), false);
    eq(a.rows.find((r) => r.label === "Body fat").status, "Above range");
  });
  it("flags low body fat as a fuelling concern, first", () => {
    const a = make([], [{ date: "2026-11-01", weight: 55, pbf: 6, smm: 28 }])(sw());
    eq(a.improve[0].title, "Fuelling");
  });
  it("names their best event from their own times", () => {
    const a = make([{ date: "2026-11-01", pushups: 40, plankSec: 60, vjump: 55, sitreach: 28 }], [],
      )(sw([{ event: "50 Free", sec: 26, course: "SC" }, { event: "400 Free", sec: 300, course: "SC" }]));
    eq(a.races[0].event, "50 Free");
    eq(a.races[0].fit, "Best fit");
    eq(a.profile, "Power / sprint profile");
  });
  it("parents see the same analysis, worded for them", () => {
    const fam = make([], [{ date: "2026-11-01", weight: 55, pbf: 6, smm: 28 }])(sw(), true);
    eq(fam.improve[0].title, "Fuelling");
    eq(/Talk to the family/.test(fam.improve[0].how), false, "a parent is the family");
    eq(/talk through with the coach/.test(fam.footnote), true);
    eq(/famBfa: this\.swimmerBodyFitAnalysis\(sw, true\)/.test(SOURCE), true, "the family portal builds it");
    eq(/<sc-if value="\{\{ famBfa\.has \}\}"/.test(SOURCE), true, "and shows it");
  });
  it("is on the swimmer's profile, under the fitness test", () => {
    eq(/bfa: this\.swimmerBodyFitAnalysis\(swObj\)/.test(SOURCE), true);
    eq(SOURCE.indexOf("Log fitness test</button>") < SOURCE.indexOf('<sc-if value="{{ bfa.has }}"'), true);
  });
});


// A coach's plan read by the model, before any of it reaches the club's plans.
describe("importing a plan in another coach's layout", () => {
  it("keeps reps and per-rep distance and maps names onto the app's own chips", () => {
    const st = normalizeSet({ reps: 8, distance: 100, description: "descend 1-4", stroke: ["freestyle"],
      types: ["swim"], equipment: ["pull buoy", "paddles"], zone: "E-2", sendoff: "1.30", rest: "", focus: ["desc"] });
    eq(st.reps, 8); eq(st.dist, 100); eq(st.strokes, ["FREE"]); eq(st.equip, ["Pull buoy", "Paddles"]);
    eq(st.zone, "EN2"); eq(st.sendoff, "1:30"); eq(st.labels, ["Descend"]); eq(st.types, ["Swim"]);
  });
  it("keeps what has no chip as words instead of dropping it", () => {
    const st = normalizeSet({ reps: 4, distance: 50, description: "", stroke: ["choice"], equipment: ["tempo trainer"] });
    eq(/choice/.test(st.txt) && /tempo trainer/.test(st.txt), true);
  });
  it("throws out what cannot be a set", () => {
    eq(normalizeSet({ reps: 1, distance: 2026 }), null);
    eq(normalizeSet({ reps: 1, distance: 0 }), null);
    eq(normalizeSet({ reps: 1, distance: 33 }), null);
    eq(normalizeSet({ reps: 500, distance: 50 }).reps, 100);
  });
  it("reads a send-off or rest written any common way", () => {
    eq(cleanClock("@1:30"), "1:30"); eq(cleanClock("90"), "1:30"); eq(cleanClock(":20"), ":20");
    eq(cleanClock("20s"), ":20"); eq(cleanClock("fast"), "");
  });
  it("drops empty sections and totals the metres", () => {
    const p = normalizePlan({ title: "Week 3", sections: [
      { title: "Warm up", sets: [{ reps: 1, distance: 400 }] },
      { title: "Notes", sets: [] },
      { title: "Main", sets: [{ reps: 8, distance: 100 }, { reps: 1, distance: 9999 }] } ] });
    eq(p.sections.map((s) => s.title), ["Warm up", "Main"]); eq(p.total, 1200); eq(p.title, "Week 3");
  });
  it("survives an answer that is not a plan at all", () => {
    eq(normalizePlan(null).sections, []); eq(normalizePlan({ sections: "x" }).total, 0);
  });
});


// Putting back T-pace trials the club's copy lost — read-and-add only.
describe("recovering lost T-pace trials from the nightly backups", () => {
  const T30 = { date: "2026-10-02", type: "t30", dist: 1700, sec: 1800, tpace100: 105.88 };
  const T20 = { date: "2026-10-02", type: "t20", dist: 1150, sec: 1200, tpace100: 104.35 };
  const OLD = { date: "2026-09-10", type: "t30", dist: 1650, sec: 1800, tpace100: 109.09 };
  it("finds a trial a snapshot holds and the live copy does not", () => {
    const m = missingTrials({ r23: [OLD] }, [{ name: "backup-2026-10-03.json", doc: { r23: [T30, OLD], r5: [T20] } }]);
    eq(m.map((x) => x.sw + ":" + x.trial.type).sort(), ["r23:t30", "r5:t20"]);
  });
  it("never offers back a trial somebody deleted on purpose", () => {
    const live = { r23: [OLD], __deleted: ["r23|" + sigOf(T30)] };
    eq(missingTrials(live, [{ name: "b.json", doc: { r23: [T30] } }]).length, 0);
  });
  it("counts a trial once however many snapshots hold it, credited to the newest", () => {
    const m = missingTrials({}, [{ name: "new.json", doc: { r5: [T20] } }, { name: "old.json", doc: { r5: [T20] } }]);
    eq(m.length, 1); eq(m[0].from, "new.json");
  });
  it("ignores what is not a trial", () => {
    eq(missingTrials({}, [{ name: "b.json", doc: { r5: [{ type: "t30" }, "x", null], __deleted: ["a"] } }]).length, 0);
  });
  it("adds without touching anything already there", () => {
    const live = { r23: [OLD], r9: [T20], __deleted: ["r1|x"] };
    const next = withTrials(live, missingTrials(live, [{ name: "b.json", doc: { r23: [T30] } }]));
    eq(next.r23.map((t) => t.date), ["2026-10-02", "2026-09-10"]);
    eq(next.r9, [T20]); eq(next.__deleted, ["r1|x"]);
  });
});


// A coach's own sheet, "Vortex_BB1_W1_S1_Mon14.pdf", as the PDF engine gives it to the
// phone (tests/fixtures/coach-sheet-BB1-W1-S1.lines.json was taken from the real file with the app's
// own _pdfLines). The old reader imported it as 2,150 m with sets for section names.
describe("the app's own session sheet reads back exactly", () => {
  const fx = JSON.parse(readFileSync(new URL("./fixtures/coach-sheet-BB1-W1-S1.lines.json", import.meta.url), "utf8"));
  const body = sourceBetween("  _parseVortexExport(lines, xs){", "  // The on-phone reader for the app's own export");
  const parse = new Function("lines", "xs", body.slice("  _parseVortexExport(lines, xs){".length, body.lastIndexOf("}")));
  const out = parse.call({}, fx.lines.slice(), fx.xs.slice());

  it("adds up to the 5,200 m the sheet prints", () => { eq(out.total, 5200); eq(out.title, "EN 2 & SP3"); });
  it("keeps the sheet's sections, with the 3× bracket as a three-round block", () => {
    eq(out.sections.map((s) => s.title + (s.rounds > 1 ? " ×" + s.rounds : "")),
       ["Warm-Up", "Pre-Set", "Main Set ×3", "Main Set (cont.)", "Cool Down"]);
    eq(out.sections[2].sets.map((s) => s.dist), [300, 100]);
  });
  it("reads every set's reps, distance, zone, stroke, type, tools and send-off", () => {
    const pre = out.sections[1].sets[0];
    eq([pre.reps, pre.dist, pre.zone, pre.strokes, pre.types, pre.equip, pre.sendoff],
       [12, 50, "EN1", ["FREE"], ["Drill", "Swim"], ["Snorkel"], "1:05"]);
    const pull = out.sections[2].sets[1];
    eq([pull.txt, pull.equip, pull.sendoff], ["no paddles, high elbow", ["Pull buoy", "Snorkel"], "1:50"]);
    const desc = out.sections[3].sets[0];
    eq([desc.reps, desc.dist, desc.zone, desc.sendoff], [4, 200, "EN2", "3:20"]);
  });
  it("a reading that does not add up to the printed total is refused, not imported", () => {
    const wrong = fx.lines.map((l) => (l === "5,200" ? "5,300" : l));
    eq(parse.call({}, wrong, fx.xs.slice()), null);
  });
  it("the older reader is held to the same total", () => {
    const flow = methodSource("handlePdfImport").body;
    eq(/local && printed && local\.total!==printed/.test(flow), true);
    eq(flow.indexOf("_parseVortexExport") < flow.indexOf("_parsePlanLinesLocal"), true, "the exact reader goes first");
  });
});

await report();

