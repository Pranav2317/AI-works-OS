# Project 02: expected output and how to verify it

This is the acceptance plan for **AI Work OS** (Project 02 of the deck). Each check has a fixed expected result. Two ways to check:

* **Automatic:** `npm run verify` runs every check below on a fresh in-memory workspace and prints PASS/FAIL (no server or browser needed, about 10 s).
* **Manual:** follow the steps in a browser and compare what you see with the "Expected" column.

```powershell
npm run setup     # first time only
npm run verify    # every line must say PASS, ending with "ALL CHECKS PASSED"
```

---

## A. The demo from the slide (definition of done)

| # | Step (manual) | Expected, exactly |
|---|---|---|
| A1 | `npm start`, open http://localhost:3000, sign in as **Priya Shah** | Launch project. Launch health **No plan**, AI brief **100%**, brief box already filled in |
| A2 | Click **Generate plan →** | A proposal "Plan for Launch: 7 tasks" opens. **No tasks exist yet** |
| A3 | Before approving: avatar menu → **Switch user / sign out** → sign in as **Rahul Verma** → **Approvals** → open "Plan for Launch: 7 tasks" | It stays **pending**. Rahul can see it, but **Approve 7/7** and **Reject** are greyed out, with the note "Only Priya Shah or an admin can approve this." (The API refuses with **403** if he tries.) Then switch back to **Priya** for A4 |
| A4 | Click **Approve 7/7** | Board shows **Product:** Acceptance criteria, Mobile onboarding · **Engineering:** Auth service, Payments API, App integration · **Marketing:** Landing page, Launch creatives |
| A5 | Look at the owners (avatars) | Acceptance criteria and Mobile onboarding → Priya · Auth service → Rahul · Payments API → Sarthak · App integration → Rahul · Landing page and Launch creatives → Meera |
| A6 | Open Payments API, App integration, Mobile onboarding | Depends on: Auth service → Payments API → App integration → Mobile onboarding |
| A7 | Header cards | **Launch health: On track** · "All 7 open tasks on schedule." · **AI brief · on track: 100%** · "Auth is the critical path this week." |
| A8 | In chat, send `heads up — auth service is going to slip, probably 2 more days` (click the "Try:" box, then **Send**) | Nobody touches a task, and within about 1 s: |
| A9 | Auth service card | **Blocked**, red, text **BLOCKED · 2 days** |
| A10 | Launch health card | **At risk** · "**Auth delay pushes 3 dependent tasks.**" |
| A11 | AI brief card | **68%** · "Auth is the critical path this week." |
| A12 | "at risk" labels | Payments API, App integration, Mobile onboarding (and Auth service itself). Acceptance criteria, Landing page and Launch creatives stay on schedule |
| A13 | Chat | Work OS replies: "Flagged LCH-3 Auth service as blocked (+2 days) from …'s message. Launch health: At risk. Auth delay pushes 3 dependent tasks." |
| A14 | **Audit log** page | Header shows **100%** traceable. Every agent change has a proposal link and an "Approved by" (Priya, or `policy (auto-apply≥0.75)`) |
| A15 | In chat, click **Not a blocker · undo** | Back to **On track · 100%**, Auth service no longer blocked |

**Why 68%:** remaining work = 3+2+2+2+2+6+8 = 25 days. The at-risk chain (Auth 2 + Payments 2 + App 2 + Mobile 2 = 8) leaves 17 of 25 on track, which is **68%**. These numbers come from the health engine, not from AI.

## B. Blueprint features

| # | Feature | How to check manually | Expected |
|---|---|---|---|
| B1 | Meeting → decisions/actions | **Meetings** → **Extract decisions & actions** (transcript is already filled in) | Decisions: "Keep Apple Pay out of v2", "We'll go with Stripe test mode for the demo". Actions: "Finish the session refresh flow" (Rahul), "Draft the pricing FAQ for the landing page" (Meera), "Add load tests for the payments API" (Sarthak), plus a task proposal |
| B2 | Semantic search | Press **Ctrl+K**, type `sso session tokens` | First result: task **LCH-3 Auth service** |
| B3 | Duplicate work detection | Add a task "Payments API" in Engineering | Work OS comments on it: "Possible duplicate of LCH-4 "Payments API"…" |
| B4 | Dependency cycle protection | Open Auth service → add dependency "Payments API" | Refused: "That would create a dependency cycle" |
| B5 | Role-based access | Sign in as **Gus Guest** | Can read everything, but has no chat box and can't edit |
| B6 | Blocker resolved from chat | Send `auth service is unblocked now` while it is blocked | Auth service goes back to In progress |
| B7 | Weekly summary | Click **Weekly summary** under the board | A summary message from Work OS appears in chat |
| B8 | GitHub webhook | (Automatic) signed PR "LCH-4: …" merged | PR linked to LCH-4, and a "PR #42 merged → mark done?" proposal is created. A wrong signature gets **401** |
| B9 | Notifications | Bell icon after the plan is approved | Assignment and "blocked" notifications |

## C. Multi-tenancy (strict isolation)

| # | Check | Expected |
|---|---|---|
| C1 | Sign in as **Gina Park** (Globex) | Sees only the **Rollout** project, no Acme people |
| C2 | (Automatic) Gina calls Acme's project, task, proposal and signal URLs | Every one is **403 or 404** |
| C3 | Gina searches "auth service" / Alex searches "secret globex migration" | **0 results** for both. Neither company sees the other's data |

## D. Slide metrics

| # | Metric | Command | Expected |
|---|---|---|---|
| D1 | 100k+ workspace objects indexed | `npm run verify` (or `npm run bench`) | "Indexed 100,000 objects" |
| D2 | <1s semantic search | same | p95 **< 1000 ms** (about 300 ms on a laptop) |
| D3 | 100% agent actions auditable | same as A14 | 100% |
| D4 | Full test suite | `npm test` | `pass 20`, `fail 0` |

---

**If a manual check looks different:** avatar menu (top right) → **Reset demo data**, then start again at A1. Task dates are based on the day you approve the plan, so a plan approved on an earlier day will show slipped dates today.
