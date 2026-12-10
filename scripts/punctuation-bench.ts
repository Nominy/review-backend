/**
 * Measures the Helper comma check (src/apps/helper/punctuation.ts) on reviewed transcripts: the route's own
 * prompt and `applyCommas`, one paid OpenRouter request per (model, row, variant), no retries.
 *
 *   bun --no-env-file scripts/punctuation-bench.ts --out DIR --corpus DIR --models a,b --rows 40 \
 *     [--variants stripped,l1] [--effort low] [--budget 3] [--concurrency 4] [--seed 1] [--improv FILE] [--env FILE]
 *     [--no-temperature model,model]
 *
 * Variants: `stripped` gives the model the L2 row without its commas; `l1` gives it the L1 row as written.
 * Both are scored against the L2 row's commas. `--improv FILE` adds optional local examples, stripped.
 *
 * The run directory holds results.jsonl (one line per finished request: the checkpoint), events.jsonl,
 * status.json and summary.json. A rerun with the same --out skips finished requests and keeps their cost.
 * Create DIR/STOP to stop admitting requests; in-flight ones finish (at most the request timeout) and are saved.
 * The key is read from --env FILE (default .env.runtime, OPENROUTER_API_KEY); it is never printed or written.
 * A request the provider refused (not 200) is logged but not checkpointed, so a rerun asks it again; five refusals
 * in a row (a bad key, no credit) stop the run.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { punctuationSystemPrompt, applyCommas, commaPlaces } from "../src/apps/drafting/punctuation";
import { loadEnvFile } from "../src/shared/env";

type Row = { id: string; set: "corpus" | "improv"; variant: string; input: string; gold: string };
type Result = {
  key: string; model: string; effort: string; set: string; variant: string; id: string; ok: boolean; usable: boolean;
  status: number; ms: number; cost: number; promptTokens: number; completionTokens: number;
  tp: number; fp: number; fn: number; inputTp: number; inputFp: number; inputFn: number; exact: boolean; added: number; removed: number; error?: string;
  /** The model's raw answer, kept in the run directory only, so a scoring change needs no second paid request. */
  answer?: string;
};

const args = new Map<string, string>();
for (let index = 2; index < process.argv.length; index += 2) args.set(process.argv[index].replace(/^--/, ""), process.argv[index + 1] ?? "");
const need = (name: string) => args.get(name) || (() => { throw new Error(`--${name} is required`); })();
const out = path.resolve(need("out"));
const models = need("models").split(",").filter(Boolean);
const rowCount = Number(args.get("rows") ?? 40);
const variants = (args.get("variants") ?? "stripped").split(",");
/** An OpenRouter reasoning effort (none, minimal, low, …), or `off` for `reasoning: { enabled: false }`. */
const effort = args.get("effort") ?? "none";
const budget = Number(args.get("budget") ?? 3);
const concurrency = Number(args.get("concurrency") ?? 4);
const seed = Number(args.get("seed") ?? 1);
/** Models whose endpoints refuse `temperature` (reasoning models): it is left out for them. */
const noTemperature = new Set((args.get("no-temperature") ?? "").split(",").filter(Boolean));
const TIMEOUT_MS = 90_000;

mkdirSync(out, { recursive: true });
const print = console.log.bind(console);
console.log = (...parts: unknown[]) => { print(...parts); appendFileSync(path.join(out, "console.log"), parts.join(" ") + "\n"); };
const event = (type: string, extra: Record<string, unknown> = {}) =>
  appendFileSync(path.join(out, "events.jsonl"), JSON.stringify({ at: new Date().toISOString(), type, ...extra }) + "\n");
const envFile = path.resolve(args.get("env") ?? path.join(import.meta.dir, "../.env.runtime"));
const apiKey = /^OPENROUTER_API_KEY=(.+)$/m.exec(readFileSync(envFile, "utf8"))?.[1]?.trim().replace(/^["']|["']$/g, "");
if (!apiKey) throw new Error(`OPENROUTER_API_KEY is missing from ${envFile}`);
loadEnvFile(envFile);

/** Punctuation commas only: the ones `applyCommas` treats as such. */
const stripCommas = (text: string) => applyCommas(text, text.replace(/(?<!\d),|,(?!\d)/g, " ").replace(/\s+/g, " ").trim());
/** Comma hits and misses of `text` against `gold`, both read as the route would write them; null when their words differ. */
function score(gold: string, text: string) {
  const want = applyCommas(gold, gold), got = applyCommas(gold, text);
  if (!want || !got) return null;
  const wanted = commaPlaces(want.text), given = commaPlaces(got.text);
  let tp = 0, fp = 0, fn = 0;
  wanted.forEach((comma, index) => { if (comma && given[index]) tp++; else if (given[index]) fp++; else if (comma) fn++; });
  return { tp, fp, fn };
}

function mulberry32(a: number) {
  return () => { a |= 0; a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const coreKey = (text: string) => text.replace(/(?<!\d),|,(?!\d)/g, " ").replace(/\s+/g, " ").trim();

function corpusRows(): Row[] {
  const corpus = path.resolve(need("corpus"));
  const candidates: { id: string; l1: string; l2: string }[] = [];
  for (const task of readdirSync(corpus).sort()) {
    const read = (level: string) => {
      const file = path.join(corpus, task, `${level}.json`);
      if (!existsSync(file)) return [];
      const annotations = JSON.parse(readFileSync(file, "utf8")).annotations;
      return Array.isArray(annotations) ? annotations.filter((row: any) => row?.type === "transcription" && row.content != null).map((row: any) => String(row.content)) : [];
    };
    const l1ByCore = new Map<string, string>();
    for (const text of read("L1")) l1ByCore.set(coreKey(text), text);
    read("L2").forEach((l2: string, index: number) => {
      const words = coreKey(l2).split(" ").length;
      const l1 = l1ByCore.get(coreKey(l2));
      // Reviewed rows of a sentence or more whose words the reviewer kept: only commas can differ.
      if (l1 && words >= 8 && words <= 80 && !/[\r\n]/.test(l2) && stripCommas(l2) && score(l2, l1)) candidates.push({ id: `${task}#${index}`, l1, l2 });
    });
  }
  const random = mulberry32(seed);
  for (let index = candidates.length - 1; index > 0; index--) {
    const other = Math.floor(random() * (index + 1));
    [candidates[index], candidates[other]] = [candidates[other], candidates[index]];
  }
  event("corpus", { candidates: candidates.length, taken: Math.min(rowCount, candidates.length) });
  return candidates.slice(0, rowCount).flatMap(({ id, l1, l2 }) => variants.map((variant): Row =>
    ({ id, set: "corpus", variant, input: variant === "l1" ? l1 : stripCommas(l2)!.text, gold: l2 })));
}
function improvRows(): Row[] {
  const file = args.get("improv");
  if (!file) return [];
  if (!existsSync(path.resolve(file))) throw new Error(`Local comma-check examples not found: ${file}`);
  return (JSON.parse(readFileSync(path.resolve(file), "utf8")) as string[]).map((gold, index): Row =>
    ({ id: `improv#${index}`, set: "improv", variant: "stripped", input: stripCommas(gold)!.text, gold }));
}

async function ask(model: string, text: string) {
  const started = performance.now();
  const response = await fetch("https://openrouter.ai/api/v1/chat/completions", {
    method: "POST",
    signal: AbortSignal.timeout(TIMEOUT_MS),
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json", "X-Title": "Babel Helper Commas (bench)" },
    body: JSON.stringify({
      model, ...(noTemperature.has(model) ? {} : { temperature: 0 }), max_tokens: 6000, usage: { include: true },
      reasoning: effort === "off" ? { enabled: false } : { effort, exclude: true },
      provider: { sort: "latency", allow_fallbacks: true, require_parameters: true },
      messages: [{ role: "system", content: punctuationSystemPrompt() }, { role: "user", content: text }]
    })
  });
  const body: any = await response.json().catch(() => null);
  const content = body?.choices?.[0]?.message?.content;
  return {
    status: response.status, ms: Math.round(performance.now() - started), content: typeof content === "string" ? content : "",
    cost: Number(body?.usage?.cost) || 0, promptTokens: Number(body?.usage?.prompt_tokens) || 0, completionTokens: Number(body?.usage?.completion_tokens) || 0,
    error: body?.error?.message ? String(body.error.message).slice(0, 160) : undefined
  };
}

const resultsFile = path.join(out, "results.jsonl");
const results = new Map<string, Result>();
if (existsSync(resultsFile)) {
  for (const line of readFileSync(resultsFile, "utf8").split("\n")) if (line.trim()) { const result: Result = JSON.parse(line); results.set(result.key, result); }
}
const rows = [...corpusRows(), ...improvRows()];
// The texts of this run, beside the answers: both stay in the run directory.
writeFileSync(path.join(out, "rows.json"), JSON.stringify(rows, null, 1));
const jobs = models.flatMap((model) => rows.map((row) => ({ model, row, key: `${model}|${effort}|${row.set}|${row.variant}|${row.id}` })));
const todo = jobs.filter((job) => !results.has(job.key));
const startedAt = new Date().toISOString();
let spent = [...results.values()].reduce((sum, result) => sum + result.cost, 0);
let inFlight = 0, failed = 0, refusals = 0, stopped = "";
const totals = () => ({ total: jobs.length, done: jobs.length - todo.length + finished, resumed: jobs.length - todo.length, inFlight, failed, spentUsd: Math.round(spent * 1e6) / 1e6, budgetUsd: budget });
let finished = 0;
function status(state: string) {
  const elapsed = (Date.now() - Date.parse(startedAt)) / 1000;
  const rate = finished / Math.max(elapsed, 1);
  writeFileSync(path.join(out, "status.json"), JSON.stringify({
    state, startedAt, lastActivity: new Date().toISOString(), models, effort, variants, rows: rows.length, ...totals(),
    perSecond: Math.round(rate * 100) / 100, etaSeconds: rate ? Math.round((todo.length - finished - inFlight) / rate) : null, stopped
  }, null, 2));
}
event("started", { models, effort, variants, rows: rows.length, ...totals() });
status("running");
console.log(`comma bench: ${jobs.length} requests (${todo.length} to run), ${models.length} models, ${rows.length} rows, spent so far $${spent.toFixed(4)} of $${budget}`);

let next = 0;
async function worker(id: number) {
  while (next < todo.length) {
    if (existsSync(path.join(out, "STOP"))) { stopped ||= "STOP file"; return; }
    if (spent >= budget) { stopped ||= "budget reached"; return; }
    if (refusals >= 5) { stopped ||= "five requests in a row were refused"; return; }
    const job = todo[next++];
    inFlight++;
    let result: Result;
    const base = { key: job.key, model: job.model, effort, set: job.row.set, variant: job.row.variant, id: job.row.id };
    const before = score(job.row.gold, job.row.input)!;
    const input = { inputTp: before.tp, inputFp: before.fp, inputFn: before.fn };
    try {
      const answer = await ask(job.model, job.row.input);
      const applied = answer.content ? applyCommas(job.row.input, answer.content) : null;
      const scored = applied ? score(job.row.gold, applied.text)! : { tp: 0, fp: 0, fn: 0 };
      result = {
        ...base, ok: answer.status === 200 && !!answer.content, usable: !!applied, status: answer.status, ms: answer.ms, cost: answer.cost,
        promptTokens: answer.promptTokens, completionTokens: answer.completionTokens, ...scored, ...input,
        exact: !!applied && scored.fp === 0 && scored.fn === 0, added: applied?.added ?? 0, removed: applied?.removed ?? 0, error: answer.error, answer: answer.content
      };
    } catch (error) {
      result = { ...base, ok: false, usable: false, status: 0, ms: TIMEOUT_MS, cost: 0, promptTokens: 0, completionTokens: 0, tp: 0, fp: 0, fn: 0, ...input,
        exact: false, added: 0, removed: 0, error: String(error).slice(0, 160) };
    }
    refusals = result.status === 200 ? 0 : refusals + 1;
    if (result.status === 200) {
      appendFileSync(resultsFile, JSON.stringify(result) + "\n");
      results.set(result.key, result);
    }
    spent += result.cost;
    inFlight--; finished++;
    if (!result.usable) failed++;
    event("request", { worker: id, model: job.model, row: job.row.id, variant: job.row.variant, status: result.status, usable: result.usable, ms: result.ms, cost: result.cost });
    status("running");
    if (finished % 10 === 0 || finished === todo.length) {
      const t = totals();
      console.log(`[${new Date().toISOString().slice(11, 19)}] ${t.done}/${t.total} done, ${inFlight} in flight, ${failed} unusable, $${spent.toFixed(4)} spent, last ${job.model} ${result.ms} ms`);
    }
  }
}
await Promise.all(Array.from({ length: concurrency }, (_, id) => worker(id + 1)));

const percentile = (values: number[], p: number) => values.length ? values.sort((a, b) => a - b)[Math.min(values.length - 1, Math.floor(values.length * p))] : 0;
// The summary is scored again from the stored answers with the route's current `applyCommas`, so a change to it
// shows here without a second paid request. Rows: how many the check changed, and of those how many ended with
// fewer (closer) or more (farther) comma differences from the reference than the input had.
const summary = [];
for (const model of models) {
  for (const set of ["corpus", "improv"]) for (const variant of variants) {
    const mine = jobs.filter((job) => job.model === model && job.row.set === set && job.row.variant === variant && results.has(job.key));
    if (!mine.length) continue;
    const tally = { usable: 0, tp: 0, fp: 0, fn: 0, inputTp: 0, inputFp: 0, inputFn: 0, exact: 0, changed: 0, closer: 0, farther: 0 };
    for (const { row, key } of mine) {
      const answer = results.get(key)!.answer;
      const applied = answer ? applyCommas(row.input, answer) : null;
      if (!applied) continue;
      const after = score(row.gold, applied.text)!, before = score(row.gold, row.input)!;
      tally.usable++;
      tally.tp += after.tp; tally.fp += after.fp; tally.fn += after.fn;
      tally.inputTp += before.tp; tally.inputFp += before.fp; tally.inputFn += before.fn;
      if (after.fp + after.fn === 0) tally.exact++;
      if (applied.added + applied.removed) tally.changed++;
      if (after.fp + after.fn < before.fp + before.fn) tally.closer++;
      else if (after.fp + after.fn > before.fp + before.fn) tally.farther++;
    }
    const f1 = (tp: number, fp: number, fn: number) => ({ precision: tp / Math.max(1, tp + fp), recall: tp / Math.max(1, tp + fn), f1: (2 * tp) / Math.max(1, 2 * tp + fp + fn) });
    const round = (value: number) => Math.round(value * 1000) / 10;
    const after = f1(tally.tp, tally.fp, tally.fn);
    const before = f1(tally.inputTp, tally.inputFp, tally.inputFn);
    const stored = mine.map((job) => results.get(job.key)!);
    summary.push({
      model, effort, set, variant, requests: mine.length, usablePct: round(tally.usable / mine.length),
      precision: round(after.precision), recall: round(after.recall), f1: round(after.f1), inputF1: round(before.f1),
      exactPct: round(tally.exact / mine.length), changedRows: tally.changed, closerRows: tally.closer, fartherRows: tally.farther,
      p50ms: percentile(stored.map((result) => result.ms), 0.5), p90ms: percentile(stored.map((result) => result.ms), 0.9),
      costUsd: Math.round(stored.reduce((total, result) => total + result.cost, 0) * 1e5) / 1e5,
      costPerRequestUsd: Math.round((stored.reduce((total, result) => total + result.cost, 0) / mine.length) * 1e6) / 1e6
    });
  }
}
writeFileSync(path.join(out, "summary.json"), JSON.stringify({ at: new Date().toISOString(), seed, rows: rows.length, spentUsd: Math.round(spent * 1e5) / 1e5, stopped, summary }, null, 2));
const state = stopped ? "stopped" : "completed";
status(state);
event(state, { ...totals(), stopped });
for (const line of summary) console.log(JSON.stringify(line));
console.log(`${state}: $${spent.toFixed(4)} spent in all; ${out}`);
