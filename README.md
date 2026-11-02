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
- Admin: `/templates-lab`, enabled only when both `TEMPLATES_LAB_USERNAME` and `TEMPLATES_LAB_PASSWORD` are set; uses HTTP Basic Auth.
- Model requests require a user OpenRouter key. A server `OPENROUTER_API_KEY` is not a fallback. Install Review Helper and save the key in its settings to run Lab model requests.
- `HOST`, `PORT`, `CORS_ALLOWED_ORIGINS`, `REVIEW_DECISION_MODEL`, and `OPENROUTER_MODEL` are configurable in `.env.runtime`. Review classification and grading default to `cloudflare/clef-omni` through OpenRouter's `/api/alpha/decisions`; drafting and free-form template authoring retain the separate `OPENROUTER_MODEL` writing model. Set `OPENROUTER_TEST_MODE=true` only for deterministic local feedback without OpenRouter calls.
- Review, grading and Lab replay accept a free-form `X-OpenRouter-Model` decision-model ID from Review Helper settings. It is passed unchanged, with no model allowlist; an empty value uses `REVIEW_DECISION_MODEL`. Malformed IDs are rejected with HTTP 400. Classification chooses a category-scoped template or `none` per change; grading chooses among permitted 1–3 scores for each category. Grading notes are application-generated rubric explanations. Missing/invalid decision answers fail without a second paid repair request.
- Drafting sends the selected model directly to OpenRouter without a model-catalog preflight. Permanent provider rejections fail without retrying or dropping requested parameters. A terminal row-worker failure stops queued rows; in-flight work may finish, but its row results and progress callbacks are suppressed. Transient retries retain those parameters.
- `OPENROUTER_CHAT_TIMEOUT_MS` (default `180000`) bounds each complete OpenRouter chat operation, including retries and response-body consumption. Expiry aborts the operation; drafting does not retry it at the row layer.
- `DRAFT_MAX_REQUEST_BODY_MB` (default `512`) caps request bodies server-wide for drafting and broker audio uploads. JSON bodies on every other route (review, grading, Lab) are capped at 16 MiB and rejected with HTTP 413 above it.
- `DRAFT_AUDIO_TOOL_TIMEOUT_MS` (default `120000`) kills each ffmpeg/ffprobe run that exceeds it. In drafting, a killed slice becomes an `audio_input_error` warning on its rows and a killed duration probe slices without end clamping; broker transcription fails the request.
- `REVIEW_SESSION_RETENTION_DAYS` (default `90`) deletes interactive review session files in `REVIEW_SESSIONS_DIR` that have not been written for that many days. Creating a session triggers the check, at most once per hour.

`build:lab` writes `dist/lab-ui.js`, `dist/lab-ui.css`, and `dist/recreation/`. Include all three outputs in deployments. `build:lab:ui` rebuilds only the shared UI assets.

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
