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

## C-TEXT-1 — Annotation text may be a string, a number or missing; numbers read as their digits
Review, grading and review-submission requests accept segment `content` as a string, a JSON number or absent/null: `content: 11` is read as the text "11", missing content as "" — never a 400 or a dropped segment. Other non-text content stays a 400.
Why: Babel started delivering digit-only segment text as JSON numbers (`content: 11`); fixed client-side in Helper 1.0.318, Gold 0.4.5, Review Helper 0.3.30 and here in 517f12f.
Guarded by:
- `src/app.test.ts` — `contract C-TEXT-1: reads numeric segment content as its digits and missing content as empty text`
- `src/apps/review/numeric-content.test.ts` — `contract C-TEXT-1: review generate and grade take numeric (11 -> "11") and missing ("") segment content as text and reach OpenRouter`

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

## C-LOCAL-REVIEW-1 — A local template choice describes its own observed edit
The offline reviewer binds L1/L2 evidence to its individual D1 question. For a provable plain internal comma insertion it cannot offer a missing end mark or a deleted redundant comma. Mixed lexical edits and edits inside markup retain their wider choices. A local preview may return no template or refer the decision to a human.
Guarded by:
- `src/apps/review/local-decisions.test.ts` — `contract C-LOCAL-REVIEW-1: an internal insertion and a terminal insertion on one lane cannot exchange template sets`

## C-AUTH-1 — Lab and review history are readable only with the Lab login
Templates Lab pages and APIs, review history, prompt changes, pins and replays answer 401 without valid Lab Basic credentials, and responses never allow credentialed CORS, so a page on another origin cannot read them through the browser's cached credentials.
Why: review history contains annotators' transcripts (README "uses HTTP Basic Auth"); df55429 stopped allowing credentialed CORS.
Guarded by:
- `src/apps/review/lab.test.ts` — `contract C-AUTH-1: protects recent history, prompt mutation and replay with Lab authentication`
- `src/apps/review/lab.test.ts` — `contract C-AUTH-1: never lets other origins read Lab responses with the browser's cached Basic credentials`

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

## C-DRAFT-3 — A long draft never stalls silently
A streamed draft sends keepalive comments while rows are pending and ends with a `done` event, and an ffmpeg/ffprobe run exceeding `DRAFT_AUDIO_TOOL_TIMEOUT_MS` is killed and reported as a timeout instead of hanging the draft.
Why: drafts stream through nginx (74ff0b0), whose timeouts cut idle streams; 4b6752c — a hung audio tool stalled the draft forever.
Guarded by:
- `src/app.test.ts` — `contract C-DRAFT-3: keeps long-running draft streams alive while waiting for rows`
- `src/apps/drafting/audio-cues.test.ts` — `contract C-DRAFT-3: kills an audio tool that never exits and reports the timeout`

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

## C-DIAG-1 — Helper diagnostics keep only documented, aggregated fields; the summary needs the ops token
`POST /api/helper/diagnostics` answers 204 and stores only daily counts per helperVersion/check/status/reason (plus Gold version and browser major); unknown fields, task data, URLs, names and IPs are never stored. `GET /api/helper/diagnostics/summary` answers 401 without the `OPS_WATCH_TOKEN` bearer (503 when no token is configured).
Why: Helper's startup check detected Babel's numeric `content` but only told the user; reports must reach operators without collecting annotators' data (5c3ff81).
Guarded by:
- `src/apps/ops/diagnostics.test.ts` — `contract C-DIAG-1: stores only the documented fields as daily counts per helperVersion/check/reason and answers 204`
- `src/apps/ops/diagnostics.test.ts` — ``contract C-DIAG-1: the summary needs the OPS_WATCH_TOKEN bearer and sums days since `since` ``

## C-DIAG-2 — Helper can report from its extension, without widening CORS elsewhere
The diagnostics route answers the Helper extension origin's (and the dashboard's) preflight and POST, without credentials; other origins get no CORS, and every other route keeps the app-wide CORS list.
Why: Helper posts from `chrome-extension://dldjgploldmldipplklepcpjdjhehald`; opening it for other routes would expose them (5c3ff81).
Guarded by:
- `src/apps/ops/diagnostics.test.ts` — `contract C-DIAG-2: answers the Helper extension origin's preflight and POST, on this route only`

## C-DIAG-3 — Diagnostics stay bounded
Malformed or free-text reports answer 400, bodies over 8 KiB 413, more than 20 reports per IP in 10 minutes 429 with Retry-After, and daily aggregates older than the retention period (90 days) are deleted.
Why: a public, unauthenticated endpoint must not become a data sink or a disk filler (5c3ff81).
Guarded by:
- `src/apps/ops/diagnostics.test.ts` — `contract C-DIAG-3: rejects malformed, free-text, oversized and flooding reports`
- `src/apps/ops/diagnostics.test.ts` — `contract C-DIAG-3: deletes daily aggregates older than the retention period`

## C-OPS-1 — Operators can see per-route outcomes, including bare framework answers
`GET /api/ops/stats` (401 without the ops bearer token) reports served responses per method, route and status since start and per hour, counts framework-answered (bare) responses such as failed body parses separately, keeps production smoke requests apart, and keeps hourly counts across restarts.
Why: the 1 Nov bare-400 outage went unnoticed for ~36 h because nothing counted what served routes answered (5c3ff81).
Guarded by:
- `src/apps/ops/route-stats.test.ts` — `contract C-OPS-1: counts served responses per route+status, flags framework-answered (bare) ones and keeps smoke apart`
- `src/apps/ops/route-stats.test.ts` — `contract C-OPS-1: hourly counters persist across restarts and mark the hours the process was up`

## C-APPEAL-1 — Appeal suggestions answer every picked change once, with only offered points
`POST /api/helper/appeal/suggest` returns one `{ key, point, note }` per request item, in request order. A point the user already chose is kept; a point the model chose is returned only if the request offered it, otherwise `null`; the note is one line of at most 140 characters. An item the model skipped still appears, with an empty note.
Why: Helper fills a transcriber's appeal form from this answer by key; a point number that is not in the project's style guide, or a missing item, would put wrong data into the appeal.
Guarded by:
- `src/apps/helper/appeal.test.ts` — `contract C-APPEAL-1: answers every item once in request order, keeps a preset point and writes one note each in a single model call`
- `src/apps/helper/appeal.test.ts` — `contract C-APPEAL-1: a point that was not offered becomes null and a note is cut to 140 characters`

## C-APPEAL-2 — The appeal route is the one place the server's own OpenRouter key is spent, within fixed limits
`POST /api/helper/appeal/suggest` is the only route the server pays for. It uses its own `HELPER_APPEAL_OPENROUTER_API_KEY`, never `OPENROUTER_API_KEY` (C-KEY-1 holds for every other route), and answers 503 `unconfigured` without it. Each request makes at most one model call, with no retry: a failed or unusable answer is 502 `upstream`. A malformed body is 400 `invalid` naming the field, before any model call. An install gets 60 requests and a client address 300 per UTC day, then 429 `limit` with `retryAfterSeconds`.
Why: the owner chose to pay for this feature so that every Helper user has it without an OpenRouter key of their own; the route is public and unauthenticated, so what it can spend must stay bounded.
Guarded by:
- `src/apps/helper/appeal.test.ts` — `contract C-APPEAL-2: a malformed body is answered 400 naming the field, before any model call and without using up the limit`
- `src/apps/helper/appeal.test.ts` — `contract C-APPEAL-2: the 61st request of an install in a UTC day is refused with 429, and an address stops at 300`
- `src/apps/helper/appeal.test.ts` — `contract C-APPEAL-2: a failed or unusable model answer is 502 after exactly one paid request`
- `src/apps/helper/appeal.test.ts` — `contract C-APPEAL-2: without its own server key the route answers 503 and never spends OPENROUTER_API_KEY`

## C-APPEAL-3 — Helper can ask for appeal suggestions from its extension, and their text is never logged
The appeal route answers the Helper extension origin's (and the dashboard's) preflight and POST exactly like the diagnostics route, without credentials. The request's transcript text, item keys, install id and client address are never written to logs or to disk.
Why: Helper calls the route from `chrome-extension://dldjgploldmldipplklepcpjdjhehald`, as it does diagnostics; appeals quote annotators' transcripts, which this server must not collect.
Guarded by:
- `src/apps/helper/appeal.test.ts` — `contract C-APPEAL-3: answers the Helper extension origin's preflight exactly like the diagnostics route`
- `src/apps/helper/appeal.test.ts` — `contract C-APPEAL-3: request text, keys and install ids are never logged`

## C-LOOKUP-1 — A lookup streams each source's answer when it arrives and always ends with `done`
`POST /api/helper/lookup` answers a valid request as server-sent events, one `data: <json>` line each. Speller (`spelling`), Wikipedia (`names`) and the project rules (`rules`) are asked together and each event is sent when its source answers, in whatever order. A source that fails or exceeds its 1.5 s timeout sends `error` naming the `source`, and the others still arrive; without `HELPER_RULES_BASE_URL` the rules source reports `unconfigured`. The model's answer (`replacement` once, then `answer` deltas; C-LOOKUP-6) is requested when Speller and the rules search have settled or 400 ms after the request, whichever is first, with what has arrived, and never waits for Wikipedia. `done` with `remaining` is always the last event.
Why: a transcriber looks a word up in the middle of typing and needs the first useful line in about 300 ms; one slow or failed source must not hold back or lose the others.
Guarded by:
- `src/apps/helper/lookup.test.ts` — `contract C-LOOKUP-1: each source's event is sent when that source answers, in whatever order they answer, and done is last`
- `src/apps/helper/lookup.test.ts` — `contract C-LOOKUP-1: the model is asked 400 ms after the request when a source is slow, with what has arrived, and never waits for Wikipedia`
- `src/apps/helper/lookup.test.ts` — `contract C-LOOKUP-1: a source that fails or times out sends its error event, the others still arrive, and done stays last`
- `src/apps/helper/lookup.test.ts` — `contract C-LOOKUP-1: without a rules address the rules source reports unconfigured and the rest works`
- `src/apps/helper/lookup.test.ts` — `contract C-LOOKUP-1: a served lookup streams the spelling, the names, the project rule and the model's sentence as events, done last`
- `src/apps/helper/lookup.test.ts` — `contract C-LOOKUP-1: without HELPER_RULES_BASE_URL a served lookup reports the rules as unconfigured and still answers`

## C-LOOKUP-2 — Lookups spend the appeal route's server key, within their own fixed limits
By the owner's decision `POST /api/helper/lookup` is paid for by the server with the appeal route's `HELPER_APPEAL_OPENROUTER_API_KEY`: with this route there are two server-paid routes, where C-APPEAL-2 names one. It never uses `OPENROUTER_API_KEY` and answers 503 `unconfigured` without the key. Each lookup makes at most one model call, with no retry: a failed call is an `error` event with `source: "model"`. A malformed body is 400 `invalid` naming the field, as plain JSON, before any outside call. An install gets 300 lookups and a client address 1500 per UTC day, counted apart from appeal requests, then 429 `limit` with `retryAfterSeconds`.
Why: every Helper user gets the lookup without an OpenRouter key of their own; the route is public and unauthenticated, so what it can spend must stay bounded.
Guarded by:
- `src/apps/helper/lookup.test.ts` — `contract C-LOOKUP-2: a malformed body is answered 400 naming the field, as plain JSON, before any outside call and without using up the limit`
- `src/apps/helper/lookup.test.ts` — `contract C-LOOKUP-2: the 301st lookup of an install in a UTC day is refused with 429, and an address stops at 1500`
- `src/apps/helper/lookup.test.ts` — `contract C-LOOKUP-2: without the appeal route's server key the lookup answers 503 and makes no outside call`
- `src/apps/helper/lookup.test.ts` — `contract C-LOOKUP-2: a failed model call is one request, never retried, reported as an error event and still counted`

## C-LOOKUP-3 — The lookup finds the project rule despite ё, word form and misspelling, from rules kept in memory
The rules search ignores case, е/ё and hyphens (`все-таки`, `всетаки` and `все таки` find the rule that fixes `всё-таки`), matches word stems, and finds a rule word from a selection one edit away (words of 6 or more letters) or two edits away (8 or more); an unrelated word finds nothing, a word under 6 letters matches only itself or its own stem, and function words (pronouns, prepositions, particles, conjunctions) and a Speller suggestion that is another word than the selection (`их` for `ихний`) are never searched. It returns at most 3 rules, a rule that names the word itself above one that shares its stem, each with the line or sentence around the match (at most 300 characters, markdown removed); what the model reads of the rules is C-LOOKUP-7. The rules are read from the wiki once, kept in memory and refreshed in the background at most every 5 minutes by the index ETag; a lookup never waits for a refresh.
Why: transcribers select words as they typed them, often misspelled or without ё, and the project's own rule is the answer they need first; the wiki must not slow a lookup down.
Guarded by:
- `src/apps/helper/lookup-rules.test.ts` — `contract C-LOOKUP-3: все-таки finds the rule that fixes всё-таки, however the selection spells it`
- `src/apps/helper/lookup-rules.test.ts` — `contract C-LOOKUP-3: a selection one or two edits away from a word in the rules finds that rule`
- `src/apps/helper/lookup-rules.test.ts` — `contract C-LOOKUP-3: an unrelated word finds nothing, and a word under six letters matches only itself or its own stem`
- `src/apps/helper/lookup-rules.test.ts` — `contract C-LOOKUP-3: function words, and a Speller suggestion that is another word than the selection, find no rule`
- `src/apps/helper/lookup-rules.test.ts` — `contract C-LOOKUP-3: a rule that names the word itself ranks above one that shares its stem`
- `src/apps/helper/lookup-rules.test.ts` — `contract C-LOOKUP-3: loads the index and every rule body once, then refreshes by ETag at most every five minutes without making a request wait`

## C-LOOKUP-4 — Helper can look words up from its extension; what leaves the server is fixed, and nothing of a request is logged
The lookup route answers the Helper extension origin's (and the dashboard's) preflight and POST exactly like the appeal route, without credentials. The selected text goes to Yandex Speller and to Russian Wikipedia; the selection, its context and the text of the project's rules go to the model provider (OpenRouter); the install id and the client address go to no outside service, and the rules wiki receives nothing of a request. The selection, its context, the install id and the client address are never written to logs or to disk.
Why: Helper calls the route from `chrome-extension://dldjgploldmldipplklepcpjdjhehald`; selections and their context are annotators' transcript text, which this server must not collect and may send only where the lookup needs it.
Guarded by:
- `src/apps/helper/lookup.test.ts` — `contract C-LOOKUP-4: answers the Helper extension origin's preflight exactly like the appeal route`
- `src/apps/helper/lookup.test.ts` — `contract C-LOOKUP-4: only the selection goes to Speller and Wikipedia, the context only to the model, the wiki gets nothing of a request, and nothing is logged`

## C-LOOKUP-5 — Names carry only what resembles the selection
The `names` event and the model get Wikipedia's suggestion only when it resembles the selection, and an article title only when it resembles the selection or that suggestion: every word of the selection of 3 or more letters is in it as written (case, е/ё and hyphens aside), by its stem, or misspelled by one letter (words of 4 or more letters) or two (8 or more). A kept suggestion that came without such a title is searched once more for its own article, within the same 1.5 s. When nothing passes, the event is `{ type: "names", suggestion: null, titles: [] }`.
Why: Wikipedia's full-text search answers a misspelled word with any article that contains the same misspelling (`Украинофобия` for `прецендент`); shown beside the word, or given to the model, such a title reads as its correct form.
Guarded by:
- `src/apps/helper/lookup.test.ts` — `contract C-LOOKUP-5: names carry only a suggestion and titles that resemble the selection, and the model gets only those`
- `src/apps/helper/lookup.test.ts` — `contract C-LOOKUP-5: a kept suggestion without a resembling title is searched once more, within the same 1.5 s`

## C-LOOKUP-6 — A lookup gives the text to put in place of the selection, once and before its explanation
The first line of the model's answer is sent as one `replacement` event before any `answer` delta, however the model's stream cuts it; the rest follows as `answer` deltas, and an answer without a line break is a replacement alone. The text is one line of at most 300 characters, without backticks or quotes the model wrapped it in (quotes the selection has itself stay). An empty or longer first line is never offered: the event is `error` with `source: "model"` and `reason: "bad_replacement"` instead, and the explanation is still streamed.
Why: the transcriber presses Enter to put this text in place of the selection in the editor, so it must arrive whole, bare and apart from the sentence that explains it.
Guarded by:
- `src/apps/helper/lookup.test.ts` — `contract C-LOOKUP-6: the first line of the model's answer is sent once as the replacement, before any answer delta`
- `src/apps/helper/lookup.test.ts` — `contract C-LOOKUP-6: the replacement is bare text of at most 300 characters, or the model's error bad_replacement`

## C-LOOKUP-7 — The model reads every rule, as a prefix identical between lookups, and operators can see that it is cached
Every project rule is given to the model at every lookup, whether or not it contains the selected words: the system message is the instructions and then all rules in a fixed order (section, the wiki's order, slug), without HTML comments, and the user message is the lookup's data alone. The system message is byte-identical between lookups while the rules do not change and holds nothing of a request; when the rules are not in memory as the model is asked, it is the instructions alone. `GET /api/ops/stats` reports under `helperLookup` what the lookup's model calls used since start and in the current UTC day (calls, calls with cached tokens, prompt tokens, cached tokens, cost) and the share of prompt tokens read from the provider's cache; reading that usage never changes the events a client is sent.
Why: a rule about a class of words (foreign speech, slang, distorted pronunciation) does not contain the selected words, so a word search never gave it to the model («тайм ту интерактив» was answered "written as heard"). Read in full the rules are about 60 thousand prompt tokens a lookup, affordable only while the provider serves them from its prompt cache, which needs the same bytes every time: $0.0032 a lookup cached against $0.076 uncached with `openai/gpt-6.1-terra` (measured 2026-11-20).
Guarded by:
- `src/apps/helper/lookup-rules.test.ts` — `contract C-LOOKUP-7: every rule is in one text for the model, in a fixed order whatever order the rules were loaded in, without HTML comments`
- `src/apps/helper/lookup.test.ts` — `contract C-LOOKUP-7: the model reads every rule as the prefix of its instructions, identical between lookups, and only the data after it`
- `src/apps/helper/lookup.test.ts` — `contract C-LOOKUP-7: what the model calls used is in /api/ops/stats, with the share of prompt tokens read from the provider's cache`
- `src/apps/helper/lookup.test.ts` — `contract C-LOOKUP-7: the usage the provider reports is read without changing what the client is sent`

## C-COMMA-1 — The comma check returns the request's text with only its commas changed
`POST /api/broker/punctuate-text` answers `{ text, added, removed, model }` after one model call. Every character of `text` but its commas (and the one space a removed comma leaves between two words) comes from the request: the model's answer is used only for where it put commas, and only when it says the same words in the same order (letters and digits; case and ё/е aside). An answer with other words is 502, never a partial result. A comma between two digits and everything inside a bracket group (`[…]`, `<…>`, `{…}`) never changes. A comma goes directly after a word, an emphasis or a written form in braces; one the model put after a tag moves to the word before it; none is added at the end of the text, after another mark or a stammer dash, or inside an emphasis.
Why: Helper writes this text straight into the transcriber's segment; a model that also "fixes" a word, ё, a tag or another mark must not reach the transcript (in the 2026-11-23 measurement models did all of these).
Guarded by:
- `src/apps/drafting/punctuation.test.ts` — `contract C-COMMA-1: the answer is the request's text with only its commas changed, in one model call`
- `src/apps/drafting/punctuation.test.ts` — `contract C-COMMA-1: every character but the commas comes from the request, whatever spacing the model returns`
- `src/apps/drafting/punctuation.test.ts` — `contract C-COMMA-1: a comma goes after the word and before a tag, and never where the guides forbid one`
- `src/apps/drafting/punctuation.test.ts` — `contract C-COMMA-1: whatever else the model touched is not taken, and an answer with other words is 502 after exactly one paid request`

## C-COMMA-2 — A comma check runs on the caller's own OpenRouter key, once
`POST /api/broker/punctuate-text` uses the OpenRouter key supplied with the request and no other: without one it answers 400 "openRouterApiKey is required." with no model call, whatever keys the server has. The model, the reasoning effort and the absent temperature are the server's measured choice (`PUNCTUATION_MODEL`), not the request's. A text that is blank, on several lines or over 4000 characters is 400 before any model call. Each check makes one model call with no retry: a failed call is 502 with one sentence for the transcriber (the key was refused, OpenRouter failed or did not answer).
Why: by the owner's decision (2026-11-23) the person who presses the shortcut pays for it with the key saved in Gold Drafting; the server's keys pay only for the appeal and lookup routes (C-APPEAL-2, C-LOOKUP-2).
Guarded by:
- `src/apps/drafting/punctuation.test.ts` — `contract C-COMMA-2: the check runs on the caller's key and the server's choice of model, and no key means no model call`
- `src/apps/drafting/punctuation.test.ts` — `contract C-COMMA-2: a text that is blank, on several lines or over 4000 characters is 400 before any model call`
- `src/apps/drafting/punctuation.test.ts` — `contract C-COMMA-2: a failed model call is 502 with a reason for the person, after exactly one request`

## C-COMMA-3 — A comma check's text and key are never logged or echoed
The segment's text, the model's answer and the caller's key are never written to logs or to disk, and an error answer quotes none of them, nor OpenRouter's response body.
Why: the text is an annotator's transcript of a confidential project and the key is the caller's money; this server passes both to OpenRouter for the answer and must not collect either.
Guarded by:
- `src/apps/drafting/punctuation.test.ts` — `contract C-COMMA-3: the segment's text, the answer and the caller's key are never logged or echoed in an error`
