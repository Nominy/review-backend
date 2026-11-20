/** What the provider reported for one lookup model call. */
export type LookupModelUsage = { promptTokens: number; cachedTokens: number; cost: number };

type Totals = {
  /** Model calls made, also those that failed or reported no usage. */
  calls: number;
  /** Calls whose prompt was at least partly read from the provider's cache. */
  cachedCalls: number;
  promptTokens: number;
  cachedTokens: number;
  /** In the provider's currency (US dollars at OpenRouter). */
  cost: number;
};

export type LookupUsageTotals = Totals & {
  /** The share of prompt tokens read from the provider's cache, 0 to 1; 0 while no tokens were reported. */
  cacheShare: number;
};

export type LookupUsageSnapshot = { sinceStart: LookupUsageTotals; today: LookupUsageTotals & { day: string } };

const noTotals = (): Totals => ({ calls: 0, cachedCalls: 0, promptTokens: 0, cachedTokens: 0, cost: 0 });

function withShare(totals: Totals): LookupUsageTotals {
  return {
    ...totals,
    cost: Math.round(totals.cost * 1e6) / 1e6,
    cacheShare: totals.promptTokens ? Math.min(1, totals.cachedTokens / totals.promptTokens) : 0
  };
}

/**
 * What the lookup's model calls cost and how much of their prompts the provider read from its cache: totals
 * since the process started and for the current UTC day. Kept in memory only, and nothing of a request or of
 * who made it is in them.
 */
export class LookupUsageStats {
  private readonly sinceStart = noTotals();
  private today = noTotals();
  private day = "";

  constructor(private readonly now: () => number = Date.now) {}

  private currentDay(): Totals {
    const day = new Date(this.now()).toISOString().slice(0, 10);
    if (day !== this.day) {
      this.day = day;
      this.today = noTotals();
    }
    return this.today;
  }

  /** Counts one model call; `usage` is null when the provider reported none (a failed call, or no usage chunk). */
  record(usage: LookupModelUsage | null): void {
    for (const totals of [this.sinceStart, this.currentDay()]) {
      totals.calls++;
      if (!usage) continue;
      if (usage.cachedTokens > 0) totals.cachedCalls++;
      totals.promptTokens += usage.promptTokens;
      totals.cachedTokens += usage.cachedTokens;
      totals.cost += usage.cost;
    }
  }

  snapshot(): LookupUsageSnapshot {
    const today = withShare(this.currentDay());
    return { sinceStart: withShare(this.sinceStart), today: { day: this.day, ...today } };
  }
}
