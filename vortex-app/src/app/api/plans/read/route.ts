// Read a coach's own session plan — any layout — into this app's sets.
//
// The Plans screen's "Import plan from PDF" understood exactly two layouts: this app's own export
// and one older format. Every coach who arrived with a plan of their own (a Word table saved as
// PDF, another club's template, a photo of a printed sheet) got "Couldn't find any sets in this
// PDF" and typed the whole session in by hand. A model reads a plan the way a coach does — it
// knows that "4 x 100 FR @1:40 desc 1-4" is one set and that the column on the right is the
// running total, not another set.
//
// What it returns is only ever a suggestion about a document. Every field goes through
// normalizePlan (src/lib/plan-import.ts) before it is sent back, and the phone writes nothing
// until the coach has the result on screen with an Undo beside it.
//
// Staff only, for the same reason as /api/ai/coach: the club's Anthropic key is behind it.
// Nothing about a child is involved — a training plan is sets and distances.

import Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { requireStaff } from "@/lib/callerAuth";
import { normalizePlan } from "@/lib/plan-import";

export const maxDuration = 60;

const SET = z.object({
  reps: z.number(),
  distance: z.number(),
  description: z.string(),
  stroke: z.array(z.string()),
  types: z.array(z.string()),
  equipment: z.array(z.string()),
  zone: z.string(),
  sendoff: z.string(),
  rest: z.string(),
  focus: z.array(z.string()),
});
const PLAN = z.object({
  title: z.string(),
  sections: z.array(z.object({ title: z.string(), sets: z.array(SET) })),
});

const PROMPT = `This is a swimming coach's training session plan. It may be in any layout: a table,
a list, another club's template, a scan or photo of a printed or handwritten sheet, in English or
Arabic. Read it and return the session as sections of sets.

Sections are the plan's own blocks in order — Warm up, Pre-set, Main set, Kick, Cool down and so
on. Use the plan's own heading for each, in English. If the plan has no headings, use one section
called "Session".

For each set:
- reps and distance: "8 x 100" is reps 8, distance 100. "400" is reps 1, distance 400. distance
  is metres for ONE rep, never the total. "3 x (4 x 50)" is reps 12, distance 50.
- description: everything else the coach wrote for that set that is not captured below —
  "descend 1-4", "breathe every 5", "25 drill / 25 swim", "hold 1:20 pace". Keep it short.
- stroke: from FREE, FLY, BK, BR, IM. Leave empty for choice or when not stated.
- types: from Swim, Drill, Kick, Pull, Scull.
- equipment: from Fins, Paddles, Pull buoy, Kickboard, Snorkel, Band.
- zone: the energy zone if the plan states one (EN1 EN2 EN3 SP1 SP2 SP3, or A1/A2/E-2 style),
  otherwise empty. Do not guess one.
- sendoff: the interval after "@", like "1:30". Empty if none.
- rest: rest between reps, like ":20" or "1:00". Empty if none.
- focus: any of Descend, Ascend, Build up, DPS, Vertical, Underwater, Stroke count that apply.

Ignore running totals, page numbers, logos, dates, coach and squad names, and total-volume lines.
They are not sets. Never invent a set that is not on the page. If you cannot find any sets,
return no sections.

title: the session's own title if it has one (for example "Week 3 · Aerobic"), otherwise empty.`;

function apiKey() {
  return (process.env.ANTHROPIC_API_KEY || "").trim()
    .replace(/^["']|["']$/g, "").replace(/^Bearer\s+/i, "").replace(/\s+/g, "");
}
function scrub(text: string) {
  return (text || "").replace(/sk-ant-[A-Za-z0-9_\-\s]{8,}/g, "[the key]");
}

type Body = { pdf?: string; image?: string; mime?: string; text?: string };
const IMAGE_MIMES = ["image/jpeg", "image/png", "image/webp", "image/gif"];

export async function POST(request: Request) {
  const who = await requireStaff(request);
  if (!who.ok) return who.response;

  const key = apiKey();
  if (!key) return Response.json({ error: "The plan reader is not set up on this deployment yet." }, { status: 503 });

  let body: Body;
  try { body = (await request.json()) as Body; } catch { return Response.json({ error: "bad request" }, { status: 400 }); }

  const strip = (s?: string) => String(s || "").replace(/^data:[^,]+,/, "");
  const pdf = strip(body.pdf), image = strip(body.image), text = String(body.text || "").slice(0, 60_000);
  // Vercel caps a request at 4.5 MB. The phone sends the text it extracted instead of a file
  // this large, so anything over the line here is a mistake rather than a plan.
  if (pdf.length + image.length > 4_300_000)
    return Response.json({ error: "That file is too large to read. Try a smaller PDF or one page at a time." }, { status: 413 });

  let doc: Anthropic.ContentBlockParam;
  if (pdf) doc = { type: "document", source: { type: "base64", media_type: "application/pdf", data: pdf } };
  else if (image) {
    const mime = IMAGE_MIMES.includes(String(body.mime)) ? String(body.mime) : "image/jpeg";
    doc = { type: "image", source: { type: "base64", media_type: mime as "image/jpeg", data: image } };
  } else if (text.trim()) doc = { type: "text", text: "The plan, as text taken from the PDF:\n\n" + text };
  else return Response.json({ error: "Nothing to read — choose a PDF or a photo of the plan." }, { status: 400 });

  const client = new Anthropic({ apiKey: key, timeout: 50_000, maxRetries: 1 });
  let response;
  try {
    response = await client.messages.parse({
      model: "claude-sonnet-5",
      max_tokens: 8000,
      messages: [{ role: "user", content: [doc, { type: "text", text: PROMPT }] }],
      output_config: { format: zodOutputFormat(PLAN) },
    });
  } catch (e) {
    const err = e as { status?: number; message?: string; name?: string };
    if (err.status === 401) return Response.json({ error: "The plan reader's key was refused. It needs replacing in the deployment settings." }, { status: 502 });
    if (err.status === 429) return Response.json({ error: "The plan reader is busy right now. Try again in a minute." }, { status: 429 });
    if (/timeout/i.test(String(err.name)) || /timed? ?out/i.test(String(err.message)))
      return Response.json({ error: "The plan reader did not answer in time. Try a shorter PDF." }, { status: 504 });
    return Response.json({ error: "The plan reader could not read that file.", said: scrub(String(err.message || "")).slice(0, 200) }, { status: 502 });
  }

  if (response.stop_reason === "max_tokens")
    return Response.json({ error: "That plan is too long to read in one go. Try one session per PDF." }, { status: 502 });

  const plan = normalizePlan(response.parsed_output);
  if (!plan.sections.length)
    return Response.json({ error: "No sets could be found in that file. If it is a scan, try a clearer photo." }, { status: 422 });
  return Response.json(plan);
}
