import type { ProviderPlugin } from "./types"

// Real HotMail / Outlook mailboxes, read through the api/providers/hotmail proxy.
//
// Two ways in:
//   1. Our own stock — credentials live in Redis on the server, so each click on a HotMail domain
//      hands back a random imported account.
//   2. A visitor's own mailbox — they paste `email|password|refresh_token|client_id` once, we keep
//      it in *their* browser (localStorage) and send it as headers on every request. Nothing about
//      them is stored server-side: the proxy uses the header creds and never touches Redis.
//
// Manual refresh only — Microsoft throttles the mailbox API hard (429), and these inboxes are
// only opened to read a code. App.tsx already fetches on open and when the tab comes back.
const API = "/api/providers/hotmail"

const OWN_KEY = "hotmail:own"

export interface OwnAccount { email: string; token: string; client: string }

export function readOwn(): OwnAccount | null {
  try {
    const s = JSON.parse(localStorage.getItem(OWN_KEY) ?? "null")
    return s?.email && s?.token && s?.client ? s as OwnAccount : null
  } catch { return null }
}

export function forgetOwn() {
  try { localStorage.removeItem(OWN_KEY) } catch { /* ignore */ }
}

/**
 * Turns a pasted order line into an openable address.
 * Accepts `email|password|refresh_token|client_id` (any field order, password ignored) or just
 * `refresh_token|client_id`. The address Microsoft reports is the one we return — the pasted one
 * may be an alias.
 */
export async function connectOwn(line: string): Promise<string> {
  const parts = line.split("|").map(p => p.trim()).filter(Boolean)
  const client = parts.find(p => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(p))
  const token  = parts.find(p => p !== client && p.length > 60)
  if (!client || !token) throw new Error("Need a refresh token and a client id (email|password|token|client_id)")

  const res = await fetch(`${API}?action=whoami`, { headers: { "X-HM-Token": token, "X-HM-Client": client } })
  const data = await res.json().catch(() => ({}))
  if (!res.ok || !data?.email) throw new Error(data?.error ?? "That account could not be opened")

  const own: OwnAccount = { email: String(data.email).toLowerCase(), token, client }
  try { localStorage.setItem(OWN_KEY, JSON.stringify(own)) } catch { /* private mode */ }
  return own.email
}

/** Credentials for this address, only when the visitor pasted its line in this browser. */
function ownHeaders(email: string): Record<string, string> {
  const own = readOwn()
  if (!own || own.email !== email.toLowerCase()) return {}
  return { "X-HM-Token": own.token, "X-HM-Client": own.client }
}

const call = (action: string, email?: string, extra = "", method = "GET") =>
  fetch(
    `${API}?action=${action}` +
    (email ? `&email=${encodeURIComponent(email)}` : "") + extra,
    { method, headers: email ? ownHeaders(email) : undefined },
  )

// Every Microsoft mailbox domain. The stock domains above win by exact match; these catch a
// visitor's own address on anything else (@outlook.com, @live.com, @msn.com, @hotmail.fr, …).
const MS_DOMAINS = /^(outlook|hotmail|live|msn)\.(com|fr|de|es|it|nl|be|co\.uk|ca|com\.au|co\.id|co\.jp|co\.kr|com\.br|com\.mx|pt|pl|se|ru|in|ch|at|dk|fi|no)$/i

export default {
  id:      "hotmail",
  name:    "HotMail",
  domains: ["hotmail.com", "outlook.co.id", "outlook.fr"],
  enabled: true,
  customUsername: false,
  autoRefresh: false,

  matchDomain(email) {
    return MS_DOMAINS.test(email.split("@")[1] ?? "")
  },

  async createEmail(domain) {
    const res  = await call("account", undefined, `&domain=${encodeURIComponent(domain)}`)
    const data = res.ok ? await res.json() : null
    if (!data?.email) throw new Error("HotMail: no account available")
    return String(data.email)
  },

  async domainCounts() {
    const res = await call("counts")
    return res.ok ? await res.json() : {}
  },

  async fetchInbox(email) {
    const res = await call("inbox", email)
    if (!res.ok) return []
    const data = await res.json()
    return Array.isArray(data) ? data : []
  },

  streamInbox(_email, _onUpdate, onStatusChange) {
    // No polling loop on purpose: the list is fetched by fetchInbox on open / tab focus /
    // the refresh button. Marking the provider connected keeps the header honest.
    onStatusChange(true)
    return () => {}
  },

  async fetchMessage(email, meta) {
    const url = `${API}?action=read&email=${encodeURIComponent(email)}&id=${encodeURIComponent(meta.id)}`
    // A 429 here is Microsoft throttling, not a missing mail — one slow retry usually lands.
    for (let attempt = 0; attempt < 2; attempt++) {
      const res = await fetch(url, { headers: ownHeaders(email) })
      if (res.ok) return res.json()
      if (res.status !== 429) return null
      await new Promise(r => setTimeout(r, 1500))
    }
    return null
  },

  async deleteMessage(email, id) {
    await call("delete", email, `&id=${encodeURIComponent(id)}`, "DELETE")
  },
} satisfies ProviderPlugin
