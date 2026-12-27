import { estimateTokens, type SessionEntry } from "@earendil-works/pi-coding-agent";

export type Price = { cost?: number; partial?: boolean };
export type ChildUsage = Price & { tokens?: number; workTokens?: number };

// The guard's request to shorten an overlong report.
export const rewriteType = "pi-child-rewrite";

// Same estimator as Pi's compaction. Only the string is relevant for plain text.
export function textTokens(content: string) {
  return estimateTokens({ role: "user", content, timestamp: 0 });
}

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
  workTokens?: number;
  private pendingText = 0;

  add(entry: SessionEntry) {
    let usage;
    if (entry?.type === "message" && (entry.message?.role === "assistant" || entry.message?.role === "toolResult")) {
      const message = entry.message;
      // Count each tool exchange once, not the cached history on every turn.
      // Hold back a possible final answer until another message proves it intermediate.
      if (Array.isArray(message.content)) {
        try {
          const tokens = message.role === "assistant"
            ? estimateTokens({ ...message, content: message.content.filter(block => block.type !== "thinking") })
            : estimateTokens(message);
          const answer = message.role === "assistant" && !message.content.some(block => block.type === "toolCall");
          this.workTokens = (this.workTokens ?? 0) + this.pendingText + (answer ? 0 : tokens);
          this.pendingText = answer ? tokens : 0;
        } catch {
          // A malformed block must not interrupt billing or future IPC updates.
          this.workTokens = NaN;
        }
      }
      usage = entry.message.usage;
      if (!usage && entry.message.role === "assistant") this.price.partial = true;
    } else if (entry?.type === "usage" || entry?.type === "compaction" || entry?.type === "branch_summary") {
      usage = entry.usage;
      if (!usage && entry.type === "usage") this.price.partial = true;
    }
    // An overlong draft is a report, not work. Its rewrite is billed, but never counted as saved context.
    if (entry?.type === "custom_message" && entry.customType === rewriteType) this.pendingText = 0;
    if (!usage) return;
    const { input, output, cacheRead, cacheWrite, cost } = usage;
    const valid = [input, output, cacheRead, cacheWrite].every(n => Number.isSafeInteger(n) && n >= 0);
    this.tokens = valid ? this.tokens + input + output + cacheRead + cacheWrite : NaN;
    // Aborted requests can carry an empty usage placeholder, not a known zero bill.
    const placeholder = cost?.total === 0 && cost.totalFromProvider !== true && !(input || output || cacheRead || cacheWrite);
    addPrice(this.price, { cost: placeholder ? undefined : cost?.total });
  }
}
