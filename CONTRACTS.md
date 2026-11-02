# Contracts — Babel Review Backend

User-facing rules this repo guarantees. Every rule names the tests that guard it; those tests are named `contract <ID>: …` and fail if the rule breaks.
Changing, weakening or deleting a rule or its contract tests needs the user's explicit approval in the conversation (see AGENTS.md).

## C-HTTP-1 — Every JSON route parses real served HTTP requests
Every route that takes a JSON body answers a JSON request sent over a real HTTP connection from its own handler (its result or its own `{ error }` message), never with the bare `400 Bad Request` of a failed body parse.
Why: from 1 Nov every JSON route answered a bare 400 because the parse hook read `context.path`, present under `app.handle` in tests but absent for served HTTP; review traffic was zero for ~36 h (fixed in 08ab6ec).
Guarded by:
- `src/app.test.ts` — `contract C-HTTP-1: every JSON route parses JSON bodies of requests served over HTTP, not only through app.handle`

## C-HTTP-2 — Oversized review bodies are refused with 413, audio uploads are not
Review, grading and Lab JSON bodies above 16 MiB (with or without Content-Length) are answered 413 "too large" and never reach the analytics log; drafting and broker requests keep the larger audio upload cap.
Why: review transcripts are persisted to session files and logs; drafting carries audio (README, `DRAFT_MAX_REQUEST_BODY_MB`).
Guarded by:
- `src/app.test.ts` — `contract C-HTTP-2: caps JSON bodies outside drafting so oversized payloads never reach the analytics log`

## C-HTTP-3 — Malformed requests are client errors, answered before any model call
A request with a malformed body (bad annotations, bad drafting row timing, wrong field types) is answered 400 with a message naming the problem, never 500/502, and makes no OpenRouter call.
Why: 068f43e and eb1cfd8 — malformed bodies reached metrics/the model and surfaced as server or upstream failures.
Guarded by:
- `src/app.test.ts` — `contract C-HTTP-3: reports every malformed review request body as a 400 client error`
- `src/app.test.ts` — `contract C-HTTP-3: rejects drafting rows whose timing is not a number or null before any model call`

## C-KEY-1 — Model requests run only on the caller's own OpenRouter key
Review, grading, template suggestions and Lab replays use the OpenRouter key supplied with the request; a server key is never a fallback, and a request without a key is answered 400 "OpenRouter key is required" without any model call (Lab prompt previews need no key).
Why: README "A server `OPENROUTER_API_KEY` is not a fallback"; users pay for their own requests.
Guarded by:
- `src/apps/review/lab.test.ts` — `contract C-KEY-1: blocks every unkeyed model route even when a server key exists, while allowing prompt previews`
- `src/shared/review-key.test.ts` — `contract C-KEY-1: keeps a supplied key request-local and never substitutes the server key`

## C-PAID-1 — A failed or invalid model answer never triggers a second paid request
When the decision provider fails (HTTP error, uncertain transport) or answers incompletely/out of range, the request fails after exactly one paid call: no automatic retry, repair request or fallback.
Why: README "Missing/invalid decision answers fail without a second paid repair request".
Guarded by:
- `src/shared/openrouter-decisions.test.ts` — `contract C-PAID-1: provider HTTP failure and uncertain transport outcomes do not issue another paid request`
- `src/shared/openrouter-decisions.test.ts` — `contract C-PAID-1: incomplete or foreign decision answers reject instead of silently losing findings`
- `src/apps/review/openrouter.test.ts` — `contract C-PAID-1: does not retry or fall back after an HTTP failure`
- `src/apps/grading/grading.test.ts` — `contract C-PAID-1: makes exactly one POST when decisions are incomplete or exceed offered caps`

## C-GRADE-1 — Grading returns every category within its cap and never invents grades
A grade result lists every review category with a score the evidence allows and a deterministic explanatory note; if the model's decisions are incomplete the grading fails instead of filling in scores.
Why: README grading rules ("chooses among permitted 1–3 scores for each category"; notes are application-generated).
Guarded by:
- `src/apps/grading/grading.test.ts` — `contract C-GRADE-1: offers only capped scores and returns every category with deterministic notes and evidence`
- `src/apps/grading/grading.test.ts` — `contract C-GRADE-1: does not fabricate grades or repair incomplete decisions`

## C-AUTH-1 — Lab and review history require the Lab login
Templates Lab pages and APIs, review history, prompt changes, pins and replays answer 401 without valid Lab Basic credentials.
Why: review history contains annotators' transcripts; README "Admin: `/templates-lab` … uses HTTP Basic Auth".
Guarded by:
- `src/apps/review/lab.test.ts` — `contract C-AUTH-1: protects recent history, prompt mutation and replay with Lab authentication`

## C-CORS-1 — Other origins cannot read Lab responses with cached credentials
Responses never allow credentialed CORS, so a page on another origin cannot read Lab or history data through the browser's cached Basic credentials.
Why: df55429 stopped allowing credentialed CORS.
Guarded by:
- `src/apps/review/lab.test.ts` — `contract C-CORS-1: never lets other origins read Lab responses with the browser's cached Basic credentials`

## C-DRAFT-1 — Retrying a draft never pays twice for one that is running
A retry with the same `draftSessionId` while that draft is running (even past 30 minutes) returns the running draft's rows without a second model call; a retry after a failed draft drafts again.
Why: bcc8c4c (a retry after 30 minutes started a second paid draft) and 4526076 (a retry replayed a cached failure).
Guarded by:
- `src/app.test.ts` — `contract C-DRAFT-1: reconciles an in-flight draft session through the plain generate route without a second model call`
- `src/app.test.ts` — `contract C-DRAFT-1: drafts again when a retry reuses the draftSessionId of a failed draft`
- `src/apps/drafting/session-store.test.ts` — `contract C-DRAFT-1: never evicts a draft that is still running and expires it 30 minutes after it settles`

## C-DRAFT-2 — A draft returns one row per input row, in order, even when a row fails
The draft has exactly the input rows, by id and in input order however responses finish; a row whose rewrite fails keeps its original text (marked failed) and the rest of the transcript continues.
Why: Gold applies draft rows by position and id; one bad row must not lose the transcript.
Guarded by:
- `src/apps/drafting/rewrite-service.test.ts` — `contract C-DRAFT-2: keeps row count and row ids aligned with the input contract`
- `src/apps/drafting/rewrite-service.test.ts` — `contract C-DRAFT-2: falls back only for the failing row and continues the transcript`
- `src/apps/drafting/rewrite-service.test.ts` — `contract C-DRAFT-2: keeps final draft rows in input order even when responses finish out of order`

## C-DRAFT-3 — Long draft streams stay alive until done
A streamed draft sends keepalive comments while rows are pending and ends with a `done` event, so proxies do not cut a long draft.
Why: drafts stream through nginx (74ff0b0); a stream idle while rows are drafted would be cut by proxy timeouts.
Guarded by:
- `src/app.test.ts` — `contract C-DRAFT-3: keeps long-running draft streams alive while waiting for rows`

## C-DRAFT-4 — A hung audio tool cannot stall a draft
An ffmpeg/ffprobe run exceeding `DRAFT_AUDIO_TOOL_TIMEOUT_MS` is killed and reported as a timeout instead of hanging the draft.
Why: 4b6752c — a hung audio tool stalled the draft forever.
Guarded by:
- `src/apps/drafting/audio-cues.test.ts` — `contract C-DRAFT-4: kills an audio tool that never exits and reports the timeout`

## C-LANES-1 — Each draft row hears its own speaker's lane
The audio sent with a draft row comes only from the lane of that row's speaker, also when lane names differ only in non-Russian letters.
Why: rows drafted from another speaker's audio produce wrong text.
Guarded by:
- `src/apps/drafting/rewrite-service.test.ts` — `contract C-LANES-1: passes matching speaker-lane audio clips into the normal row rewrite context`
- `src/apps/drafting/audio-cues.test.ts` — `contract C-LANES-1: matches speaker lanes whose names differ only in non-Russian letters`

## C-FEED-1 — The Community Center feed is valid and readable from the dashboard
`/community/feed.json` serves the checked-in, validated feed with CORS for `https://dashboard.babel.audio` (including preflight) and a 5-minute cache.
Why: a0b6cca — Community Center reads this feed.
Guarded by:
- `src/apps/community/feed.test.ts` — `contract C-FEED-1: checked-in content passes validation`
- `src/apps/community/feed.test.ts` — `contract C-FEED-1: serves the feed with dashboard CORS and a 5-minute cache`
- `src/apps/community/feed.test.ts` — `contract C-FEED-1: answers the preflight for the dashboard`

## C-FEED-2 — The feed never advertises background Draft text without the GPU warning
Every feed entry mentioning Gold's *Prepare Draft text in the background* says it loads the GPU and can make Babel stutter, and the feed says it is off by default (Gold 0.4.4+).
Why: Gold 0.4.2 enabled background Draft text by default and Babel stuttered on weak GPUs; Gold 0.4.4 made it off by default (9b02611).
Guarded by:
- `src/apps/community/feed.test.ts` — `contract C-FEED-2: every mention of background Draft text warns about GPU load and stutter and says it is off by default`

## C-HEALTH-1 — Health reports what is deployed, without calling OpenRouter
`/health` answers `ok`, the service name, backend version, deployed build commit/branch and `credentialMode: "user-key-required"`, and never calls OpenRouter.
Why: operators and deploy checks verify the running build through it.
Guarded by:
- `src/app.test.ts` — `contract C-HEALTH-1: serves the health route with backend metadata`

## C-PRIV-1 — The Gold Drafting privacy policy is published
`/gold-drafting-privacy` serves the Gold Drafting privacy policy as HTML at its canonical `https://reviewgen.ovh/gold-drafting-privacy` address.
Why: the Community Center feed links annotators to this address ("Что Gold Drafting отправляет и хранит").
Guarded by:
- `src/app.test.ts` — `contract C-PRIV-1: serves the dedicated gold drafting privacy page`
