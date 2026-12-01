import { Redis } from "@upstash/redis"

/**
 * HotMail / Outlook — real Microsoft mailboxes, read through the legacy Outlook REST v2 API.
 *
 * Microsoft Graph rejects tokens minted for the `outlook.office.com` scope, and personal
 * (consumers) accounts only expose mail scopes on that legacy endpoint, which still works.
 *
 * Credentials are bulk-imported into Redis (one key per address) — they never reach the browser:
 *   hm:acct:<email>   string  "<refresh_token>|<client_id>"
 *   hm:emails         set     every imported address
 *
 * Refresh tokens rotate: Microsoft returns a new one on most exchanges and kills the old one, so
 * the rotated value is written straight back to Redis.
 */

const TOKEN_URL = "https://login.microsoftonline.com/consumers/oauth2/v2.0/token"
// `Mail.Read` is rejected (AADSTS70000) by most of these tokens; `Mail.ReadWrite` is granted by all
// of them and also allows delete. No scope at all returns a token that cannot touch mail.
const SCOPE     = "https://outlook.office.com/Mail.ReadWrite offline_access"
const API       = "https://outlook.office.com/api/v2.0/me"

const CORS = {
  "Content-Type": "application/json",
  "Cache-Control": "no-store",
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, X-HM-Token, X-HM-Client",
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: CORS })

const redis = new Redis({
  url: process.env.UPSTASH_REDIS_REST_URL!,
  token: process.env.UPSTASH_REDIS_REST_TOKEN!,
})

// Access tokens live ~1h. Cached per address so a 5 s poll costs one exchange, not one per tick.
const cache = new Map<string, { token: string; exp: number }>()

function relativeTime(iso: string, now: number): string {
  const diff = Math.floor((now - new Date(iso).getTime()) / 1000)
  if (diff < 60)    return `${diff}s ago`
  if (diff < 3600)  return `${Math.floor(diff / 60)}m ago`
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`
  return `${Math.floor(diff / 86400)}d ago`
}

// Outlook stores one part only: HTML bodies get a tag-stripped twin so code detection and the
// "text" toggle still work.
function htmlToText(html: string): string {
  return html
    .replace(/<(style|script|head)\b[\s\S]*?<\/\1>/gi, " ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|tr|li|h[1-6])>/gi, "\n")
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&#(\d+);/g, (_, d) => String.fromCharCode(Number(d)))
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
}

const KEY = (email: string) => `hm:acct:${email}`

interface Cred { refresh: string; client: string }

/**
 * A visitor reading their own mailbox sends the refresh token and client id as headers on every
 * request (`X-HM-Token`, `X-HM-Client`). Nothing about them is written anywhere: no Redis, no
 * logs, no cache — the token only lives in the request and in the visitor's own browser.
 */
function visitorCred(req: Request): Cred | null {
  const refresh = req.headers.get("x-hm-token")?.trim()
  const client  = req.headers.get("x-hm-client")?.trim()
  return refresh && client ? { refresh, client } : null
}

async function credentials(email: string): Promise<Cred | null> {
  const raw = await redis.get<string>(KEY(email))
  if (!raw) return null
  const [refresh, client] = String(raw).split("|")
  return refresh && client ? { refresh, client } : null
}

/** Refresh-token → access-token. Asks for the scope we need, then falls back to whatever the
 *  token already has (some batches answer AADSTS70000 for an explicit scope). */
async function exchange(cred: Cred) {
  const call = async (scope?: string) => {
    const body: Record<string, string> = {
      client_id: cred.client,
      grant_type: "refresh_token",
      refresh_token: cred.refresh,
    }
    if (scope) body.scope = scope
    const r = await fetch(TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(body),
    })
    return { ok: r.ok, status: r.status, json: (await r.json().catch(() => ({}))) as any }
  }

  let res = await call(SCOPE)
  if (!res.ok || !res.json.access_token) res = await call()
  return res
}

async function accessToken(email: string, provided: Cred | null): Promise<string | null> {
  // Visitor credentials are never cached or rotated on our side.
  if (provided) {
    const ex = await exchange(provided)
    return ex.ok && ex.json.access_token ? ex.json.access_token : null
  }

  const hit = cache.get(email)
  if (hit && hit.exp > Date.now() + 60_000) return hit.token

  const cred = await credentials(email)
  if (!cred) return null

  const res = await exchange(cred)
  const j = res.json
  if (!res.ok || !j.access_token) {
    cache.delete(email)
    console.error("hotmail token", email, res.status, j.error)
    return null
  }
  // Rotated token — the old one is dead from here on.
  if (j.refresh_token && j.refresh_token !== cred.refresh) {
    await redis.set(KEY(email), `${j.refresh_token}|${cred.client}`)
  }
  cache.set(email, { token: j.access_token, exp: Date.now() + (Number(j.expires_in) || 3600) * 1000 })
  return j.access_token
}

async function ms(email: string, provided: Cred | null, path: string, method = "GET") {
  const token = await accessToken(email, provided)
  if (!token) return { ok: false, status: 401, data: null as any }
  const r = await fetch(API + path, { method, headers: { Authorization: `Bearer ${token}` } })
  const data = r.ok && r.status !== 204 ? await r.json().catch(() => null) : null
  if (!r.ok) console.error("hotmail api", method, r.status, JSON.stringify(data).slice(0, 200))
  return { ok: r.ok, status: r.status, data }
}

export default async function handler(req: Request): Promise<Response> {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS })

  const url    = new URL(req.url)
  const action = url.searchParams.get("action") ?? ""
  const email  = (url.searchParams.get("email") ?? "").toLowerCase().trim()
  const own    = visitorCred(req)

  // ── who is this token for? (visitor flow: paste a line, we say which inbox it opens) ──
  if (action === "whoami") {
    if (!own) return json({ error: "Missing X-HM-Token / X-HM-Client" }, 400)
    const ex = await exchange(own)
    if (!ex.ok || !ex.json.access_token) return json({ error: "Microsoft rejected that token" }, 401)
    const r = await fetch(`${API}?$select=EmailAddress`, {
      headers: { Authorization: `Bearer ${ex.json.access_token}` },
    })
    const j: any = await r.json().catch(() => ({}))
    const addr = String(j?.EmailAddress ?? "").toLowerCase()
    if (!r.ok || !addr) return json({ error: "Token works but exposes no mailbox" }, 401)
    return json({ email: addr })
  }

  // ── hand out a random imported account ─────────────────────────────────
  if (action === "account") {
    const domain = (url.searchParams.get("domain") ?? "").toLowerCase().trim()
    const all    = (await redis.smembers<string[]>("hm:emails")) ?? []
    const pool   = domain ? all.filter(e => e.endsWith("@" + domain)) : all
    if (!pool.length) return json({ error: "No HotMail accounts imported" }, 404)
    return json({ email: pool[Math.floor(Math.random() * pool.length)], total: pool.length })
  }

  // ── how many accounts sit on each domain (the picker shows these) ──────
  if (action === "counts") {
    const all = (await redis.smembers<string[]>("hm:emails")) ?? []
    const counts: Record<string, number> = {}
    for (const e of all) {
      const d = e.split("@")[1] ?? ""
      if (d) counts[d] = (counts[d] ?? 0) + 1
    }
    return json(counts)
  }

  if (!email) return json({ error: "Missing email" }, 400)

  if (action === "inbox") {
    const r = await ms(email, own,
      "/mailFolders/inbox/messages?$top=50" +
      "&$select=Id,Subject,From,ReceivedDateTime,IsRead,HasAttachments" +
      "&$orderby=ReceivedDateTime desc",
    )
    if (!r.ok) return json([], 200)
    const now = Date.now()
    return json((r.data?.value ?? []).map((m: any) => ({
      id:         String(m.Id),
      from:       m.From?.EmailAddress
        ? `${m.From.EmailAddress.Name || ""} <${m.From.EmailAddress.Address}>`.trim()
        : "unknown",
      subject:    m.Subject || "(no subject)",
      receivedAt: m.ReceivedDateTime ?? new Date().toISOString(),
      read:       Boolean(m.IsRead),
      timeAgo:    relativeTime(m.ReceivedDateTime ?? new Date().toISOString(), now),
    })))
  }

  if (action === "read") {
    const id = url.searchParams.get("id") ?? ""
    if (!id) return json({ error: "Missing id" }, 400)
    const r = await ms(email, own, `/messages/${encodeURIComponent(id)}?$select=Id,Subject,From,ReceivedDateTime,Body`)
    if (!r.ok) return json({ error: "Upstream " + r.status }, r.status)
    const m  = r.data
    const raw = String(m.Body?.Content ?? "")
    const isHtml = m.Body?.ContentType === "HTML"
    const receivedAt = m.ReceivedDateTime ?? new Date().toISOString()
    return json({
      id:         String(m.Id),
      from:       m.From?.EmailAddress
        ? `${m.From.EmailAddress.Name || ""} <${m.From.EmailAddress.Address}>`.trim()
        : "unknown",
      subject:    m.Subject || "(no subject)",
      receivedAt,
      read:       true,
      timeAgo:    relativeTime(receivedAt, Date.now()),
      text:       isHtml ? htmlToText(raw) : raw,
      html:       isHtml ? raw : "",
    })
  }

  if (action === "delete") {
    const id = url.searchParams.get("id") ?? ""
    if (!id) return json({ error: "Missing id" }, 400)
    const r = await ms(email, own, `/messages/${encodeURIComponent(id)}`, "DELETE")
    return json({ ok: r.ok }, r.ok ? 200 : 502)
  }

  return json({ error: "Unknown action" }, 400)
}

export const config = { runtime: "edge" }

