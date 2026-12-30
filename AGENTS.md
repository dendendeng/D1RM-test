# AGENTS.md

## Purpose & Repository Boundary
- This repository (`D1RM-test`) is the staging and testing copy of **D1RM** (`D壹` — Collaborative Campaign Relationship Mapper).
- Every change developed here must remain **drop-in compatible with production `D1RM`** and existing production rooms/data.
- **STRICT BOUNDARY — NEVER update `D1RM` without explicit permission**: Do **not** push, sync, open PRs against, or deploy to the production `D1RM` repository, production Cloudflare Pages project, or production Cloudflare D1 database unless the user explicitly instructs you to do so in the current request.

## Production Compatibility Contracts (DO NOT BREAK)
1. **Room IDs / Codes & Access Controls**
   - Room codes are 6-character uppercase alphanumeric strings generated from `ABCDEFGHJKMNPQRSTUVWXYZ23456789` (ambiguous `I, L, O, 0, 1` omitted) and normalized via `.trim().toUpperCase().replace(/[^A-Z0-9]/g, '')`.
   - Keep existing 6-character room IDs strictly valid. Do not change room code generation, normalization, or validation in any way that breaks lookup of existing rooms.
   - Do not add destructive room deletion, room code renaming, or changes to room `title`/`password_hash` mutability unless explicitly requested.
2. **Password Hashing**
   - Room passwords are stored in D1 as hex `SHA-256("${roomCode}:${password}")` (`hashPassword` in `functions/api/rooms/[[path]].js`).
   - Never change the hashing algorithm or salt format without a backward-compatible fallback that continues to authenticate existing `D1RM` rooms.
3. **D1 Database Schema (`schema.sql`)**
   - Existing `rooms` table columns: `code`, `title`, `password_hash`, `data`, `revision`, `updated_at`.
   - Only make **additive, backward-compatible** schema changes (e.g., `ALTER TABLE ... ADD COLUMN ... DEFAULT ...`). Never drop or rename existing columns or change their types.
4. **Room Payload & API Contract (`functions/api/rooms/[[path]].js`)**
   - `data` JSON must always preserve `nodes: []` and `edges: []`. Any new fields on rooms, nodes, or edges must be optional with safe defaults so legacy rooms load cleanly.
   - Preserve existing routes and auth headers:
     - `POST /api/rooms` (requires `creatorPasscode` matching `env.CREATOR_PASSCODE`)
     - `GET /api/rooms/:code/info`
     - `POST /api/rooms/:code/verify`
     - `GET /api/rooms/:code?since=<rev>` (header `X-Room-Password`)
     - `PUT /api/rooms/:code` (header `X-Room-Password`)
5. **URLs & Browser Storage Keys**
   - Keep `d_collaborative_relationship_mapper.html?room=<CODE>` (and `&local=1`) working so existing invite links and bookmarks never break.
   - Preserve browser storage keys:
     - `localStorage`: `dnd_yi_lang`, `dnd_yi_recent_rooms_v1`, `dnd_yi_campaign_room_<CODE>`, `dnd_yi_campaign_v1`
     - `sessionStorage`: `dnd_yi_room_pw_<CODE>`

## Concurrency & Sync Behavior
- Preserve the revision-based sync protocol (`revision = revision + 1` on `PUT /api/rooms/:code`, and `{ unchanged: true, revision }` on `GET /api/rooms/:code?since=<rev>`).
- Keep adaptive polling defaults (`ACTIVE_POLL_MS = 5000`, `IDLE_POLL_MS = 20000`) unless explicitly asked to tune them.
- If introducing optimistic locking or conflict detection in the future, make it opt-in / backward-compatible with older clients that do not send a base revision.

## Data Export / Import & Backups
- Preserve compatibility with the JSON export/import format (`D壹-<CODE>-YYYY-MM-DD.json`).
- Older exported JSON files must continue to import cleanly without errors, and any newly introduced fields must degrade gracefully with safe defaults.

## Architecture, Runtime & Visual Guardrails
- **Zero-Build Static Frontend**: Keep the existing static HTML + Tailwind CDN + vanilla JS structure (`index.html`, `d_collaborative_relationship_mapper.html`, `i18n.js`). Do not introduce a frontend bundler or framework migration unless explicitly requested.
- **Cloudflare Workers / Pages Runtime**: Keep `functions/api/rooms/[[path]].js` compatible with Cloudflare Pages Functions (Web APIs like `crypto.subtle`, `fetch`, `Response`, and D1 `.prepare().bind().first()/.run()` — no Node-only APIs unless `nodejs_compat` is explicitly configured).
- **Visual & Mobile Consistency**: Preserve the dark-mode indigo design palette (`#0b0d2b`, `#141742`, `#1b1f54`, `#23286b`, `#2d3382`), responsive mobile/touch ergonomics (`100dvh`, `env(safe-area-inset-*)`), and `D壹` branding.
- **Bindings & Secrets**: Never hardcode or commit real `CREATOR_PASSCODE` values, room passwords, tokens, or `.wrangler/` local state.

## Localization (`i18n.js`)
- Supported languages: English (`en`) and Traditional Chinese (`zh-Hant`, brand `D壹`).
- Every new or updated UI string (labels, buttons, tooltips, alerts, toasts, and error messages) must be added to **both** `en` and `zh-Hant` in `i18n.js`.

## Local Verification
- Start the local Cloudflare Pages + D1 dev server:
  ```bash
  wrangler pages dev . --d1=DB --binding CREATOR_PASSCODE=dev-passcode --port 8788
  ```
- Verify affected API endpoints and UI flows locally before opening a PR.

## Git, PR & D1RM Promotion Workflow
- Always work on feature branches and open pull requests in `D1RM-test` — **never push directly to `main`**.
- **Never apply, push, or sync changes to `D1RM` without the user's explicit permission.**
- At the end of every PR or task in `D1RM-test`, include a short **D1RM Sync Checklist** summarizing:
  1. Exact files modified that would need to be copied/synced to `D1RM`.
  2. Whether `schema.sql` requires a `wrangler d1 execute` migration on production (and the exact additive SQL if so).
  3. Whether any new Cloudflare Pages environment variables, secrets, or bindings are required.
