# AI Work OS: an AI operating system for teams

Project 02 from *7 projects that prove you can engineer software*. Think Jira or Lark, but the workspace understands what the team is doing. Give it a messy launch brief and it builds the plan. Then someone mentions a delay in chat, and it flags what is slipping and why, without anyone updating a task.

**Live demo:** https://ai-work-os-pzpv.onrender.com (free tier: the first load after idle can take up to a minute, and data resets on restart. Sign in as any demo user.)

![What you get after the demo](docs/expected-output.jpg)

## Quick start (Windows, macOS, Linux)

You only need **Node.js 22.18 or newer** (Node 24 recommended). There is no database to install: it uses SQLite, which is built into Node.

```powershell
npm run setup      # installs dependencies and builds the UI
npm start          # http://localhost:3000
```

**Check that you get the expected output:** `npm run verify` runs all 30 acceptance checks from [EXPECTED-OUTPUT.md](EXPECTED-OUTPUT.md) and prints PASS/FAIL (no server needed).

The first start creates a demo workspace in `data/workos.db`. Sign in by picking a demo user. No password is needed in demo mode.

## The demo (expected output)

1. Sign in as **Priya Shah** (Launch lead). The *Launch* project is empty and shows **No plan**.
2. The brief box is already filled in with the messy launch brief. Click **Generate plan →**.
   The plan agent proposes 7 tasks across Product / Engineering / Marketing, with owners, estimates and dependencies. Nothing exists yet.
3. Click **Approve 7/7**. The board appears:
   * **Launch health: On track** · "All 7 open tasks on schedule."
   * **AI brief · on track: 100%** · "Auth is the critical path this week."
4. In the chat, click the suggestion (or type it):
   `heads up — auth service is going to slip, probably 2 more days`
   *Tip: open a private window and sign in as **Rahul** to send it from him, and watch Priya's board update live.*
5. Within a second, **with nobody touching a task**, the dashboard matches the slide:

   | Card | Shows |
   |---|---|
   | Launch health | **At risk** · "Auth delay pushes 3 dependent tasks." |
   | AI brief · on track | **68%** · "Auth is the critical path this week." |
   | Board | Product: Acceptance criteria, Mobile onboarding · Engineering: **Auth service `BLOCKED · 2 days`**, Payments API, App integration · Marketing: Landing page, Launch creatives |

   Work OS also posts in chat: *"Flagged LCH-3 Auth service as blocked (+2 days) from Rahul Verma's message. Launch health: At risk. Auth delay pushes 3 dependent tasks."* Its message has **Why?** (opens the proposal) and **Not a blocker · undo** buttons.
6. Open **Audit log**: every agent change is listed with its proposal, the person it acted for, and who approved it (Priya, or the workspace auto-apply policy).

To check the same flow without a browser:

```powershell
npm run demo
```

Use **Reset demo data** (avatar menu, as Alex or Priya) or `npm run reset` (with the server stopped) to start over.

## What's in it (slide → code)

| Slide / blueprint item | Where |
|---|---|
| Launch health card, "pushes N dependent tasks" | `server/health.ts`: deterministic schedule, critical path, counterfactual impact |
| AI brief + "% on track" | `health.ts` (numbers) + `ai/agents.ts › writeBrief` (words, checked against the numbers) |
| Board by team, `BLOCKED · N days` | `web/src/Project.tsx` |
| Project / task / dependency graph | `server/domain.ts` (cycle-checked) |
| Realtime comments and presence | `server/realtime.ts` (WebSocket rooms, presence), live board/chat |
| Meeting transcription → decisions / actions | **Meetings** page → `ai/agents.ts › extractMeeting` → task proposal |
| Workspace-wide semantic search | `server/search.ts`: BM25 + vector + reciprocal-rank fusion (Ctrl K) |
| Role-based access control | `server/auth.ts › can()`: owner / admin / member / guest, plus approver checks |
| Notifications and deadline engine | `server/workers.ts`: notifier consumer and `deadlineTick` |
| GitHub / calendar / email integrations | `server/app.ts`: signed GitHub webhook, ICS calendar feed, inbound-email webhook, optional GitHub OAuth |
| Audit log for human + agent actions | the `events` table (append-only), **Audit log** page |
| Plan decomposition from a brief | `ai/agents.ts › planFromBrief` |
| Blocker and dependency detection | `ai/agents.ts › riskFromMessage` (chat and email) |
| Weekly project health summary | **Weekly summary** button → posts to chat |
| Duplicate work detection | `ai/agents.ts › checkDuplicate` and plan warnings |
| Agent actions with approval boundaries | `server/proposals.ts`: typed ops, validator, approve/reject, auto-apply policy |
| Multi-tenant SaaS | every table has `org_id`; scoped queries; `tests/tenancy.test.ts` |
| Event graph | `server/events.ts`: transactional outbox + idempotent consumers |

## Architecture

```
React (Vite) ──HTTP──► Node API ──► SQLite (node:sqlite)
   ▲  ◄──WebSocket──┘     │ every write + its event in ONE transaction
   │                      ▼
   │               events (outbox, append-only = audit log)
   │                      │ drained in order, idempotent per consumer
   │   ┌──────────┬───────┴──┬────────────┬───────────┬──────────┐
   │ indexer   health     chat-risk     duplicates   notifier   realtime
   │ (search)  (snapshot  (agent →      (agent →     (+deadline  (push to
   │            + brief)   proposal)     comment)     ticker)     rooms)
   └──────────────────────── WebSocket "changed" / "health" ◄──────┘
```

**Rules the code follows**

* **The numbers are calculated, not written by AI.** "At risk", 68%, "3 dependent tasks" and the critical path come from `computeHealth()`. The AI only writes the one-line brief and weekly summary, and any number in its text that isn't in the facts is rejected (the template is used instead).
* **Agents propose, people approve.** Agents can only emit a fixed list of ops (create task, set status, add dependency, comment, notify, link, open signal). There is no delete, no permission change, and no external send. Ops are validated (tenant, project, members, no cycles) twice: when proposed and when applied. High-confidence, low-risk chat signals are auto-applied by an explicit workspace policy (`auto_apply_threshold: 0.75`). The decider is recorded as `policy:…`, and one click undoes it.
* **Everything is an event.** Search, health, notifications, realtime and audit all read the same log. Consumers are idempotent, so a crash just resumes from where it stopped.

## AI engine

It works **offline by default** with a deterministic local engine (`server/ai/local.ts`): a rule-based brief parser, a chat-signal classifier (delay/blocker/resolved, days, task matching, negation, ambiguity), and a meeting extractor. That makes the demo exact and repeatable.

To use a hosted model, set `OPENAI_API_KEY` (any OpenAI-compatible API works with `OPENAI_BASE_URL` and `OPENAI_MODEL`). Every model answer is schema-checked; anything invalid, slow or failing falls back to the local engine. The sidebar shows which engine is active.

## Measured

| Metric (slide) | Result | How |
|---|---|---|
| 100k+ workspace objects indexed | 100,000 objects indexed in ~5 s | `npm run bench` |
| <1s semantic search | p95 ≈ 0.3 s at 100k objects (single core, laptop) | `npm run bench` |
| N tenants, strict isolation | 19 cross-tenant attacks, all 403/404; search and lists never leak | `tests/tenancy.test.ts` |
| 100% agent actions auditable | every agent change carries a proposal id and a decider | `tests/demo.test.ts` + Audit log header |

```powershell
npm test           # 20 tests: health engine, full demo over HTTP, tenancy, RBAC, webhooks, classifier
npm run bench
```

## Integrations

* **GitHub webhook:** `POST /api/integrations/github/acme`, signed with `GITHUB_WEBHOOK_SECRET` (`X-Hub-Signature-256`). PRs mentioning a task key (e.g. `LCH-4`) are linked to the task. A merged PR creates a "mark done?" proposal for the assignee.
* **Inbound email:** `POST /api/integrations/email/acme?token=<org inbound token>` with `{from, subject, text, project:"LCH"}`. It becomes a chat message, so delays mentioned in email are caught too.
* **Calendar:** **Calendar feed** button (admins) → an ICS URL with every due date and the target date. Subscribe to it from Google Calendar or Outlook.
* **GitHub sign-in (optional):** set `GITHUB_CLIENT_ID` / `GITHUB_CLIENT_SECRET`; users are matched by verified email.

## Scripts

| Command | Does |
|---|---|
| `npm run setup` | install + build UI |
| `npm start` | run the app on `PORT` (default 3000) |
| `npm run dev` | API with auto-restart + Vite hot reload on :5173 |
| `npm run verify` | 30 PASS/FAIL acceptance checks (EXPECTED-OUTPUT.md) |
| `npm run demo` | the deck demo in the terminal |
| `npm test` | test suite |
| `npm run bench` | 100k search benchmark |
| `npm run reset` | reset the demo workspace |

## Project layout

```
server/
  index.ts        boot: DB, workers, HTTP, WebSocket, deadline ticker
  app.ts          REST API, integrations, static files
  db.ts           SQLite schema + org-scoped helpers
  events.ts       transactional outbox, consumers, settle()
  domain.ts       all writes (tasks, deps, chat, docs, signals, notifications)
  health.ts       deterministic health engine (pure, unit-tested)
  proposals.ts    approval boundary: typed ops, validation, apply/reject
  search.ts       hybrid BM25 + vector index
  realtime.ts     WebSocket rooms + presence
  workers.ts      consumers: indexer, health, chat-risk, duplicates, notifier, realtime
  auth.ts         sessions, RBAC
  seed.ts         demo workspace (Acme + Globex)
  ai/llm.ts       provider adapter (local | OpenAI-compatible)
  ai/local.ts     deterministic local engine
  ai/agents.ts    plan, chat→risk, brief, meetings, duplicates, weekly summary
web/src/          React UI (board, chat, drawer, approvals, audit, meetings, docs, search)
tests/            node:test suites
scripts/          demo, bench, reset, dev
```

## Deliberate simplifications (and the production swap)

| Here | In production | Why it's swappable |
|---|---|---|
| SQLite + org-scoped queries | Postgres + row-level security + pgvector | All SQL lives in a few modules; the tenancy tests stay the same |
| In-process outbox consumers | BullMQ/Redis workers | Consumers are already idempotent and keyed by event id |
| Local hashed embeddings | Hosted embedding model | `embed()` in `search.ts` is the only function to change |
| Paste a transcript | Speech-to-text on uploaded audio | `extractMeeting()` takes text either way |
| Demo sign-in | OAuth only (`DEV_LOGIN=false`) | GitHub OAuth is already wired |
