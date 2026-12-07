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

const S = { type: "string" };
const N = { type: "number" };
const nS = S; // "" when unknown
const nN = N; // 0 when unknown
const obj = (type: string, props: Record<string, unknown>, describe: string) => ({
  type: "object",
  description: describe,
  properties: { type: { type: "string", const: type }, ...props },
  required: ["type", ...Object.keys(props)],
  additionalProperties: false,
});
const line = (props: Record<string, unknown>) => ({
  type: "array",
  items: { type: "object", properties: props, required: Object.keys(props), additionalProperties: false },
});

const ACTIONS = [
  obj("order_parts", {
    supplier: nS, date: nS, eta: nS,
    lines: line({ part_id: nS, new_part_name: nS, new_part_unit: nS, qty: N, unit_cost: nN }),
  }, "Parts or raw material ordered from a supplier, not yet delivered. Use part_id for a known part; otherwise new_part_name (and new_part_unit such as 'ft' or 'each')."),
  obj("receive_order", { order_id: S, date: nS }, "A supplier order arrived in full. Only for an order listed in open_orders."),
  obj("receive_parts", {
    date: nS, lines: line({ part_id: nS, new_part_name: nS, new_part_unit: nS, qty: N, unit_cost: nN }),
  }, "Parts arrived at the shop that were not on an open order (bought locally, picked up)."),
  obj("set_stock", { part_id: S, shop_qty: N, note: nS }, "Correct the count of a part at the shop to an exact number after a recount."),
  obj("send_to_alex", {
    units: N, date: nS, due: nS, materials: line({ part_id: S, qty: N }),
  }, "Raw material taken to Alex (the fabricator) to make units. 1 unit = 1 frame + 1 upright. Leave materials empty to use the standard material per unit."),
  obj("receive_from_alex", { job_id: nS, units: N, date: nS }, "Finished units (frames + uprights) delivered by Alex. job_id from open_alex_jobs, or empty for the oldest open job."),
  obj("pay_alex", { amount: N, date: nS, method: nS, note: nS }, "Money paid to Alex."),
  obj("pay_employee", { employee_id: S, amount: N, date: nS, method: nS, note: nS }, "Money paid to an employee."),
  obj("log_hours", {
    employee_id: S, date: nS, start: nS, end: nS, break_minutes: nN, hours: nN, note: S,
  }, "Hours an employee worked. start/end as 24h HH:MM when known; otherwise hours."),
  obj("check_in_batch", {
    customer_id: nS, new_customer_name: nS, wheels: N, value: nN, due: nS, desc: nS, work: { type: "array", items: S },
  }, "A customer dropped off wheels."),
  obj("update_batch", { batch_id: S, status: { type: "string", enum: ["received", "progress", "ready", "picked"] }, paid: { type: "string", enum: ["yes", "no", "unchanged"] } },
    "A batch changed status (started, ready for pickup, picked up) or was paid."),
  obj("record_build", { model_id: S, count: N, date: nS }, "Wheel stands assembled from shop stock."),
];

const SCHEMA = {
  type: "object",
  properties: {
    actions: { type: "array", items: { anyOf: ACTIONS } },
    questions: { type: "array", items: S, description: "Anything you could not match or that was unclear, as a short question to the owner." },
  },
  required: ["actions", "questions"],
  additionalProperties: false,
};

const SYSTEM = `You update the back office of AMF, a small metal-polishing shop that also builds wheel stands.
The owner types a quick summary of what they did. Turn it into actions using only the given schema.

Rules:
- Match people, parts, customers, orders and jobs to the ids in the context. Match loosely (pins = "Locking pin", Jace = "Jason Smith" only if no closer name). Never invent an id.
- A part that is clearly new: use new_part_name and new_part_unit. If a match is ambiguous, leave it out and ask in questions.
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
    return reply(JSON.parse(out.text));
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
