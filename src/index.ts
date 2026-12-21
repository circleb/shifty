import { HttpError, json, htmlResponse, randomId, readJson, str, nowSec, hashToken, secretMatches, clientIp, assertSameSiteWrite, newNonce } from "./util";
import { parseRanges, parseTz, generateSlots } from "./slots";
import { sendEmail, confirmationEmail, reminderEmail, verifyEmail, recoveryEmail } from "./mail";
import { createPage, volunteerPage, adminPage, cancelPage, verifyPage } from "./pages";
import { ensureSchema } from "./schema";
import { fontResponse } from "./fonts";

export interface Env {
  DB: D1Database;
  APP_NAME: string;
  BASE_URL: string;
  MAIL_FROM: string;
  RESEND_API_KEY?: string;
  TURNSTILE_SITE_KEY?: string;
  TURNSTILE_SECRET?: string;
  CREATE_KEY?: string;
  RECOVERY_KEY?: string;
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const REMIND_CHOICES = [0, 120, 1440];
const TOKEN_RE = /^[a-z0-9]{8,64}$/;

interface SheetRow {
  id: string;
  title: string;
  note: string;
  tz: string;
}

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    try {
      const url = new URL(req.url);
      if (url.protocol === "http:" && url.hostname !== "localhost" && url.hostname !== "127.0.0.1") {
        return new Response(null, {
          status: 301,
          headers: {
            Location: `https://${url.host}${url.pathname}${url.search}`,
            "strict-transport-security": "max-age=31536000; includeSubDomains",
          },
        });
      }
      await ensureSchema(env.DB);
      const res = await route(req, env, ctx);
      if (req.method === "HEAD") return new Response(null, { status: res.status, headers: res.headers });
      return res;
    } catch (e) {
      if (e instanceof HttpError) return json({ error: e.message }, e.status);
      console.error(e);
      return json({ error: "Something went wrong. Try again in a moment." }, 500);
    }
  },

  async scheduled(_event: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(ensureSchema(env.DB).then(() => sendReminders(env)));
  },
} satisfies ExportedHandler<Env>;

async function route(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname.replace(/\/+$/, "") || "/";
  const origin = env.BASE_URL || url.origin;
  const nonce = newNonce();
  let m: RegExpMatchArray | null;

  const font = fontResponse(path);
  if (font && (req.method === "GET" || req.method === "HEAD")) return font;

  if (req.method === "GET" || req.method === "HEAD") {
    if (path === "/") return htmlResponse(createPage(env.APP_NAME, nonce), nonce);
    if (/^\/s\/[a-z0-9]+$/.test(path)) return htmlResponse(volunteerPage(env.APP_NAME, nonce), nonce);
    if (/^\/a\/[a-z0-9]+$/.test(path)) return htmlResponse(adminPage(env.APP_NAME, nonce), nonce);
    if (/^\/c\/[a-z0-9]+$/.test(path)) return htmlResponse(cancelPage(env.APP_NAME, nonce), nonce);
    if (/^\/v\/[a-z0-9]+$/.test(path)) return htmlResponse(verifyPage(env.APP_NAME, nonce), nonce);
    if (path === "/api/config") return json({ turnstileSiteKey: env.TURNSTILE_SITE_KEY || "", createKeyRequired: Boolean(env.CREATE_KEY) });
    if ((m = path.match(/^\/api\/s\/([a-z0-9]+)$/))) return publicSheet(env, m[1]);
    if ((m = path.match(/^\/api\/a\/([a-z0-9]+)$/))) return adminSheet(req, env, m[1], origin);
    if ((m = path.match(/^\/api\/c\/([a-z0-9]+)$/))) return claimInfo(req, env, m[1]);
  }

  if (req.method === "POST") {
    assertSameSiteWrite(req, allowedOrigins(env, url));
    if (path === "/api/preview") return preview(req, env);
    if (path === "/api/sheets") return createSheet(req, env, origin);
    if ((m = path.match(/^\/api\/s\/([a-z0-9]+)\/claim$/))) return claimSlot(req, env, ctx, m[1], origin);
    if ((m = path.match(/^\/api\/c\/([a-z0-9]+)\/cancel$/))) return cancelClaim(req, env, m[1]);
    if ((m = path.match(/^\/api\/v\/([a-z0-9]+)\/confirm$/))) return confirmEmail(req, env, ctx, m[1], origin);
    if ((m = path.match(/^\/api\/a\/([a-z0-9]+)\/clear$/))) return clearClaim(req, env, m[1]);
    if ((m = path.match(/^\/api\/a\/([a-z0-9]+)\/rotate$/))) return rotateAdmin(req, env, m[1], origin);
    if ((m = path.match(/^\/api\/a\/([a-z0-9]+)\/delete$/))) return deleteSheet(req, env, m[1]);
    if (path === "/api/recover") return recoverSheets(req, env, origin);
  }

  if (path.startsWith("/api/")) throw new HttpError(404, "Not found.");
  return json({ error: "Not found." }, 404);
}

function allowedOrigins(env: Env, url: URL): string[] {
  const origins = new Set<string>([url.origin]);
  if (env.BASE_URL) origins.add(env.BASE_URL.replace(/\/$/, ""));
  return [...origins];
}

async function rateLimit(env: Env, key: string, limit: number, windowSec: number): Promise<void> {
  const now = nowSec();
  // Prefer an atomic bump inside the open window so parallel requests cannot all pass a stale count.
  const bumped = await env.DB.prepare(
    "UPDATE rate_limits SET count = count + 1 WHERE key = ? AND ? - window_start < ? AND count < ?",
  )
    .bind(key, now, windowSec, limit)
    .run();
  if (bumped.meta.changes) return;

  const row = await env.DB.prepare("SELECT window_start, count FROM rate_limits WHERE key = ?").bind(key).first<{ window_start: number; count: number }>();
  if (row && now - row.window_start < windowSec && row.count >= limit) {
    throw new HttpError(429, "Too many requests. Wait a bit and try again.");
  }
  await env.DB.prepare(
    "INSERT INTO rate_limits (key, window_start, count) VALUES (?, ?, 1) ON CONFLICT(key) DO UPDATE SET window_start = excluded.window_start, count = 1",
  )
    .bind(key, now)
    .run();
}

async function requireTurnstile(req: Request, env: Env, token: unknown, action: string): Promise<void> {
  if (!env.TURNSTILE_SECRET) return;
  const response = str(token, 2048);
  if (!response) throw new HttpError(400, "Confirm you are a person, then try again.");
  const expected = new Set<string>([new URL(req.url).hostname]);
  if (env.BASE_URL) {
    try { expected.add(new URL(env.BASE_URL).hostname); } catch { /* ignore a bad BASE_URL */ }
  }
  let data: { success?: boolean; hostname?: string; action?: string };
  try {
    const body = new URLSearchParams({ secret: env.TURNSTILE_SECRET, response, remoteip: clientIp(req) });
    const res = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
      method: "POST",
      body,
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error("siteverify");
    data = (await res.json()) as { success?: boolean; hostname?: string; action?: string };
  } catch {
    throw new HttpError(400, "Confirm you are a person, then try again.");
  }
  // Dummy secrets used only in local tests always report hostname example.com and omit action.
  const localDummy = env.TURNSTILE_SECRET === "1x0000000000000000000000000000000AA";
  if (!data.success || (!localDummy && (data.action !== action || !data.hostname || !expected.has(data.hostname)))) {
    throw new HttpError(400, "Confirm you are a person, then try again.");
  }
}

async function audit(env: Env, sheetId: string | null, action: string, ip: string): Promise<void> {
  await env.DB.prepare("INSERT INTO audit_log (id, sheet_id, action, ip, created_at) VALUES (?, ?, ?, ?, ?)")
    .bind(randomId(12), sheetId, action, ip, nowSec())
    .run();
}

// ---------- creating a sheet ----------

async function preview(req: Request, env: Env): Promise<Response> {
  await rateLimit(env, `preview:${clientIp(req)}`, 60, 60);
  const body = await readJson(req);
  const tz = parseTz(body.tz);
  const slots = generateSlots(parseRanges(body.ranges), tz);
  return json({
    count: slots.length,
    first: slots[0] ?? null,
    last: slots[slots.length - 1] ?? null,
  });
}

async function createSheet(req: Request, env: Env, origin: string): Promise<Response> {
  const ip = clientIp(req);
  await rateLimit(env, `create:${ip}`, 5, 3600);
  const body = await readJson(req);
  await requireTurnstile(req, env, body.turnstile, "create");
  if (env.CREATE_KEY && !(await secretMatches(str(body.createKey, 200), env.CREATE_KEY))) throw new HttpError(403, "That create key is not right.");

  const title = str(body.title, 80);
  if (!title) throw new HttpError(400, "Give the sheet a name.");
  const note = str(body.note, 500);
  const recovery = str(body.recoveryEmail, 120);
  if (recovery && !EMAIL_RE.test(recovery)) throw new HttpError(400, "That recovery email doesn't look right.");
  const tz = parseTz(body.tz);
  const ranges = parseRanges(body.ranges);
  const slots = generateSlots(ranges, tz);
  if (slots.length === 0) throw new HttpError(400, "Those ranges don't produce any slots.");

  const recent = await env.DB.prepare("SELECT COUNT(*) AS n FROM sheets WHERE created_at > ?").bind(nowSec() - 86400).first<{ n: number }>();
  if ((recent?.n ?? 0) >= 200) throw new HttpError(429, "Too many sheets were created today. Try again tomorrow.");

  const id = randomId(16);
  const adminToken = randomId(32);
  const adminHash = await hashToken(adminToken);
  const stmts: D1PreparedStatement[] = [
    env.DB.prepare(
      "INSERT INTO sheets (id, admin_token, admin_token_hash, title, note, tz, ranges_json, recovery_email, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).bind(id, adminHash, adminHash, title, note, tz, JSON.stringify(ranges), recovery || null, nowSec()),
  ];
  for (let i = 0; i < slots.length; i += 20) {
    const chunk = slots.slice(i, i + 20);
    const sql = "INSERT INTO slots (id, sheet_id, starts_at, ends_at) VALUES " + chunk.map(() => "(?, ?, ?, ?)").join(", ");
    stmts.push(env.DB.prepare(sql).bind(...chunk.flatMap((s) => [randomId(10), id, s.start, s.end])));
  }
  await env.DB.batch(stmts);
  await audit(env, id, "create", ip);

  const adminUrl = `${origin}/a/${adminToken}`;
  if (recovery && env.RESEND_API_KEY) {
    const mail = recoveryEmail({ title, adminUrl });
    await sendEmail(env, recovery, mail.subject, mail.text);
  }

  return json({ shareUrl: `${origin}/s/${id}`, adminUrl, slotCount: slots.length }, 201);
}

// ---------- volunteers ----------

async function publicSheet(env: Env, id: string): Promise<Response> {
  const sheet = await env.DB.prepare("SELECT id, title, note, tz FROM sheets WHERE id = ?").bind(id).first<SheetRow>();
  if (!sheet) throw new HttpError(404, "This sheet doesn't exist.");
  const { results } = await env.DB.prepare(
    `SELECT s.id, s.starts_at, s.ends_at, c.name
       FROM slots s LEFT JOIN claims c ON c.slot_id = s.id
      WHERE s.sheet_id = ? AND s.ends_at > ?
      ORDER BY s.starts_at`,
  )
    .bind(id, nowSec())
    .all<{ id: string; starts_at: number; ends_at: number; name: string | null }>();

  return json({
    title: sheet.title,
    note: sheet.note,
    tz: sheet.tz,
    slots: results.map((r) => ({ id: r.id, start: r.starts_at, end: r.ends_at, takenBy: r.name })),
  });
}

async function claimSlot(req: Request, env: Env, ctx: ExecutionContext, sheetId: string, origin: string): Promise<Response> {
  await rateLimit(env, `claim:${clientIp(req)}`, 30, 3600);
  const body = await readJson(req);
  await requireTurnstile(req, env, body.turnstile, "claim");
  if (str(body.website, 100)) throw new HttpError(400, "Couldn't save that.");

  const name = str(body.name, 60);
  if (!name) throw new HttpError(400, "Enter your name.");
  const email = str(body.email, 120);
  if (email && !EMAIL_RE.test(email)) throw new HttpError(400, "That email address doesn't look right.");
  const remind = Number(body.remind ?? 0);
  if (!REMIND_CHOICES.includes(remind)) throw new HttpError(400, "Pick a reminder option from the list.");
  if (remind > 0 && !email) throw new HttpError(400, "Add an email address to get a reminder.");

  const sheet = await env.DB.prepare("SELECT id, title, note, tz FROM sheets WHERE id = ?").bind(sheetId).first<SheetRow>();
  if (!sheet) throw new HttpError(404, "This sheet doesn't exist.");
  const slot = await env.DB.prepare("SELECT id, starts_at, ends_at FROM slots WHERE id = ? AND sheet_id = ?")
    .bind(str(body.slotId, 40), sheetId)
    .first<{ id: string; starts_at: number; ends_at: number }>();
  if (!slot) throw new HttpError(404, "That shift no longer exists.");
  if (slot.ends_at <= nowSec()) throw new HttpError(400, "That shift has already ended.");

  const cancelToken = randomId(24);
  const cancelHash = await hashToken(cancelToken);
  // Without mail, a confirmation link cannot be sent. Treat the address as confirmed so reminders work once mail is turned on.
  const mailOn = Boolean(env.RESEND_API_KEY);
  const verifyToken = email && mailOn ? randomId(24) : "";
  const verifyHash = verifyToken ? await hashToken(verifyToken) : null;
  const verified = email && !mailOn ? 1 : 0;
  try {
    await env.DB.prepare(
      "INSERT INTO claims (id, slot_id, name, email, email_verified, verify_token_hash, remind_before_min, cancel_token, cancel_token_hash, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
      .bind(randomId(10), slot.id, name, email || null, verified, verifyHash, remind, cancelHash, cancelHash, nowSec())
      .run();
  } catch (e) {
    if (String(e).includes("UNIQUE")) throw new HttpError(409, "Someone just took that shift. Pick another one.");
    throw e;
  }

  let verifySent = false;
  if (email && mailOn) {
    const mail = verifyEmail({
      title: sheet.title,
      name,
      verifyUrl: `${origin}/v/${verifyToken}`,
      cancelUrl: `${origin}/c/${cancelToken}`,
    });
    verifySent = await sendEmail(env, email, mail.subject, mail.text);
  }

  return json({ cancelToken, emailed: verifySent, verifySent, needsConfirm: Boolean(email && mailOn), start: slot.starts_at, end: slot.ends_at }, 201);
}

async function confirmEmail(req: Request, env: Env, ctx: ExecutionContext, token: string, origin: string): Promise<Response> {
  await rateLimit(env, `verify:${clientIp(req)}`, 20, 3600);
  await readJson(req);
  if (!TOKEN_RE.test(token)) throw new HttpError(404, "This confirmation link is wrong, or it was already used.");
  const digest = await hashToken(token);
  const row = await env.DB.prepare(
    `SELECT c.id, c.name, c.email, c.cancel_token_hash, s.starts_at, s.ends_at, sh.title, sh.tz
       FROM claims c JOIN slots s ON s.id = c.slot_id JOIN sheets sh ON sh.id = s.sheet_id
      WHERE c.verify_token_hash = ?`,
  )
    .bind(digest)
    .first<{ id: string; name: string; email: string | null; cancel_token_hash: string; starts_at: number; ends_at: number; title: string; tz: string }>();
  if (!row || !row.email) throw new HttpError(404, "This confirmation link is wrong, or it was already used.");

  await env.DB.prepare("UPDATE claims SET email_verified = 1, verify_token_hash = NULL WHERE id = ?").bind(row.id).run();

  // The cancel token itself is not stored, so the confirmation email cannot repeat the original link.
  // The person already received that link in the browser when they signed up.
  if (env.RESEND_API_KEY) {
    const mail = confirmationEmail({
      title: row.title,
      name: row.name,
      start: row.starts_at,
      end: row.ends_at,
      tz: row.tz,
      cancelUrl: null,
    });
    ctx.waitUntil(sendEmail(env, row.email, mail.subject, mail.text));
  }
  return json({ ok: true, title: row.title });
}

async function claimInfo(req: Request, env: Env, token: string): Promise<Response> {
  await rateLimit(env, `cancelinfo:${clientIp(req)}`, 60, 3600);
  if (!TOKEN_RE.test(token)) throw new HttpError(404, "This shift was already cancelled, or the link is wrong.");
  const digest = await hashToken(token);
  const row = await env.DB.prepare(
    `SELECT c.name, s.starts_at, s.ends_at, sh.title, sh.tz, sh.id AS sheet_id
       FROM claims c JOIN slots s ON s.id = c.slot_id JOIN sheets sh ON sh.id = s.sheet_id
      WHERE c.cancel_token_hash = ?`,
  )
    .bind(digest)
    .first<{ name: string; starts_at: number; ends_at: number; title: string; tz: string; sheet_id: string }>();
  if (!row) throw new HttpError(404, "This shift was already cancelled, or the link is wrong.");
  return json({ name: row.name, title: row.title, tz: row.tz, start: row.starts_at, end: row.ends_at, sheetId: row.sheet_id });
}

async function cancelClaim(req: Request, env: Env, token: string): Promise<Response> {
  await rateLimit(env, `cancel:${clientIp(req)}`, 30, 3600);
  await readJson(req);
  if (!TOKEN_RE.test(token)) throw new HttpError(404, "This shift was already cancelled, or the link is wrong.");
  const digest = await hashToken(token);
  const res = await env.DB.prepare("DELETE FROM claims WHERE cancel_token_hash = ?").bind(digest).run();
  if (!res.meta.changes) throw new HttpError(404, "This shift was already cancelled, or the link is wrong.");
  return json({ ok: true });
}

// ---------- admin ----------

async function sheetByAdmin(env: Env, token: string): Promise<SheetRow> {
  if (!TOKEN_RE.test(token)) throw new HttpError(404, "This admin link isn't valid.");
  const digest = await hashToken(token);
  const sheet = await env.DB.prepare("SELECT id, title, note, tz FROM sheets WHERE admin_token_hash = ?").bind(digest).first<SheetRow>();
  if (!sheet) throw new HttpError(404, "This admin link isn't valid.");
  return sheet;
}

async function adminSheet(req: Request, env: Env, token: string, origin: string): Promise<Response> {
  await rateLimit(env, `adminread:${clientIp(req)}`, 120, 3600);
  if (!TOKEN_RE.test(token)) throw new HttpError(404, "This admin link isn't valid.");
  const sheet = await sheetByAdmin(env, token);
  const { results } = await env.DB.prepare(
    `SELECT s.id, s.starts_at, s.ends_at, c.name, c.email, c.email_verified, c.remind_before_min
       FROM slots s LEFT JOIN claims c ON c.slot_id = s.id
      WHERE s.sheet_id = ?
      ORDER BY s.starts_at`,
  )
    .bind(sheet.id)
    .all<{ id: string; starts_at: number; ends_at: number; name: string | null; email: string | null; email_verified: number | null; remind_before_min: number | null }>();

  return json({
    title: sheet.title,
    note: sheet.note,
    tz: sheet.tz,
    now: nowSec(),
    shareUrl: `${origin}/s/${sheet.id}`,
    slots: results.map((r) => ({
      id: r.id,
      start: r.starts_at,
      end: r.ends_at,
      name: r.name,
      email: r.email,
      verified: Boolean(r.email_verified),
      remind: r.remind_before_min ?? 0,
    })),
  });
}

async function clearClaim(req: Request, env: Env, token: string): Promise<Response> {
  await rateLimit(env, `admin:${clientIp(req)}`, 60, 3600);
  const sheet = await sheetByAdmin(env, token);
  const body = await readJson(req);
  await env.DB.prepare("DELETE FROM claims WHERE slot_id = ? AND slot_id IN (SELECT id FROM slots WHERE sheet_id = ?)")
    .bind(str(body.slotId, 40), sheet.id)
    .run();
  await audit(env, sheet.id, "clear", clientIp(req));
  return json({ ok: true });
}

async function rotateAdmin(req: Request, env: Env, token: string, origin: string): Promise<Response> {
  await rateLimit(env, `admin:${clientIp(req)}`, 20, 3600);
  await readJson(req);
  const sheet = await sheetByAdmin(env, token);
  const next = randomId(32);
  const digest = await hashToken(next);
  await env.DB.prepare("UPDATE sheets SET admin_token = ?, admin_token_hash = ? WHERE id = ?").bind(digest, digest, sheet.id).run();
  await audit(env, sheet.id, "rotate", clientIp(req));
  return json({ adminUrl: `${origin}/a/${next}` });
}

async function deleteSheet(req: Request, env: Env, token: string): Promise<Response> {
  await rateLimit(env, `admin:${clientIp(req)}`, 20, 3600);
  await readJson(req);
  const sheet = await sheetByAdmin(env, token);
  await env.DB.batch([
    env.DB.prepare("DELETE FROM claims WHERE slot_id IN (SELECT id FROM slots WHERE sheet_id = ?)").bind(sheet.id),
    env.DB.prepare("DELETE FROM slots WHERE sheet_id = ?").bind(sheet.id),
    env.DB.prepare("DELETE FROM sheets WHERE id = ?").bind(sheet.id),
  ]);
  await audit(env, sheet.id, "delete", clientIp(req));
  return json({ ok: true });
}

async function recoverSheets(req: Request, env: Env, origin: string): Promise<Response> {
  await rateLimit(env, `recover:${clientIp(req)}`, 5, 3600);
  const body = await readJson(req);
  if (!env.RECOVERY_KEY || !(await secretMatches(str(body.key, 200), env.RECOVERY_KEY))) throw new HttpError(403, "That recovery key is not right.");
  const { results } = await env.DB.prepare("SELECT id, title FROM sheets ORDER BY created_at").all<{ id: string; title: string }>();
  const sheets = [];
  for (const sheet of results) {
    const next = randomId(32);
    const digest = await hashToken(next);
    await env.DB.prepare("UPDATE sheets SET admin_token = ?, admin_token_hash = ? WHERE id = ?").bind(digest, digest, sheet.id).run();
    await audit(env, sheet.id, "recover", clientIp(req));
    sheets.push({ title: sheet.title, shareUrl: `${origin}/s/${sheet.id}`, adminUrl: `${origin}/a/${next}` });
  }
  return json({ sheets });
}

// ---------- reminders (cron) ----------

async function sendReminders(env: Env): Promise<void> {
  if (!env.RESEND_API_KEY) return;
  const now = nowSec();
  const { results } = await env.DB.prepare(
    `SELECT c.id, c.name, c.email, s.starts_at, s.ends_at, sh.title, sh.tz
       FROM claims c JOIN slots s ON s.id = c.slot_id JOIN sheets sh ON sh.id = s.sheet_id
      WHERE c.email IS NOT NULL AND c.email_verified = 1 AND c.remind_before_min > 0 AND c.reminded_at IS NULL
        AND s.starts_at > ? AND s.starts_at - c.remind_before_min * 60 <= ?
      LIMIT 200`,
  )
    .bind(now, now)
    .all<{ id: string; name: string; email: string; starts_at: number; ends_at: number; title: string; tz: string }>();

  for (const r of results) {
    const mail = reminderEmail({
      title: r.title,
      name: r.name,
      start: r.starts_at,
      end: r.ends_at,
      tz: r.tz,
      cancelUrl: null,
    });
    const ok = await sendEmail(env, r.email, mail.subject, mail.text);
    if (ok) await env.DB.prepare("UPDATE claims SET reminded_at = ? WHERE id = ?").bind(nowSec(), r.id).run();
  }
}
