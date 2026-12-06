# Lab test handoff: one lane per tester

This is for a group of testers (Claude chat sessions or people) checking OpenIdea Lab after every branch was merged into one. Each tester takes **one lane**, runs it end to end, and reports in the table at the bottom. A lane passes only when what Lab *does* matches what it is *supposed to do*. Write down both, even when they match.

## What changed

Everything that lived on separate branches is now in `main`:

| Came from | What it adds |
|---|---|
| `fix/lab-search-per-type` | Multi-type search sends one request per type (it used to send `type=hardware,code`, which returns nothing). Adds a 25 s timeout, one retry on 429/5xx, a 10-minute cache, and "Try again" after a failure |
| `develop` | `segment_photo` agent tool, multi-paper resolve, non-toy submit gate, Baseten Spark fallback, run export/import as JSON, scale line, agent start that answers at once |
| `cursor/muse-only-lab-pro-565e` | `/demo/paid` walkthrough and the Muse pay judge (`lib/pay-judge.ts`, `scripts/pay-judge.mjs`) |

## Before you start

- **Where:** the Vercel preview for this branch, or `pnpm dev` with `.env.local` from `.env.example`. Write down which one you used.
- **Keys the flows need:** `OPENIDEA_API_KEY` (search), `META_API_KEY` (Muse), `BASETEN_API_KEY` (photo only). Lane H checks what happens without them.
- **If `LAB_PASSCODE` is set,** every page redirects to `/enter` first. Get the passcode from the owner, never from the repo.
- **Spend:** each agent run costs cents on the Meta Model API. Keep to the runs your lane lists; do not loop.
- **Never paste** keys, passcodes or cookies into a report.

## Lanes

### A. Search (the fix)

Supposed to: return results for every type combination, and recover from a slow or busy upstream instead of hanging.

1. `/idea`: enter "low-cost soil moisture sensor". Expect resources from more than one type (code, hardware or papers), not an empty list.
2. `/photo`: upload a photo of a circuit board. The search after segmentation uses `hardware` + `code`. Expect results. **Before the fix this was empty.**
3. Run the same `/idea` query again within 10 minutes. Expect the same results, back almost at once (cache).
4. If you can make the search fail (wrong `OPENIDEA_API_KEY` locally), expect a plain error and a **Try again** button, not a blank page or a spinner that never ends.

### B. Idea flow (`/idea`)

Supposed to: turn an idea into a runnable prototype in a WebContainer, with Muse fixing errors.

1. Enter an idea. Expect search results, a knowledge-graph panel (or the flow carrying on if the graph is down), then a plan.
2. Expect code to be drafted and run in the browser. On a runtime error, expect a Muse fix and a rerun.
3. Expect an export / **Open in Studio** step at the end.

### C. Paper flow (`/paper`)

Supposed to: reproduce one figure or table from a paper in Pyodide, and give a verdict that a human signs off.

1. Paste the multi-paper input from `demo/paid/pro-run.json` (`input`). Expect **both** paper ids resolved.
2. Expect the sandbox log to show a `CHECK: pass` line with a measured number **and** a shuffled-baseline number.
3. Expect a verdict of `matches` or `partial` naming both numbers, and a **scale line** saying what the CPU run cut down versus the paper.
4. Expect submit to refuse until CHECK, baseline, scale line and verdict are all present (`lib/agent/verify/prototype.ts`).
5. Click **Sign off**, **Copy BibTeX**, **Open in Studio**. Expect a stamp under the verdict, `@misc` entries, and a Studio project whose description carries claim, verdict and sign-off.

### D. Agent console (`/agent`)

Supposed to: let Muse pick one tool per turn, show plan / act / observe live, and stop within `LAB_AGENT_MAX_TURNS`.

1. Start a run from an idea. Expect the page to answer at once and then update by polling. A "Failed to fetch" after about 60 s is the bug that `develop` fixed.
2. Expect tool calls from: `search_open`, `expand_graph`, `set_plan`, `draft_code`, `run_sandbox`, `fix_code`, `judge_paper`, `cite_sources`, `submit_prototype`, `request_human`, `finish`.
3. With a photo, expect `segment_photo` to appear as a tool. Expect a warming state on a Baseten cold start (30–90 s), not an error.
4. Expect a usage receipt at the end, including a fallback row if the Baseten Spark fallback was used.

### E. History, export and import (`/history`)

Supposed to: keep finished runs, and move them between machines as JSON.

1. After a run in B, C or D, open `/history`. Expect the run with claim, verdict, files and figures.
2. **Download** a run, then **import** that JSON (on another browser if you can). Expect the same run to appear, unchanged.

### F. Plans and limits

Supposed to: Free gets 2 Lab runs a month; Pro gets 25 at no more than $20 (`lib/lab-plan.ts`).

1. On Free (`LAB_PLAN` unset), start a third `/agent` run in a month. Expect "Free teaser allows 2 Lab runs / month. Upgrade to Lab Pro…" (`lib/agent/meter.ts`), not a crash.
2. Set `LAB_PRO_PRICE_USD=50` locally. Expect $20 shown: the price is capped.
3. On Free, **Copy BibTeX** should still work through the local fallback; platform BibTeX is Pro.

### G. Paid demo and pay judge

Supposed to: `/demo/paid` walks through a recorded Pro run without spending; the pay judge scores whether the result is worth paying for.

1. Open `/demo/paid` with **no keys**. Expect the full walkthrough to render from the fixture.
2. Locally: `pnpm test tests/pay-judge.test.ts` passes. `node scripts/pay-judge.mjs` needs `META_API_KEY` and makes **one** model call: run it once, and report the verdict and score.

### H. Gates and safety

Supposed to: protect the deployment and the budget.

1. With `LAB_PASSCODE` set: any page redirects to `/enter`. A wrong passcode gives "That passcode is not right." Repeated attempts end in "Too many attempts".
2. `/usage` without `?key=`: "Not authorised" (or "Set LAB_ADMIN_KEY…" if the key is not configured). It must never show spend without the key.
3. With `META_API_KEY` removed: pages still load and say what is missing; no stack traces.
4. Budget stop (`LAB_BUDGET_STOP_PCT`, default 90%): if you can lower `META_CREDIT_USD` locally, expect model routes to answer 429 with a budget message.

## Report

One row per step. **Status** is Pass, Fail or Blocked (say what blocked it).

| Lane | Step | Supposed to | Actually did | Status | Evidence (screenshot, log line, URL) |
|---|---|---|---|---|---|
| A | 1 | Results from more than one type | | | |

For every Fail, add:

- **What you did**: exact input and clicks.
- **What you expected**: from this document.
- **What happened**: error text, console log, network status.
- **Where it probably lives**: the file named in the lane, if one is.

## Already checked before this handoff

| Check | Result |
|---|---|
| `pnpm lint` | Clean |
| `pnpm typecheck` | Clean |
| `pnpm test` | 19 files, 124 tests pass |
| `pnpm build` | Succeeds; all pages and `/api/lab/*` routes built |
| Live flows with real keys | **Not checked.** That is what these lanes are for |
