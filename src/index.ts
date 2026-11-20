import { createApp } from "./app";
import { config } from "./config";
// The served process loads the project rules for Helper lookups at start, not on the first lookup.
const app = createApp({ persistRouteStats: true, helperLookup: { warmRules: true } });
const ROUTE_STATS_FLUSH_MS = 60_000;

function flushRouteStats(): void {
  try {
    app.routeStats.flush();
  } catch (error) {
    console.error(`[babel-review-backend] route stats flush failed: ${(error as Error).message}`);
  }
}

setInterval(flushRouteStats, ROUTE_STATS_FLUSH_MS).unref();
// PM2 restarts with SIGINT; keep the last minute of route counters.
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    flushRouteStats();
    process.exit(0);
  });
}

app.listen({
  hostname: config.host,
  port: config.port,
  maxRequestBodySize: config.maxRequestBodySize
});

console.log(`[babel-review-backend] listening on ${config.publicBaseUrl} (bind ${config.host}:${config.port})`);
console.log(
  `[babel-review-backend] cors origin: ${
    config.corsOrigin === true ? "*" : config.corsOrigin.join(", ")
  }`
);
console.log(`[babel-review-backend] model: ${config.openRouterModel}`);
console.log(`[babel-review-backend] test mode: ${config.openRouterTestMode}`);

export type App = typeof app;
