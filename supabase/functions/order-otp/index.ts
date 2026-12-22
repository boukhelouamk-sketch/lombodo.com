// Lombodo order gateway — anti-fake-orders (Mohammed approved 2026-12-22).
//
// The landing page no longer inserts orders directly. It calls this
// function first, and this function is the only place that decides
// whether an order may be created:
//
//   POST { action: "start", order: {...} }
//     - strict Algerian mobile validation (05/06/07 + 8 digits)
//     - blacklist check (lombodo_blocked_phones)
//     - duplicate check: same phone + same colour + same size already
//       ordered (not cancelled) in the last 24 h -> rejected
//     - if OTP is live (see below): creates a row in
//       lombodo_pending_orders, sends the code by WhatsApp via Sendwo,
//       returns { mode: "otp", pending_id }. NO order row exists yet.
//     - if OTP is not live yet: inserts the order (status "new") and
//       returns { mode: "direct", order_id } — hardening still applies.
//   POST { action: "verify", pending_id, code }
//     - code expires after 10 minutes, max 3 attempts
//     - on success the pending payload becomes a real order (status
//       "new") and, if separately enabled, a written WhatsApp summary
//       is sent so the customer can reply «نعم» (see WA_CONFIRM_*).
//   POST { action: "resend", pending_id }
//     - throttled: >= 60 s between sends, max 3 resends.
//
// OTP goes live only when ALL of these Edge Function secrets are set:
//   OTP_ENABLED = "true"
//   SENDWO_OTP_TEMPLATE_ID = botTemplateID of a Meta-APPROVED
//     authentication (OTP) template created in the Sendwo dashboard
//   SENDWO_API_TOKEN, SENDWO_PHONE_NUMBER_ID (already set for
//     review-invite; shared)
// Optional:
//   SENDWO_OTP_VAR_PARAM   default "templateVariable-OTP-1"
//   SENDWO_API_BASE        default "https://sendwo.com/api/v1/whatsapp/send/template"
// Written confirmation after OTP (default OFF, independent from the
// rejected order-confirm template — ORDER_CONFIRM_ENABLED is never
// touched by this function):
//   WA_CONFIRM_AFTER_OTP = "true" AND SENDWO_CONFIRM_TEMPLATE_ID set to
//   an APPROVED template id -> the summary is sent right after verify.
//
// Deploy (needs the Supabase access token from the Secure Vault):
//   supabase functions deploy order-otp --project-ref ktnbihzblxlwmvihjsfc --no-verify-jwt
// Prerequisite SQL: supabase/order-otp-2026-12-22.sql (SQL Editor).

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const SENDWO_BASE = (Deno.env.get("SENDWO_API_BASE") ?? "https://sendwo.com/api/v1/whatsapp/send/template").replace(/\/$/, "");
const SENDWO_TOKEN = Deno.env.get("SENDWO_API_TOKEN") ?? "";
const SENDWO_PHONE_ID = Deno.env.get("SENDWO_PHONE_NUMBER_ID") ?? "";
const OTP_TEMPLATE_ID = Deno.env.get("SENDWO_OTP_TEMPLATE_ID") ?? "";
const OTP_VAR_PARAM = Deno.env.get("SENDWO_OTP_VAR_PARAM") ?? "templateVariable-OTP-1";
const OTP_ENABLED = (Deno.env.get("OTP_ENABLED") ?? "") === "true" && !!OTP_TEMPLATE_ID && !!SENDWO_TOKEN && !!SENDWO_PHONE_ID;
const WA_CONFIRM_AFTER_OTP = (Deno.env.get("WA_CONFIRM_AFTER_OTP") ?? "") === "true";
const CONFIRM_TEMPLATE_ID = Deno.env.get("SENDWO_CONFIRM_TEMPLATE_ID") ?? "";

const CODE_TTL_MS = 10 * 60 * 1000;
const MAX_ATTEMPTS = 3;
const MAX_RESENDS = 3;
const RESEND_MIN_GAP_MS = 60 * 1000;
const MAX_PENDING_PER_PHONE_HOUR = 5;
const DUPLICATE_WINDOW_MS = 24 * 60 * 60 * 1000;

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...CORS },
  });
}

// Strict Algerian mobile: normalize spaces/+213/00213, then require
// 05, 06 or 07 followed by exactly 8 digits (same rule as the landing).
export function normalizePhoneDZ(raw: unknown): string | null {
  let d = String(raw ?? "").replace(/\D/g, "");
  if (d.startsWith("00213")) d = "0" + d.slice(5);
  else if (d.startsWith("213") && d.length === 12) d = "0" + d.slice(3);
  return /^0[567]\d{8}$/.test(d) ? d : null;
}

function toIntl(local: string): string {
  return "213" + local.slice(1);
}

async function sha256Hex(text: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function sb(path: string, init: RequestInit = {}): Promise<Response> {
  return await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    ...init,
    headers: {
      apikey: SERVICE_KEY,
      Authorization: `Bearer ${SERVICE_KEY}`,
      "Content-Type": "application/json",
      ...(init.headers ?? {}),
    },
  });
}

async function isBlocked(phone: string): Promise<boolean> {
  const res = await sb(`lombodo_blocked_phones?phone=eq.${phone}&select=phone`);
  if (!res.ok) return false; // table missing -> fail open, start still validates
  const rows = await res.json();
  return Array.isArray(rows) && rows.length > 0;
}

async function isDuplicate(phone: string, color: string, size: string): Promise<boolean> {
  const since = new Date(Date.now() - DUPLICATE_WINDOW_MS).toISOString();
  const q = `lombodo_orders?phone=eq.${phone}&status=neq.cancelled&created_at=gte.${since}` +
    `&color=eq.${encodeURIComponent(color)}&size=eq.${encodeURIComponent(size)}&select=id&limit=1`;
  const res = await sb(q);
  if (!res.ok) return false;
  const rows = await res.json();
  return Array.isArray(rows) && rows.length > 0;
}

async function insertOrder(payload: Record<string, unknown>): Promise<number | null> {
  const res = await sb("lombodo_orders", {
    method: "POST",
    headers: { Prefer: "return=representation" },
    body: JSON.stringify({ ...payload, status: "new" }),
  });
  if (!res.ok) {
    console.error("insertOrder failed", res.status, await res.text());
    return null;
  }
  const rows = await res.json();
  return rows?.[0]?.id ?? null;
}

// The single send step for the OTP code. Everything else in this file is
// channel-agnostic; if the WhatsApp template route ever changes, this is
// the only function to touch.
async function sendOtpCode(localPhone: string, code: string): Promise<{ ok: boolean; detail: string }> {
  if (!OTP_ENABLED) return { ok: false, detail: "otp not configured" };
  const q = new URLSearchParams({
    apiToken: SENDWO_TOKEN,
    phoneNumberID: SENDWO_PHONE_ID,
    botTemplateID: OTP_TEMPLATE_ID,
    sendToPhoneNumber: toIntl(localPhone),
  });
  q.set(OTP_VAR_PARAM, code);
  try {
    const res = await fetch(`${SENDWO_BASE}?${q.toString()}`, { method: "GET" });
    const text = await res.text();
    return { ok: res.ok, detail: `Sendwo HTTP ${res.status}: ${text.slice(0, 300)}` };
  } catch (e) {
    return { ok: false, detail: e instanceof Error ? e.message : String(e) };
  }
}

// Optional written confirmation right after OTP verification. Uses its
// OWN template id + flag; the rejected order-confirm flow and its
// ORDER_CONFIRM_ENABLED switch are never touched here.
async function sendWrittenConfirmation(payload: Record<string, unknown>): Promise<void> {
  if (!WA_CONFIRM_AFTER_OTP || !CONFIRM_TEMPLATE_ID || !SENDWO_TOKEN || !SENDWO_PHONE_ID) return;
  const phone = normalizePhoneDZ(payload.phone);
  if (!phone) return;
  const details = [payload.product ?? "Ensemble", payload.color ?? "", payload.size ? `مقاس ${payload.size}` : "", `×${payload.quantity ?? 1}`]
    .filter(Boolean).join(" ");
  const q = new URLSearchParams({
    apiToken: SENDWO_TOKEN,
    phoneNumberID: SENDWO_PHONE_ID,
    botTemplateID: CONFIRM_TEMPLATE_ID,
    sendToPhoneNumber: toIntl(phone),
  });
  q.set("templateVariable-customername-1", String(payload.customer_name ?? "زبوننا"));
  q.set("templateVariable-orderdetails-2", details);
  q.set("templateVariable-totalamount-3", String(payload.total_dzd ?? ""));
  try {
    await fetch(`${SENDWO_BASE}?${q.toString()}`, { method: "GET" });
  } catch (e) {
    console.error("written confirmation failed", e);
  }
}

function validateOrder(o: any): { ok: true; payload: Record<string, unknown> } | { ok: false; error: string } {
  const phone = normalizePhoneDZ(o?.phone);
  if (!phone) return { ok: false, error: "invalid_phone" };
  const name = String(o?.customer_name ?? "").trim();
  const wilaya = String(o?.wilaya ?? "").trim();
  const address = String(o?.address ?? "").trim();
  const color = String(o?.color ?? "").trim();
  const size = String(o?.size ?? "").trim();
  if (!name || !wilaya || !address || !color || !size) return { ok: false, error: "missing_fields" };
  const qty = Math.min(5, Math.max(1, parseInt(String(o?.quantity ?? 1), 10) || 1));
  const total = parseInt(String(o?.total_dzd ?? 0), 10) || 0;
  if (total <= 0) return { ok: false, error: "invalid_total" };
  return {
    ok: true,
    payload: {
      customer_name: name.slice(0, 120),
      phone,
      wilaya: wilaya.slice(0, 60),
      address: address.slice(0, 200),
      delivery_method: String(o?.delivery_method ?? "توصيل للمنزل").slice(0, 60),
      product: String(o?.product ?? "").slice(0, 200),
      color,
      size,
      quantity: qty,
      total_dzd: total,
    },
  };
}

async function handleStart(order: any): Promise<Response> {
  const v = validateOrder(order);
  if (!v.ok) return json({ ok: false, error: v.error }, 200);
  const payload = v.payload;
  const phone = String(payload.phone);

  if (await isBlocked(phone)) return json({ ok: false, error: "blocked" }, 200);
  if (await isDuplicate(phone, String(payload.color), String(payload.size))) {
    return json({ ok: false, error: "duplicate" }, 200);
  }

  if (!OTP_ENABLED) {
    const orderId = await insertOrder(payload);
    if (orderId === null) return json({ ok: false, error: "insert_failed" }, 200);
    return json({ ok: true, mode: "direct", order_id: orderId });
  }

  // Rate guard: too many verification requests from this number.
  const hourAgo = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  const countRes = await sb(`lombodo_pending_orders?phone=eq.${phone}&created_at=gte.${hourAgo}&select=id`);
  if (countRes.ok) {
    const rows = await countRes.json();
    if (Array.isArray(rows) && rows.length >= MAX_PENDING_PER_PHONE_HOUR) {
      return json({ ok: false, error: "too_many_codes" }, 200);
    }
  }

  const code = String(Math.floor(100000 + Math.random() * 900000));
  const codeHash = await sha256Hex(`${code}:${phone}`);
  const now = new Date();
  const ins = await sb("lombodo_pending_orders", {
    method: "POST",
    headers: { Prefer: "return=representation" },
    body: JSON.stringify({
      phone,
      payload,
      code_hash: codeHash,
      expires_at: new Date(now.getTime() + CODE_TTL_MS).toISOString(),
      last_sent_at: now.toISOString(),
      send_status: "pending",
      status: "pending",
    }),
  });
  if (!ins.ok) {
    console.error("pending insert failed", ins.status, await ins.text());
    return json({ ok: false, error: "insert_failed" }, 200);
  }
  const pending = (await ins.json())?.[0];
  if (!pending?.id) return json({ ok: false, error: "insert_failed" }, 200);

  const sent = await sendOtpCode(phone, code);
  await sb(`lombodo_pending_orders?id=eq.${pending.id}`, {
    method: "PATCH",
    headers: { Prefer: "return=minimal" },
    body: JSON.stringify({ send_status: sent.ok ? "sent" : "error", send_detail: sent.detail.slice(0, 500) }),
  });
  if (!sent.ok) return json({ ok: false, error: "send_failed", pending_id: pending.id }, 200);
  return json({ ok: true, mode: "otp", pending_id: pending.id, expires_in: CODE_TTL_MS / 1000 });
}

async function getPending(id: string): Promise<any | null> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
  const res = await sb(`lombodo_pending_orders?id=eq.${id}&select=*`);
  if (!res.ok) return null;
  const rows = await res.json();
  return rows?.[0] ?? null;
}

async function patchPending(id: string, patch: Record<string, unknown>): Promise<void> {
  await sb(`lombodo_pending_orders?id=eq.${id}`, {
    method: "PATCH",
    headers: { Prefer: "return=minimal" },
    body: JSON.stringify(patch),
  });
}

async function handleVerify(pendingId: string, codeRaw: string): Promise<Response> {
  const p = await getPending(pendingId);
  if (!p) return json({ ok: false, error: "not_found" }, 200);
  if (p.status === "verified" && p.order_id) return json({ ok: true, order_id: p.order_id, already: true });
  if (p.status !== "pending") return json({ ok: false, error: "closed" }, 200);
  if (new Date(p.expires_at).getTime() < Date.now()) {
    await patchPending(p.id, { status: "expired" });
    return json({ ok: false, error: "expired" }, 200);
  }
  if (p.attempts >= MAX_ATTEMPTS) return json({ ok: false, error: "too_many_attempts" }, 200);
  const code = String(codeRaw ?? "").replace(/\D/g, "");
  const hash = await sha256Hex(`${code}:${p.phone}`);
  if (hash !== p.code_hash) {
    await patchPending(p.id, { attempts: p.attempts + 1 });
    return json({ ok: false, error: "wrong_code", attempts_left: MAX_ATTEMPTS - p.attempts - 1 }, 200);
  }
  const orderId = await insertOrder(p.payload);
  if (orderId === null) return json({ ok: false, error: "insert_failed" }, 200);
  await patchPending(p.id, { status: "verified", order_id: orderId });
  // Fire-and-forget written confirmation (only if separately enabled).
  sendWrittenConfirmation(p.payload).catch((e) => console.error(e));
  return json({ ok: true, order_id: orderId });
}

async function handleResend(pendingId: string): Promise<Response> {
  const p = await getPending(pendingId);
  if (!p) return json({ ok: false, error: "not_found" }, 200);
  if (p.status !== "pending") return json({ ok: false, error: "closed" }, 200);
  if (p.resends >= MAX_RESENDS) return json({ ok: false, error: "too_many_resends" }, 200);
  const last = p.last_sent_at ? new Date(p.last_sent_at).getTime() : 0;
  if (Date.now() - last < RESEND_MIN_GAP_MS) return json({ ok: false, error: "resend_too_soon" }, 200);
  const code = String(Math.floor(100000 + Math.random() * 900000));
  const codeHash = await sha256Hex(`${code}:${p.phone}`);
  const sent = await sendOtpCode(p.phone, code);
  if (!sent.ok) return json({ ok: false, error: "send_failed" }, 200);
  const now = new Date();
  await patchPending(p.id, {
    code_hash: codeHash,
    expires_at: new Date(now.getTime() + CODE_TTL_MS).toISOString(),
    last_sent_at: now.toISOString(),
    resends: p.resends + 1,
    attempts: 0,
    send_status: "sent",
    send_detail: sent.detail.slice(0, 500),
  });
  return json({ ok: true, mode: "otp", pending_id: p.id, expires_in: CODE_TTL_MS / 1000 });
}

Deno.serve(async (req: Request): Promise<Response> => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "method not allowed" }, 405);
  let body: any;
  try {
    body = await req.json();
  } catch {
    return json({ error: "invalid json" }, 400);
  }
  try {
    if (body?.action === "start") return await handleStart(body.order ?? {});
    if (body?.action === "verify") return await handleVerify(String(body.pending_id ?? ""), String(body.code ?? ""));
    if (body?.action === "resend") return await handleResend(String(body.pending_id ?? ""));
    return json({ error: "unknown action" }, 400);
  } catch (e) {
    console.error(e);
    return json({ ok: false, error: "server_error" }, 200);
  }
});
