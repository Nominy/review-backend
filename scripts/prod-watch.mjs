#!/usr/bin/env node
// Production watch rules over the live services (run hourly by .github/workflows/production-watch.yml).
//
//   OPS_WATCH_TOKEN=... node scripts/prod-watch.mjs [--base https://reviewgen.ovh] [--coordinator <base url>]
//
// Fails (exit 1) when:
//   - the drafting coordinator's /health does not answer or no volunteer is connected to it. Drafting and
//     timing run on volunteers' machines (the centralized backends are being retired), so whether a volunteer
//     is free for the current LFM3 release at this minute is shown, not required;
//   - review/grade traffic (successful POST /api/review/generate|sessions|grade, smoke excluded) was zero for
//     the last 6 complete hours plus the current one, all within 06-22 UTC;
//   - a route's 5xx, or framework-answered ("bare") 4xx, responses over the last complete and current hour
//     reach WATCH_SPIKE_MIN (default 5) and WATCH_SPIKE_RATE (default 0.25) of its responses;
//   - the server-paid OpenRouter key (Helper lookup and appeal suggestions) is missing, cannot be read, or
//     has less than WATCH_BUDGET_MIN_USD (default 2) left of its limit;
//   - the latest Helper version reports the same failure (a startup check or a runtime error) at least
//     3 times (today and yesterday). Two reasons are listed but not counted, because they are not breakages:
//     `gold-missing` (that user has no Gold Drafting) and `timing-unavailable` (no volunteer was free).
// The token is sent only as a bearer header and never printed. Writes a Markdown summary to $GITHUB_STEP_SUMMARY.
import { appendFileSync } from "node:fs";

const args = process.argv.slice(2);
function option(name, fallback) {
  const index = args.indexOf(`--${name}`);
  return index >= 0 && args[index + 1] !== undefined ? args[index + 1] : fallback;
}
const base = option("base", process.env.SMOKE_BASE_URL || "https://reviewgen.ovh").replace(/\/+$/, "");
const coordinator = option("coordinator", process.env.COORDINATOR_BASE_URL || "").replace(/\/+$/, "");
const token = process.env.OPS_WATCH_TOKEN || "";
const spikeMin = Number(process.env.WATCH_SPIKE_MIN || 5);
const spikeRate = Number(process.env.WATCH_SPIKE_RATE || 0.25);
const budgetMinUsd = Number(process.env.WATCH_BUDGET_MIN_USD || 2);
// That user has no Gold Drafting; no volunteer was free to time the task.
const UNCOUNTED_REASONS = ["gold-missing", "timing-unavailable"];
const DAYTIME_FIRST_HOUR = 6;
const DAYTIME_END_HOUR = 22;
const QUIET_HOURS = 6;
const DIAGNOSTIC_FAILURE_REPORTS = 3;
const SMOKE_HELPER_VERSION = "0.0.0";
const REVIEW_ROUTES = ["/api/review/generate", "/api/review/sessions", "/api/review/grade"];
const HOUR_MS = 3_600_000;

const results = [];
function record(name, ok, detail) {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}: ${detail}`);
}

async function getJson(url, headers = {}) {
  const response = await fetch(url, { headers: { "User-Agent": "babel-prod-watch/1", ...headers }, signal: AbortSignal.timeout(30_000) });
  const text = await response.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  return { status: response.status, json, text };
}

async function guarded(name, run) {
  try {
    await run();
  } catch (error) {
    record(name, false, error.message);
  }
}

function hourKey(ms) {
  return new Date(ms).toISOString().slice(0, 13);
}

function compareVersions(a, b) {
  const left = a.split(".").map(Number);
  const right = b.split(".").map(Number);
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const delta = (left[i] ?? 0) - (right[i] ?? 0);
    if (delta) return delta;
  }
  return 0;
}

/** The served LFM3 release and whether it is ready for timing and drafting; throws when none is served. */
async function lfm3Release() {
  const capabilities = await getJson(`${coordinator}/v1/e2e/capabilities`);
  if (capabilities.status !== 200 || typeof capabilities.json?.releases !== "object") {
    throw new Error(`capabilities HTTP ${capabilities.status} ${capabilities.text.slice(0, 200)}`);
  }
  const releases = capabilities.json.releases;
  const llmReleases = Object.keys(releases).filter((id) => releases[id]?.["e2e-draft"]?.textDecoder).sort();
  const release = process.env.COORDINATOR_RELEASE || llmReleases.at(-1);
  if (!release || !releases[release]) throw new Error(`no LFM3 release served (releases: ${Object.keys(releases).join(", ")})`);
  return { release, timing: releases[release]["e2e-transcribe"]?.ready === true, drafting: releases[release]["e2e-draft"]?.ready === true };
}

if (coordinator) {
  await guarded("drafting volunteers", async () => {
    const health = await getJson(`${coordinator}/health`);
    if (health.status !== 200 || typeof health.json?.swarm !== "object") {
      throw new Error(`HTTP ${health.status} ${health.text.slice(0, 200)}`);
    }
    const { workers, jobs, queued } = health.json.swarm;
    let now;
    try {
      const { release, timing, drafting } = await lfm3Release();
      now = `${release}: timing ${timing ? "ready" : "not ready"}, drafting ${drafting ? "ready" : "not ready"}`;
    } catch (error) {
      now = `nobody free right now (${error.message})`;
    }
    record("drafting volunteers", workers > 0, `${workers} connected, ${jobs} jobs, ${queued} queued; ${now}`);
  });
}

if (!token) {
  record("ops token", false, "OPS_WATCH_TOKEN is not set");
} else {
  const auth = { Authorization: `Bearer ${token}` };
  await guarded("route stats", async () => {
    const stats = await getJson(`${base}/api/ops/stats?hours=30`, auth);
    if (stats.status !== 200 || !Array.isArray(stats.json?.hourly)) throw new Error(`HTTP ${stats.status} ${stats.text.slice(0, 200)}`);
    const now = Date.parse(stats.json.now);
    const hours = new Map(stats.json.hourly.map((bucket) => [bucket.hour, bucket.routes]));
    record("route stats", true, `uptime ${stats.json.uptimeSeconds}s, history since ${stats.json.historyStart}`);

    // Zero review traffic: the current hour and the 6 complete hours before it, all daytime.
    const currentHour = new Date(now).getUTCHours();
    const window = Array.from({ length: QUIET_HOURS + 1 }, (_, i) => hourKey(now - i * HOUR_MS));
    if (currentHour - QUIET_HOURS < DAYTIME_FIRST_HOUR || currentHour > DAYTIME_END_HOUR) {
      record("review traffic", true, `not checked at ${currentHour}:00 UTC (rule covers 6 full hours within 06-22 UTC)`);
    } else if (!stats.json.historyStart || stats.json.historyStart > window.at(-1)) {
      record("review traffic", true, `not enough history yet (since ${stats.json.historyStart})`);
    } else {
      const served = window.flatMap((hour) => hours.get(hour) ?? [])
        .filter((row) => row.method === "POST" && REVIEW_ROUTES.includes(row.route) && row.status >= 200 && row.status < 300)
        .reduce((sum, row) => sum + row.count, 0);
      record("review traffic", served > 0, `${served} successful review/grade requests since ${window.at(-1)}:00 UTC`);
    }

    // Spikes over the last complete hour and the current one.
    const recent = [hourKey(now), hourKey(now - HOUR_MS)].flatMap((hour) => hours.get(hour) ?? []);
    const perRoute = new Map();
    for (const row of recent) {
      if (row.route === "(unmatched)") continue;
      const key = `${row.method} ${row.route}`;
      const sums = perRoute.get(key) ?? { total: 0, serverErrors: 0, bareClientErrors: 0 };
      sums.total += row.count;
      if (row.status >= 500) sums.serverErrors += row.count;
      if (row.status >= 400 && row.status < 500) sums.bareClientErrors += row.bare;
      perRoute.set(key, sums);
    }
    const spikes = [];
    for (const [route, sums] of perRoute) {
      for (const [kind, count] of [["5xx", sums.serverErrors], ["bare 4xx", sums.bareClientErrors]]) {
        if (count >= spikeMin && count / sums.total >= spikeRate) spikes.push(`${route}: ${count}/${sums.total} ${kind}`);
      }
    }
    record("error spikes", spikes.length === 0, spikes.length ? spikes.join("; ") : `${perRoute.size} routes within limits (last 2 hours)`);
  });

  await guarded("OpenRouter budget", async () => {
    const budget = await getJson(`${base}/api/ops/budget`, auth);
    if (budget.status !== 200 || !("helperKey" in (budget.json ?? {}))) throw new Error(`HTTP ${budget.status} ${budget.text.slice(0, 200)}`);
    const key = budget.json.helperKey;
    if (!key) {
      record("OpenRouter budget", false, "the server has no key for Helper lookup and appeal suggestions (HELPER_APPEAL_OPENROUTER_API_KEY)");
      return;
    }
    const usd = (value) => typeof value === "number" ? `$${value.toFixed(2)}` : "unknown";
    const spent = `${usd(key.usage_daily)} spent today, ${usd(key.usage_monthly)} this month`;
    if (key.limit === null || key.limit === undefined) {
      record("OpenRouter budget", true, `the key has no limit; ${spent}`);
    } else if (typeof key.limit_remaining !== "number") {
      record("OpenRouter budget", false, `OpenRouter did not say how much of ${usd(key.limit)} is left; ${spent}`);
    } else {
      record("OpenRouter budget", key.limit_remaining >= budgetMinUsd,
        `${usd(key.limit_remaining)} left of ${usd(key.limit)}${key.limit_reset ? ` (resets ${key.limit_reset})` : ""}, floor ${usd(budgetMinUsd)}; ${spent}`);
    }
  });

  await guarded("helper failure reports", async () => {
    const since = new Date(Date.now() - 24 * HOUR_MS).toISOString();
    const summary = await getJson(`${base}/api/helper/diagnostics/summary?since=${encodeURIComponent(since)}`, auth);
    if (summary.status !== 200 || !Array.isArray(summary.json?.checks)) throw new Error(`HTTP ${summary.status} ${summary.text.slice(0, 200)}`);
    const versions = [...new Set(summary.json.reports.map((entry) => entry.helperVersion))]
      .filter((version) => version !== SMOKE_HELPER_VERSION).sort(compareVersions);
    const latest = versions.at(-1);
    if (!latest) {
      record("helper failure reports", true, "no Helper reports since yesterday");
      return;
    }
    const failed = summary.json.checks.filter((entry) => entry.helperVersion === latest && entry.status === "failed");
    const failing = failed.filter((entry) => !UNCOUNTED_REASONS.includes(entry.reason) && entry.count >= DIAGNOSTIC_FAILURE_REPORTS);
    const setup = failed.filter((entry) => UNCOUNTED_REASONS.includes(entry.reason));
    const list = (entries) => entries.map((entry) => `${entry.id} (${entry.reason}) x${entry.count}`).join("; ");
    record("helper failure reports", failing.length === 0, `Helper ${latest}: ${failing.length
      ? `failed ${list(failing)}`
      : `nothing failed ${DIAGNOSTIC_FAILURE_REPORTS}+ times since yesterday`}${setup.length ? `. Not counted (no Gold, no free volunteer): ${list(setup)}` : ""}`);
  });
}

const failed = results.filter((result) => !result.ok);
console.log(`${failed.length ? "FAILED" : "PASSED"}: ${results.length - failed.length}/${results.length} watch rules`);
if (process.env.GITHUB_STEP_SUMMARY) {
  const rows = results.map((r) => `| ${r.ok ? "✅" : "❌"} | ${r.name} | ${String(r.detail).replace(/\|/g, "\\|")} |`);
  appendFileSync(process.env.GITHUB_STEP_SUMMARY,
    ["### Production watch rules", "", "| | Rule | Detail |", "|---|---|---|", ...rows, ""].join("\n") + "\n");
}
process.exitCode = failed.length ? 1 : 0;
