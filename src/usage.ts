import type { SessionEntry } from "@earendil-works/pi-coding-agent";

export type Price = { cost?: number; partial?: boolean };
export type ChildUsage = Price & { tokens?: number };

export function validCost(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

// Keep unrounded USD until display. Unknown prices must not turn into free work.
export function addPrice(total: Price, price: Price) {
  if (!validCost(price.cost)) {
    total.partial = true;
    return;
  }
  const sum = (total.cost ?? 0) + price.cost;
  if (Number.isFinite(sum)) total.cost = sum;
  if (price.partial || !Number.isFinite(sum)) total.partial = true;
}

// Same sources as Pi's /session, both in the worker and in the final JSONL scan.
export class UsageCounter {
  price: Price = {};
  tokens = 0;

  add(entry: SessionEntry) {
    let usage;
    if (entry?.type === "message" && (entry.message?.role === "assistant" || entry.message?.role === "toolResult")) {
      usage = entry.message.usage;
      if (!usage && entry.message.role === "assistant") this.price.partial = true;
    } else if (entry?.type === "usage" || entry?.type === "compaction" || entry?.type === "branch_summary") {
      usage = entry.usage;
      if (!usage && entry.type === "usage") this.price.partial = true;
    }
    if (!usage) return;
    const { input, output, cacheRead, cacheWrite, cost } = usage;
    const valid = [input, output, cacheRead, cacheWrite].every(n => Number.isSafeInteger(n) && n >= 0);
    this.tokens = valid ? this.tokens + input + output + cacheRead + cacheWrite : NaN;
    // Aborted requests can carry an empty usage placeholder, not a known zero bill.
    const placeholder = cost?.total === 0 && cost.totalFromProvider !== true && !(input || output || cacheRead || cacheWrite);
    addPrice(this.price, { cost: placeholder ? undefined : cost?.total });
  }
}
