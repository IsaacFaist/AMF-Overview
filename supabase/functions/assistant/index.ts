// AMF Overview assistant: turns a quick summary ("ordered 4 pins, paid Jace $200")
// into a list of proposed changes. It never writes to the database itself: the app
// shows the list, and the owner confirms before anything is saved.
//
// Deploy: Supabase dashboard > Edge Functions > Deploy a new function > Via editor,
// name it "assistant", paste this file. Add the secret ANTHROPIC_API_KEY under
// Edge Functions > Secrets (optional: ASSISTANT_MODEL to pick a model; ANTHROPIC_WORKSPACE_ID
// if your key is not scoped to a workspace). Turn "Verify JWT" off for this function: it checks the
// caller itself (signed in AND the owner) below.
import Anthropic from "npm:@anthropic-ai/sdk";
import { createClient } from "npm:@supabase/supabase-js@2";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const reply = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });

// One flat shape for every action keeps the compiled response grammar small.
// toApp() below turns it into the per-type shape the app expects.
const S = { type: "string" };
const N = { type: "number" };
const TYPES = {
  order_parts: "ordered from a supplier, not delivered yet. supplier; date; due = expected delivery; items.",
  receive_order: "an order in open_orders arrived. id = order id; date.",
  receive_parts: "parts arrived that were not on an open order (bought locally). date; items.",
  set_stock: "recount: set a part's shop count. id = part id; qty = new count; note.",
  send_to_alex: "raw material taken to Alex. qty = units (1 unit = 1 frame + 1 upright); date; due = expected back; items = material sent with part_id and qty, or empty for the standard material per unit.",
  receive_from_alex: "finished units delivered by Alex. id = job id from open_alex_jobs, or empty for the oldest; qty = units; date.",
  pay_alex: "money paid to Alex. amount; date; method; note.",
  pay_employee: "money paid to an employee. id = employee id; amount; date; method; note.",
  log_hours: "hours an employee worked. id = employee id; date; start and end as 24h HH:MM if known, else hours; break_minutes; note = what they did.",
  check_in_batch: "a customer dropped off wheels. id = customer id, or name = new customer name; qty = wheels; amount = job value; due; note = wheel description; work.",
  update_batch: "a batch in batches_in_house changed. id = batch id; status; paid = yes, no or unchanged.",
  record_build: "wheel stands assembled. id = stand model id; qty = how many; date.",
};
const ITEM = {
  type: "object",
  properties: { part_id: S, new_part_name: S, new_part_unit: S, qty: N, unit_cost: N },
  required: ["part_id", "new_part_name", "new_part_unit", "qty", "unit_cost"],
  additionalProperties: false,
};
const FIELDS = {
  type: { type: "string", enum: Object.keys(TYPES) },
  id: S, name: S, qty: N, amount: N, date: S, due: S, start: S, end: S, break_minutes: N, hours: N,
  note: S, method: S, supplier: S,
  status: { type: "string", enum: ["", "received", "progress", "ready", "picked"] },
  paid: { type: "string", enum: ["unchanged", "yes", "no"] },
  items: { type: "array", items: ITEM },
  work: { type: "array", items: S },
};
const SCHEMA = {
  type: "object",
  properties: {
    actions: {
      type: "array",
      items: { type: "object", properties: FIELDS, required: Object.keys(FIELDS), additionalProperties: false },
    },
    questions: { type: "array", items: S },
  },
  required: ["actions", "questions"],
  additionalProperties: false,
};
type Flat = { [k: string]: any };
const toApp = (a: Flat) => {
  const lines = (a.items ?? []) as Flat[];
  switch (a.type) {
    case "order_parts": return { type: a.type, supplier: a.supplier, date: a.date, eta: a.due, lines };
    case "receive_order": return { type: a.type, order_id: a.id, date: a.date };
    case "receive_parts": return { type: a.type, date: a.date, lines };
    case "set_stock": return { type: a.type, part_id: a.id, shop_qty: a.qty, note: a.note };
    case "send_to_alex": return { type: a.type, units: a.qty, date: a.date, due: a.due, materials: lines.filter((l) => l.part_id).map((l) => ({ part_id: l.part_id, qty: l.qty })) };
    case "receive_from_alex": return { type: a.type, job_id: a.id, units: a.qty, date: a.date };
    case "pay_alex": return { type: a.type, amount: a.amount, date: a.date, method: a.method, note: a.note };
    case "pay_employee": return { type: a.type, employee_id: a.id, amount: a.amount, date: a.date, method: a.method, note: a.note };
    case "log_hours": return { type: a.type, employee_id: a.id, date: a.date, start: a.start, end: a.end, break_minutes: a.break_minutes, hours: a.hours, note: a.note };
    case "check_in_batch": return { type: a.type, customer_id: a.id, new_customer_name: a.name, wheels: a.qty, value: a.amount, due: a.due, desc: a.note, work: a.work };
    case "update_batch": return { type: a.type, batch_id: a.id, status: a.status, paid: a.paid };
    case "record_build": return { type: a.type, model_id: a.id, count: a.qty, date: a.date };
  }
  return a;
};

const SYSTEM = `You update the back office of AMF, a small metal-polishing shop that also builds wheel stands.
The owner types a quick summary of what they did. Turn it into actions using only the given schema.

Action types and the fields each one uses (leave the other fields "" or 0):
${Object.entries(TYPES).map(([k, v]) => `- ${k}: ${v}`).join("\n")}

Rules:
- Match people, parts, customers, orders and jobs to the ids in the context. Match loosely (pins = "Locking pin", Jace = "Jason Smith" only if no closer name). Never invent an id.
- In items, use part_id for a known part; for a clearly new part leave part_id "" and give new_part_name and new_part_unit (ft, each, lb). If a match is ambiguous, leave it out and ask in questions.
- Quantities are in the part's unit (e.g. 14 feet of tube = qty 14 of a part measured in ft).
- Dates are YYYY-MM-DD. "today", "yesterday", weekday names are relative to the given today. Use "" when the summary gives no date: the app uses today.
- For anything not known, use "" for text and 0 for numbers. Never guess an id: use "" instead.
- "ordered" means order_parts. "got / picked up / arrived" for an open order means receive_order; otherwise receive_parts.
- Alex is the fabricator. He charges per unit (1 frame + 1 upright = 1 unit) and delivers frames and uprights together.
- Do one action per thing done. Do not repeat an action. Do not add actions the owner did not describe.
- If nothing in the text is something to record, return no actions and say so in questions.`;

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return reply({ error: "Use POST." }, 405);

  // Only the owner may use the assistant (it spends API credit).
  const auth = req.headers.get("Authorization") ?? "";
  const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_ANON_KEY")!, {
    global: { headers: { Authorization: auth } },
  });
  const { data: u } = await sb.auth.getUser(auth.replace(/^Bearer\s+/i, ""));
  if (!u?.user) return reply({ error: "Sign in again." }, 401);
  const { data: isAdmin, error: adminErr } = await sb.rpc("is_admin");
  if (adminErr || !isAdmin) return reply({ error: "Only the owner can use the assistant." }, 403);

  let body: { text?: string; context?: unknown };
  try { body = await req.json(); } catch { return reply({ error: "Bad request." }, 400); }
  const text = String(body.text ?? "").trim();
  if (!text) return reply({ error: "Type what you did." }, 400);
  if (text.length > 4000) return reply({ error: "That's too long. Keep it under 4,000 characters." }, 400);
  const context = JSON.stringify(body.context ?? {});
  if (context.length > 200_000) return reply({ error: "Too much data to send to the assistant." }, 400);

  const key = Deno.env.get("ANTHROPIC_API_KEY");
  if (!key) return reply({ error: "The assistant isn't set up yet: add the ANTHROPIC_API_KEY secret in Supabase." }, 500);
  // Organization-wide keys need to name a workspace (secret ANTHROPIC_WORKSPACE_ID, "wrkspc_...").
  const ws = Deno.env.get("ANTHROPIC_WORKSPACE_ID")?.trim();
  const client = new Anthropic({ apiKey: key, ...(ws ? { defaultHeaders: { "anthropic-workspace-id": ws } } : {}) });

  try {
    const msg = await client.messages.create({
      // Haiku 5.5 is plenty for matching a short summary to your records, at a
      // fraction of a cent per use. To use another model, add a secret named
      // ASSISTANT_MODEL (for example claude-sonnet-5-5); no code change needed.
      model: Deno.env.get("ASSISTANT_MODEL") || "claude-haiku-5-5",
      max_tokens: 16000,
      output_config: { effort: "medium", format: { type: "json_schema", schema: SCHEMA } },
      system: SYSTEM,
      messages: [{
        role: "user",
        content: `<context>\n${context}\n</context>\n\n<summary>\n${text}\n</summary>`,
      }],
    });
    if (msg.stop_reason === "refusal") return reply({ error: "The assistant declined that request." }, 422);
    if (msg.stop_reason === "max_tokens") return reply({ error: "That summary was too long to process. Split it up." }, 422);
    const out = msg.content.find((b) => b.type === "text");
    if (!out || out.type !== "text") return reply({ error: "No answer from the assistant." }, 502);
    const r = JSON.parse(out.text);
    return reply({ actions: (r.actions ?? []).map(toApp), questions: r.questions ?? [] });
  } catch (e) {
    if (e instanceof Anthropic.AuthenticationError) return reply({ error: "The ANTHROPIC_API_KEY secret is not valid." }, 500);
    if (e instanceof Anthropic.RateLimitError) return reply({ error: "The assistant is busy. Try again in a minute." }, 429);
    if (e instanceof Anthropic.APIError) {
      console.error(e);
      return reply({ error: `Assistant error (${e.status}): ${e.message}` }, 502);
    }
    console.error(e);
    return reply({ error: "Assistant error. Try again." }, 500);
  }
});
