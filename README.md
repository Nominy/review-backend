# Babel Review Backend

## Install and run

Requires Bun 1.3+, Node.js 22.14+ with npm, and the shared platform at `../../shared/babel-extension-platform`. Initialize the parent checkout with `git submodule update --init --recursive` first.

From this directory:

```sh
npm --prefix ../../shared/babel-extension-platform ci
npm --prefix ../../shared/babel-extension-platform run e2e:install:recreation
bun install
cp .env.runtime.example .env.runtime
# Edit .env.runtime; replace or remove both example admin credentials.
bun run build:lab
bun run dev
```

PowerShell: use `Copy-Item .env.runtime.example .env.runtime` instead of `cp`. The app reads `.env.runtime` itself; use the scripts' `--no-env-file` Bun invocation.

- Service: `http://127.0.0.1:3001`; health: `/health`.
- Community Center feed: `/community/feed.json`, served from `src/apps/community/data/feed.json` (validated at startup; readable from `https://dashboard.babel.audio`, cached 5 minutes). After editing it, run `node scripts/sync-community-feed.mjs` in `babel-helper-extension-repo` to refresh Helper's bundled copy.
- Loading tips (the lines Babel Helper shows under Babel's loading animation): `/community/loading-tips.json` (schema `babel-loading-tips-v1`; readable from `https://dashboard.babel.audio`, cached 5 minutes). The built-in set is `src/apps/community/data/loading-tips.json` (validated at startup). Edit the set in Template Lab under **Loading tips**: Save writes `LOADING_TIPS_PATH` (default `data/community/loading-tips.json`, inside the `data/` directory that is preserved across deployments) and is served at once; Restore built-in deletes that file. An edited file that fails validation answers 500 until it is fixed or restored.
- Admin: `/templates-lab`, enabled only when both `TEMPLATES_LAB_USERNAME` and `TEMPLATES_LAB_PASSWORD` are set; uses HTTP Basic Auth. In production its address is `https://studio.reviewgen.ovh` (root opens Template Lab). On `https://reviewgen.ovh` the proxy redirects `/templates-lab*` there (308) and answers 404 for `/api/templates-lab/*` and `/api/review-history*`. The production server runs Apache, not the nginx or Caddy examples: `deploy/apache.studio.reviewgen.ovh.conf` is the studio site as installed and lists the lines added to the public site. Review Helper hands its saved OpenRouter key to the Lab on the studio address only after **Connect Template Lab** in its settings.
- Model requests require a user OpenRouter key. A server `OPENROUTER_API_KEY` is not a fallback. Install Review Helper and save the key in its settings to run Lab model requests.
- `HOST`, `PORT`, `CORS_ALLOWED_ORIGINS`, `REVIEW_DECISION_MODEL`, and `OPENROUTER_MODEL` are configurable in `.env.runtime`. Review classification and grading default to `cloudflare/clef-omni` through OpenRouter's `/api/alpha/decisions`; drafting and free-form template authoring retain the separate `OPENROUTER_MODEL` writing model. Set `OPENROUTER_TEST_MODE=true` only for deterministic local feedback without OpenRouter calls.
- Review, grading and Lab replay accept a free-form `X-OpenRouter-Model` decision-model ID from Review Helper settings. It is passed unchanged, with no model allowlist; an empty value uses `REVIEW_DECISION_MODEL`. Malformed IDs are rejected with HTTP 400. Classification chooses a category-scoped template or `none` per change; grading chooses among permitted 1–3 scores for each category. Grading notes are application-generated rubric explanations. Missing/invalid decision answers fail without a second paid repair request.
- Drafting sends the selected model directly to OpenRouter without a model-catalog preflight. Permanent provider rejections fail without retrying or dropping requested parameters. A terminal row-worker failure stops queued rows; in-flight work may finish, but its row results and progress callbacks are suppressed. Transient retries retain those parameters.
- `OPENROUTER_CHAT_TIMEOUT_MS` (default `180000`) bounds each complete OpenRouter chat operation, including retries and response-body consumption. Expiry aborts the operation; drafting does not retry it at the row layer.
- `DRAFT_MAX_REQUEST_BODY_MB` (default `512`) caps request bodies server-wide for drafting and broker audio uploads. JSON bodies on every other route (review, grading, Lab) are capped at 16 MiB and rejected with HTTP 413 above it.
- `DRAFT_AUDIO_TOOL_TIMEOUT_MS` (default `120000`) kills each ffmpeg/ffprobe run that exceeds it. In drafting, a killed slice becomes an `audio_input_error` warning on its rows and a killed duration probe slices without end clamping; broker transcription fails the request.
- `REVIEW_SESSION_RETENTION_DAYS` (default `90`) deletes interactive review session files in `REVIEW_SESSIONS_DIR` that have not been written for that many days. Creating a session triggers the check, at most once per hour.
- Review, grading and the analytics submit route take Babel's JSON-number segment content (`content: 11`) as the text `"11"`, and a missing/`null` content as `""`.
- Helper diagnostics: `POST /api/helper/diagnostics` takes `{ schema: "babel-helper-diagnostics-v1", helperVersion, goldVersion|null, browserMajor|null, checks: [{ id, status: "failed"|"warning", reason }] }` (JSON ≤ 8 KiB, no credentials) from Workflow Helper's extension origin or the dashboard (CORS on this route and the appeal route below only), answers 204, drops every other field, limits each IP to 20 reports per 10 minutes (addresses stay in memory), and adds the report to daily counts in `OPS_DATA_DIR/helper-diagnostics/YYYY-MM-DD.json`, deleted after `HELPER_DIAGNOSTICS_RETENTION_DAYS` (default `90`). See `/privacy`.
- Ops read routes, bearer `OPS_WATCH_TOKEN` (unset: 503): `GET /api/helper/diagnostics/summary?since=<ISO>` (counts summed over the UTC days since then, default 7) and `GET /api/ops/stats?hours=48` (response counts per method+route+status since start and per UTC hour; `bare` counts responses the framework answered itself — parse/validation/not-found/uncaught errors — instead of the route's `{ error }`; requests with `X-Babel-Prod-Smoke: 1` count as `smoke` only). Hourly counts are merged every minute into `OPS_DATA_DIR/route-stats-hourly.json` (default `data/ops`) and kept 8 days.

`build:lab` writes `dist/lab-ui.js`, `dist/lab-ui.css`, and `dist/recreation/`. Include all three outputs in deployments. `build:lab:ui` rebuilds only the shared UI assets.

## Helper appeal suggestions

`POST /api/helper/appeal/suggest` helps a transcriber appeal a reviewer's changes: for each change the transcriber picked, it returns the style-guide point the change goes against and a one-line Russian note for the appeal form.

- Request (JSON ≤ 64 KiB, no credentials and no auth header): `{ install, points: [{ id, title }], items: [{ key, kind: "text"|"segmentation"|"timestamp", before, after, detail?, point?, excerpt? }] }`. `install` is 8–64 of `[A-Za-z0-9_-]`; 1–400 points (`id` like `2.7.7`, `title` ≤ 160 characters); 1–20 items with distinct `key`s (1–64 characters), `before`/`after` ≤ 1200, `detail` ≤ 300 and `excerpt` ≤ 2500 characters; a given `point` must be one of `points[].id`. Anything else answers 400 `{ error: "invalid", detail: "<field>" }` (`detail: "body"` for unreadable or oversized JSON) and costs nothing.
- Answer: `{ items: [{ key, point, note }], remaining }`, one entry per item in request order. A given `point` is kept; otherwise the model picks one of the offered points, and `point` is `null` when it is unsure or names a point that was not offered. `note` is at most 140 characters, and empty for an item the model skipped. `remaining` is how many more requests this install may make today from this address.
- Limits: 60 requests per install and 300 per client address per UTC day, then 429 `{ error: "limit", retryAfterSeconds }`. A request counts once it reaches the model, also when that call fails. Counts are kept in memory only, so a restart starts them again from zero. There is no cap across all installs and addresses: bound the total spend with a credit limit on the key itself.
- Server key: this is the only route the server pays for. Set `HELPER_APPEAL_OPENROUTER_API_KEY` in `.env.runtime` to an OpenRouter key made for it; without it, or with `OPENROUTER_TEST_MODE=true`, the route answers 503 `{ error: "unconfigured" }`. `OPENROUTER_API_KEY` is never used here, and every other model route still needs the caller's own key.
- Model: one chat request per call to `OPENROUTER_MODEL` with a strict JSON schema, and no retry. A failed call or an unusable answer is 502 `{ error: "upstream" }`; only its status is written to stderr.
- CORS matches Helper diagnostics (the extension origin and the dashboard). The transcript text goes to OpenRouter for the answer and is neither logged nor stored here; `/api/ops/stats` counts the route's responses like any other.

## Checks

`CONTRACTS.md` lists the user-facing rules this backend guarantees and the `contract …` tests that guard them; see `AGENTS.md` before changing either.

```sh
bun run typecheck
bun run test
bun run eval:smoke
npm --prefix ../../shared/babel-extension-platform run e2e:install:browser
bun run test:lab:browser
```

The browser check also loads Review Helper's dev build from `../review-interceptor-extension/build/dev`; run `npm run build:dev` there first. It runs against an isolated backend with synthetic tasks and stubbed model responses.

### Production smoke and watch

`node scripts/prod-smoke.mjs [--base https://reviewgen.ovh] [--expect-commit <sha>]` sends real, Babel-shaped requests to the live service: `/health` (build commit), the Community feed, the loading tips, review generate and grade with a JSON-number segment content and a fake OpenRouter key (must reach OpenRouter's 401, never a 400), draft generate validation, and a Helper diagnostics preflight + POST from the extension origin (reported as Helper `0.0.0`). The deploy workflow runs it after every restart and, on any failure (install, restart, health or smoke), restores the previous release (commit and Lab build kept in `.deploy-previous/` on the server) and fails the job.

`.github/workflows/production-watch.yml` (hourly and on demand) runs the smoke and `scripts/prod-watch.mjs`, which fails when the coordinator's `/health` does not answer or its current LFM3 release is not ready for timing and drafting, when no review/grade request succeeded in the last 6 full daytime hours (06–22 UTC), when a route's 5xx or bare 4xx responses spike (≥ 5 and ≥ 25 % over the last two hours), or when a startup check of the latest Helper version failed ≥ 3 times since yesterday. The repository secret `OPS_WATCH_TOKEN` is the same token the deploy writes into the server's `.env.runtime`.

## Deploy

Build Lab assets before starting `bun run start`. On the server, start `.env.runtime` from `.env.production.example`. Configure the reverse proxy with `deploy/Caddyfile` or `deploy/nginx.reviewgen.ovh.conf`; keep the backend on `127.0.0.1:3001` and allow `https://dashboard.babel.audio` in CORS.

For `.github/workflows/deploy.yml`, set repository variable `BABEL_EXTENSION_PLATFORM_REF` to the published shared-platform commit SHA containing the required package exports. The workflow requires this pin rather than a floating branch. Set `BABEL_EXTENSION_PLATFORM_SSH_KEY` to a read-only deploy key for the private shared-platform repository.

```sh
npm install -g pm2
pm2 start ecosystem.config.cjs
pm2 save
pm2 install pm2-logrotate
pm2 set pm2-logrotate:max_size 100M
pm2 set pm2-logrotate:retain 10
pm2 set pm2-logrotate:compress true
# After deploying updates:
bun run pm2:restart
```

PM2 captures stdout at `logs/pm2/review-backend.out.log` and stderr at `logs/pm2/review-backend.error.log`. `ANALYTICS_LOG_PATH` must point to the stdout file for history browsing. Review analytics, including original and reviewed transcript text, are always written to stdout; there is no toggle, so restrict access to the PM2 logs and protect admin/history credentials.

Preserve ignored `templates/` and `data/` across deployments. Missing or empty template directories (no `*.json` files) are seeded from bundled defaults; existing production edits remain local. Preserve `docs/prompts/` and `docs/reference/`, including runtime CSV reference data.

To refresh bundled rule sources: `node scripts/import-review-guidelines.mjs <babel-rules-directory>`. To apply targeted template corrections: `node scripts/refresh-review-templates.mjs <template-directory>`; backups go to `data/guideline-migration-backups`.
