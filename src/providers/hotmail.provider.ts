import type { ProviderPlugin } from "./types"

// Real HotMail / Outlook mailboxes, read through the api/providers/hotmail proxy.
// Credentials live in Redis on the server, so the address is not free-form: each click on a
// HotMail domain hands back a random imported account.
// Manual refresh only — Microsoft throttles the mailbox API hard (429), and these accounts are
// only opened to read a code. App.tsx already fetches on open and when the tab comes back.
const API = "/api/providers/hotmail"

const call = (action: string, email?: string, extra = "", method = "GET") =>
  fetch(
    `${API}?action=${action}` +
    (email ? `&email=${encodeURIComponent(email)}` : "") + extra,
    { method },
  )

export default {
  id:      "hotmail",
  name:    "HotMail",
  domains: ["hotmail.com", "outlook.co.id", "outlook.fr"],
  enabled: true,
  customUsername: false,
  autoRefresh: false,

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
    const url = `/api/providers/hotmail?action=read&email=${encodeURIComponent(email)}&id=${encodeURIComponent(meta.id)}`
    // A 429 here is Microsoft throttling, not a missing mail — one slow retry usually lands.
    for (let attempt = 0; attempt < 2; attempt++) {
      const res = await fetch(url)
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
