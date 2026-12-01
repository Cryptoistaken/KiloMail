# KiloMail — CLAUDE.md

Disposable email web app. React 19 + Vite + Vercel edge functions + Upstash Redis + Cloudflare Worker.
Personal project — full rewrites are fine, no public users to protect.

---

## Stack at a glance

| Layer | Tech |
|---|---|
| Frontend | React 19, TypeScript, Vite, Tailwind v4 |
| Routing | Real paths (`/inbox`, `/docs`, `/<email>`) — `src/hooks/useRoute.ts`, host-aware |
| Hosts | `kilomail.tech` = landing + docs, `app.kilomail.tech` = inbox (`src/lib/host.ts`) |
| Styling | Tailwind v4 + shadcn/ui components in `src/components/ui/` |
| API | `api/` — plain `Request → Response` handlers, served by Vercel edge functions **and** Cloudflare Pages (`functions/api/[[path]].ts` router) |
| Storage | Upstash Redis — hash per inbox, body blobs keyed separately |
| Email ingest | Cloudflare Worker (`worker/`) receives MX, writes to Redis |
| CI | `.github/workflows/ci.yml` — type-check + lint + build on PRs, provider health on schedule |

---

## Repo layout

```
src/
  App.tsx                        main app shell, all state lives here
  lib/
    types.ts                     MessageMeta, MessageFull, Panel, shared constants
    history.ts                   localStorage inbox history (MAX_HISTORY = 500)
    codes.ts                     OTP detection — measured against test/data, see test/README.md
    links.ts                     verification-link detection — same rules
    host.ts                      siteMode() / appUrl() / resolveAppBase(): apex vs app. subdomain
    prompt.ts                    the "Copy prompt" agent setup prompt on the landing page
    utils.ts                     cn() only
    names.ts                     shared name arrays + generateUsername() — used by all providers
  hooks/
    useRoute.ts                  real-path router hook + navigate()
    useTheme.ts                  watches the <html> classes: light | dark | 3d | 3l
  providers/
    types.ts                     ProviderPlugin interface — do not change without updating all providers
    registry.ts                  auto-discovery via import.meta.glob — NEVER EDIT
    kilolabs.provider.ts         OWN domains (factoryai.tech, kilomail.my.id, kilosms.web.id, kilomail.tech) | SSE | delete supported
    guerrillamail.provider.ts    guerrillamail.com | sharklasers.com | grr.la | spam4.me — sid_token kept in localStorage
    maildrop.provider.ts         maildrop.cc — GraphQL upstream
    tempmailplus.provider.ts     mailto.plus | fexbox.org | fexpost.com | fextemp.com | merepost.com
    tempmailio.provider.ts       7 domains, server-assigned addresses (createEmail)
    hotmail.provider.ts          hotmail.com / outlook.co.id / outlook.fr + visitor's own mailbox (token in
                                 their browser, forwarded as X-HM-Token headers — nothing stored server-side)
    mailtm.provider.ts           maxxspace.com — DISABLED (enabled: false), see note in the file
  app/
    views/
      Landing.tsx                marketing page shown to first-time visitors
      DocsView.tsx               public API reference at #/docs — free, no key, no rate limits
      InboxView.tsx              message list sidebar
      MessageView.tsx            message body pane (iframe for HTML, pre for text)
      HistoryView.tsx            previously used addresses
    components/
      Background.tsx             decorative background
      Logo.tsx                   SVG logo
      MessageSkeleton.tsx        loading skeleton

api/
  inbox/
    index.ts                     POST — mint a random address + its URLs
    [email].ts                   GET inbox list · DELETE whole inbox (own domains only)
    [email]/
      code.ts                    GET — newest code or verification link in one call
      stream                     SSE stream (own domains only)
      [id].ts                    GET + DELETE single message (own domains only)
  providers/
    <id>.ts                      one edge proxy per third-party provider (guerrillamail, maildrop, …)
  webhook.ts                     receives inbound mail from Cloudflare, writes to Redis
  test.ts                        inject a fake email (TEST_MODE=1 only)

functions/
  api/
    [[path]].ts                  Cloudflare Pages router — dispatches /api/* to the handlers above.
                                 The api files parse the URL themselves, so nothing is duplicated;
                                 the router only maps paths and exposes env to process.env.

worker/
  index.ts                       Cloudflare Email Worker — parses MIME, writes to Redis

.github/
  workflows/ci.yml               single workflow: check + build + health
  scripts/health-check.mjs       provider smoke test script
```

---

## Key types

```ts
// src/lib/types.ts

interface MessageMeta {
  id: string          // always a string, even if upstream uses numbers
  from: string        // "Name <email>" or just "email"
  subject: string     // "(no subject)" if blank
  receivedAt: string  // ISO 8601
  read: boolean
  timeAgo: string     // "2m ago", "5h ago", "3d ago"
}

interface MessageFull extends MessageMeta {
  read: boolean       // true after fetch
  text: string        // plain text body
  html: string        // HTML body
}

type Panel = "inbox" | "history"

// Constants
const BASE   = ""                     // same-origin: all API calls are /api/... — no host baked in
const DOMAIN = "factoryai.tech"       // first own domain (the list lives in kilolabs.provider.ts)
```

---

## Provider plugin system

Providers are **auto-discovered** via `import.meta.glob` in `registry.ts`. Do not touch that file.

**Own vs third-party:** `App.tsx` treats the `kilolabs` provider as ours — its domains are the "Own" tab,
every other domain lands in the "3rd party" tab (same split in `DocsView`). Adding a domain to
`kilolabs.provider.ts` is enough for the UI; mail only arrives once the Cloudflare worker and the
`api/inbox/*` guards accept it too.

**Public API docs:** `#/docs` renders `DocsView.tsx` — a standalone page (own route, back button, linked
from the Landing page) that documents every endpoint and builds the provider table from `ALL_PROVIDERS`,
so it never goes stale. Keep the "free · no API key · no rate limits" claim true: there is no rate
limiting anywhere in the code today.

### Adding a provider — 3 files

1. `src/providers/<name>.provider.ts` — frontend plugin
2. `api/providers/<name>.ts` — the proxy handler
3. one line in the `PROVIDERS` map in `functions/api/[[path]].ts` (Pages routing needs a literal import)

Drop them, redeploy. That's it.

### Deploying

Cloudflare Pages `kilomail` is the one that serves `kilomail.tech` (site + `/api` through
`functions/`). Vercel is a backup target for the same code.

**A push is not reliably enough** — the project has been seen serving a build several commits
old. Deploy and verify:

```bash
npm run build
npx wrangler pages deploy dist --project-name kilomail --branch main --commit-dirty=true
# then compare assets/index-*.js on https://kilomail.tech/ with dist/index.html
```

Pages project settings: build `npm run build`, output `dist`, env `UPSTASH_*` + `WEBHOOK_SECRET`
+ `NODE_VERSION=22`, flag `nodejs_compat` (so `process.env` reaches the handlers). New `/api`
routes need both the handler file **and** a line in `functions/api/[[path]].ts`.

The frontend calls `/api/...` relative, so it works on either host with no code change.
Local API testing on the real runtime: `npm run build && npx wrangler pages dev dist --compatibility-flag=nodejs_compat`
(reads `.dev.vars`, which is gitignored).

### Removing a provider — delete both files, redeploy.

### Disabling without deleting — set `enabled: false` in the provider file.

### ProviderPlugin interface (must satisfy)

```ts
interface ProviderPlugin {
  id: string
  name: string
  domains: string[]
  enabled: boolean

  fetchInbox(email: string): Promise<MessageMeta[]>

  // Must return a cleanup function — called on inbox switch / navigation
  streamInbox(
    email: string,
    onUpdate: (msgs: MessageMeta[]) => void,
    onStatusChange: (connected: boolean) => void,
  ): () => void

  fetchMessage(email: string, meta: MessageMeta): Promise<MessageFull | null>

  deleteMessage?(email: string, id: string): Promise<void>  // undefined = UI hides delete button
  generateUsername?(domain: string): string                 // undefined = falls back to shared generateUsername() from @/lib/names
}
```

### Rules

- Polling providers: use recursive `setTimeout`, not `setInterval` — avoids overlap when calls are slow
- SSE wire format App.tsx expects:
  ```
  data: {"type":"connected"}\n\n
  data: {"type":"update","messages":[...]}\n\n
  ```
- Never use `this.fetchInbox()` inside `streamInbox` — the object literal has no `this` binding when used with `satisfies`. Inline the fetch instead.
- `deleteMessage` being `undefined` → App.tsx removes the message from local state only, no API call
- **Username generation — do NOT write your own name arrays in a new provider.** Import and call `generateUsername` from `@/lib/names` instead:
  ```ts
  import { generateUsername } from "@/lib/names"
  // then in the provider object:
  generateUsername() { return generateUsername() },
  ```
  Only skip `generateUsername` entirely if you want the shared generator to be used automatically via the App.tsx fallback (same result). Adding names belongs in `src/lib/names.ts`, not in provider files.

### Complete worked example

Replace `myservice` / `myservice.com` throughout. This compiles and satisfies the interface as-is.

**`src/providers/myservice.provider.ts`**

```ts
import type { ProviderPlugin } from "./types"
import type { MessageMeta, MessageFull } from "@/lib/types"
import { generateUsername } from "@/lib/names"

const BASE     = "https://kilomail.vercel.app"
const POLL_MS  = 5_000

function relativeTime(iso: string, now: number): string {
  const diff = Math.floor((now - new Date(iso).getTime()) / 1000)
  if (diff < 60)    return `${diff}s ago`
  if (diff < 3600)  return `${Math.floor(diff / 60)}m ago`
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`
  return `${Math.floor(diff / 86400)}d ago`
}

export default {
  id:      "myservice",
  name:    "MyService",
  domains: ["myservice.com"],
  enabled: true,

  generateUsername(_domain) { return generateUsername() },

  async fetchInbox(email) {
    const res = await fetch(
      `${BASE}/api/providers/myservice?action=inbox&email=${encodeURIComponent(email)}`
    )
    if (!res.ok) return []
    const data = await res.json()
    return Array.isArray(data) ? data : []
  },

  // SSE variant — swap for polling block below if the upstream has no push API
  streamInbox(email, onUpdate, onStatusChange) {
    const es = new EventSource(
      `${BASE}/api/providers/myservice?action=stream&email=${encodeURIComponent(email)}`
    )
    es.onmessage = (e) => {
      const d = JSON.parse(e.data)
      if (d.type === "connected") onStatusChange(true)
      if (d.type === "update")    onUpdate(d.messages as MessageMeta[])
    }
    es.onerror = () => onStatusChange(false)
    return () => es.close()
  },

  // Polling variant (use instead of SSE when upstream has no push):
  // streamInbox(email, onUpdate, onStatusChange) {
  //   let active = true
  //   const poll = async () => {
  //     if (!active) return
  //     try {
  //       const res = await fetch(`${BASE}/api/providers/myservice?action=inbox&email=${encodeURIComponent(email)}`)
  //       if (!res.ok) throw new Error("fetch failed")
  //       const data = await res.json()
  //       onUpdate(Array.isArray(data) ? data : [])
  //       onStatusChange(true)
  //     } catch { onStatusChange(false) }
  //     if (active) setTimeout(poll, POLL_MS)
  //   }
  //   poll()
  //   return () => { active = false }
  // },

  async fetchMessage(email, meta) {
    const res = await fetch(
      `${BASE}/api/providers/myservice?action=read&email=${encodeURIComponent(email)}&id=${encodeURIComponent(meta.id)}`
    )
    if (!res.ok) return null
    return res.json() as Promise<MessageFull>
  },

  // Remove if upstream has no delete API — UI will hide the button automatically
  async deleteMessage(email, id) {
    await fetch(
      `${BASE}/api/providers/myservice?action=delete&email=${encodeURIComponent(email)}&id=${encodeURIComponent(id)}`,
      { method: "DELETE" }
    )
  },
} satisfies ProviderPlugin
```

**`api/providers/myservice.ts`**

```ts
const UPSTREAM = "https://api.myservice.com"  // swap for the real upstream base URL

const CORS = {
  "Content-Type": "application/json",
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
}

export default async function handler(req: Request): Promise<Response> {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS })

  const url    = new URL(req.url)
  const action = url.searchParams.get("action") ?? ""
  const email  = (url.searchParams.get("email") ?? "").toLowerCase().trim()
  if (!email) return json({ error: "Missing email" }, 400)

  // ── inbox list ─────────────────────────────────────────────────────────
  if (action === "inbox") {
    const r = await fetch(`${UPSTREAM}/messages?email=${encodeURIComponent(email)}`)
    if (!r.ok) return json([], 200)
    const raw = await r.json()
    const now = Date.now()
    return json((raw.messages ?? []).map((m: any) => ({
      id:         String(m.id),
      from:       m.sender ?? "unknown",
      subject:    m.subject ?? "(no subject)",
      receivedAt: m.date ?? new Date().toISOString(),
      read:       false,
      timeAgo:    relativeTime(m.date ?? new Date().toISOString(), now),
    })))
  }

  // ── SSE stream ─────────────────────────────────────────────────────────
  if (action === "stream") {
    const encoder = new TextEncoder()
    let lastHash = ""
    let closed   = false

    const stream = new ReadableStream({
      start(ctrl) {
        const send = (data: object) => {
          if (closed) return
          try { ctrl.enqueue(encoder.encode(`data: ${JSON.stringify(data)}\n\n`)) } catch {}
        }
        send({ type: "connected" })

        const poll = async () => {
          if (closed) return
          try {
            const r = await fetch(`${UPSTREAM}/messages?email=${encodeURIComponent(email)}`)
            if (r.ok) {
              const raw = await r.json()
              const msgs = raw.messages ?? []
              const hash = msgs.map((m: any) => m.id).join(",")
              if (hash !== lastHash) {
                lastHash = hash
                const now = Date.now()
                send({ type: "update", messages: msgs.map((m: any) => ({
                  id: String(m.id), from: m.sender ?? "unknown",
                  subject: m.subject ?? "(no subject)",
                  receivedAt: m.date ?? new Date().toISOString(),
                  read: false, timeAgo: relativeTime(m.date ?? new Date().toISOString(), now),
                })) })
              }
            }
          } catch {}
          if (!closed) setTimeout(poll, 5_000)
        }
        poll()
        setTimeout(() => { closed = true; try { ctrl.close() } catch {} }, 295_000)
      },
      cancel() { closed = true },
    })

    return new Response(stream, {
      headers: {
        "Content-Type": "text/event-stream", "Cache-Control": "no-cache",
        "Access-Control-Allow-Origin": "*", "X-Accel-Buffering": "no",
      },
    })
  }

  // ── read single message ────────────────────────────────────────────────
  if (action === "read") {
    const id = url.searchParams.get("id") ?? ""
    if (!id) return json({ error: "Missing id" }, 400)
    const r = await fetch(`${UPSTREAM}/messages/${encodeURIComponent(id)}`)
    if (!r.ok) return json({ error: "Not found" }, 404)
    const m = await r.json()
    return json({
      id:         String(m.id),
      from:       m.sender ?? "unknown",
      subject:    m.subject ?? "(no subject)",
      receivedAt: m.date ?? new Date().toISOString(),
      read:       true,
      timeAgo:    relativeTime(m.date ?? new Date().toISOString(), Date.now()),
      text:       m.text ?? "",
      html:       m.html ?? "",
    })
  }

  // ── delete (optional) ──────────────────────────────────────────────────
  if (action === "delete") {
    const id = url.searchParams.get("id") ?? ""
    if (!id) return json({ error: "Missing id" }, 400)
    await fetch(`${UPSTREAM}/messages/${encodeURIComponent(id)}`, { method: "DELETE" })
    return json({ ok: true })
  }

  return json({ error: "Unknown action" }, 400)
}

function relativeTime(iso: string, now: number): string {
  const diff = Math.floor((now - new Date(iso).getTime()) / 1000)
  if (diff < 60)    return `${diff}s ago`
  if (diff < 3600)  return `${Math.floor(diff / 60)}m ago`
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`
  return `${Math.floor(diff / 86400)}d ago`
}

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: CORS })
}

export const config = { runtime: "edge" }
```

### After creating the two files — checklist

- [ ] `domains` in the provider file don't overlap with any existing provider
- [ ] `id` is unique across all providers (`kilolabs`, `hd`, `edu`, …)
- [ ] `relativeTime` is local to each API file — do not import across files
- [ ] Add the new domain(s) to `.github/scripts/health-check.mjs` under a new provider entry so CI monitors it
- [ ] If the upstream requires auth tokens, add them as Vercel env vars and read via `process.env.*` in the `api/` file only — never in `src/`

---

## Redis schema (kilolabs only)

```
inbox:<email>          Redis hash — field = message id, value = JSON MessageMeta
body:<id>              Redis string — JSON { text, html }  (TTL per message)
```

- Inbox hash expires 30 days after the last delivery (`EXPIRE` reset on write); each message also carries `expiresAt` and body keys use a 30-day TTL
- Messages whose `expiresAt` has passed are filtered out on read and pruned from the hash
- Max 500 messages per inbox — oldest trimmed on write when exceeded (`MAX_MESSAGES` in
  `worker/index.ts`, `api/webhook.ts` and `api/test.ts` — change all three together)
- Worker and webhook use the same 30-day TTL

---

## App state (App.tsx)

All meaningful state lives in `App.tsx`. There is no global store.

```
email          string            current inbox address
messages       MessageMeta[]     current inbox list
fullMsg        MessageFull|null  currently open message
loading        boolean           initial inbox fetch in progress
connected      boolean           SSE/poll connection status
selectedId     string|null       open message id
panel          Panel             "inbox" | "history"
bodyCodes      Record<id,code>   prefetched OTP codes from message bodies
```

`msgCache` (ref) — `Map<id, MessageFull>` — in-memory cache, cleared on inbox switch.
`readIds` (ref) — `Set<id>` — tracks read state locally; avoids roundtrip on re-open.
`stopStream` (ref) — holds the cleanup fn returned by `provider.streamInbox`.

---

## CI workflow (`.github/workflows/ci.yml`)

Three jobs, one file:

| Job | When | Does |
|---|---|---|
| `check` | PR + manual | `tsc --build` on `src/`, inline tsconfig for `api/`, ESLint |
| `build` | PR + manual (after check) | `npm run build` (same as Vercel: `tsc -b && vite build`) |
| `health` | Schedule every 6 h + manual | Runs `.github/scripts/health-check.mjs` against live URL |

No push triggers. No deploy steps anywhere.

Health job needs secret: `KILOMAIL_BASE_URL` (e.g. `https://kilomail.vercel.app`).

---

## Env vars

| Var | Used by | Purpose |
|---|---|---|
| `UPSTASH_REDIS_REST_URL` | `api/`, `worker/` | Redis connection |
| `UPSTASH_REDIS_REST_TOKEN` | `api/`, `worker/` | Redis auth |
| `WEBHOOK_SECRET` | `api/webhook.ts` | Validates inbound mail from Cloudflare |
| `TEST_MODE` | `api/test.ts` | Set to `"1"` to enable test email injection endpoint |
| `DOMAIN` | `worker/wrangler.toml` | Cloudflare Worker binding for the MX domain |

---

## Things that must not change without care

- **`src/providers/types.ts`** — the `ProviderPlugin` interface. Changing it requires updating all three provider files.
- **`src/providers/registry.ts`** — auto-discovery. Never edit.
- **Redis key schema** — `inbox:<email>` hash + `body:<id>` string. `api/inbox/[email].ts`, `api/webhook.ts`, `api/test.ts`, and `worker/index.ts` all depend on this shape.
- **SSE event format** — `{ type: "connected" }` / `{ type: "update", messages: [] }`. App.tsx parses this directly.
- **`satisfies ProviderPlugin`** on every provider default export — keeps TypeScript honest without widening the return type.

---

## Known patterns / gotchas

- `timeAgo` is computed at fetch time and not re-computed on re-render. Stale for long-lived sessions — acceptable for a disposable inbox tool.
- `extractCode()` / `extractActionLink()` live in `src/lib/codes.ts` and `src/lib/links.ts`. They are tuned against ~10k real mails in `test/data/` — change them with `bun test/verify.ts` open (baseline: 7,804 codes, 0 wrong; 149 links). The `/api/inbox/:email/code` endpoint uses the same two functions, so the UI and the API never disagree.
- `Landing.tsx` no longer lists domains; the hero is Revyl's shape (headline → sub → white shell with *Open inbox* + *Copy prompt*). `src/lib/prompt.ts` builds the copied prompt from `appBase()`.
- Themes: `light`, `dark`, `3d` (`.dark` + `.theme3d`), `3l` (`.theme3l`). Token blocks and the unlayered `.surface3d` / `.panel3d` / `.cta3d` / `.revyl-ramp` rules are all in `src/index.css`. App panes stay solid; only the landing cards are glass.
- `useTheme.ts` lives in `src/hooks/` only. The copy that was in `src/lib/` has been deleted.
- The dock buttons in `App.tsx` wrap a tooltip trigger `<button>`, so `data-buzz` is read from the nearest `[data-buzz]` ancestor, not from the element under the finger (`src/lib/haptics.ts`).
- `SettingsView.tsx` has been deleted — it was never wired up. If you want a settings panel, add `"settings"` back to the `Panel` type and render it in `App.tsx`.
- `hd.provider.ts` polling: the poll loop inlines its own fetch rather than calling `this.fetchInbox` — `this` is not available in an object literal passed to `satisfies`.

