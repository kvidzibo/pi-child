export const barLabels = {
  warnings: "Warnings",
  indicator: "Indicator",
  total: "Total",
  cost: "Cost",
  totalTime: "Total time",
  saved: "Saved tokens",
  taskId: "Task ID",
  elapsed: "Elapsed time",
  activity: "Activity",
  running: "Running",
  queued: "Queued",
  completed: "Completed",
  failed: "Failed",
};
export type BarId = keyof typeof barLabels;
export type BarItem = { id: BarId; format: "off" | "short" | "long" };
export const defaultBar: BarItem[] = (Object.keys(barLabels) as BarId[]).map(id => ({
  id, format: id === "totalTime" ? "off" : "short",
}));

export function readBar(value: unknown): BarItem[] | undefined {
  if (!Array.isArray(value)) return;
  const remaining = new Set(defaultBar.map(item => item.id));
  const items: BarItem[] = [];
  for (const item of value) {
    if (!remaining.delete(item?.id) || !["off", "short", "long"].includes(item.format)) return;
    items.push({ id: item.id, format: item.format });
  }
  // Warnings used to lead every layout, and activity was part of the timer.
  if (remaining.delete("warnings")) items.unshift({ id: "warnings", format: "short" });
  for (const [id, after] of [["total", "indicator"], ["cost", "total"], ["totalTime", "cost"], ["saved", "totalTime"], ["activity", "elapsed"]] as const) {
    if (!remaining.delete(id)) continue;
    const index = items.findIndex(item => item.id === after);
    if (index < 0) return;
    let format = items[index].format;
    if (id === "activity" && format === "long") format = "short";
    if (id === "totalTime" || id === "saved") format = "off"; // Keep existing layouts unchanged.
    items.splice(index + 1, 0, { id, format });
  }
  if (!remaining.size) return items;
}

export function formatItem({ id, format }: BarItem, value: string): string {
  if (format === "off") return "";
  if (id === "totalTime") return `${format === "short" ? "Σ" : barLabels.totalTime} ${value}`;
  if (format === "short" || id === "saved") return value;
  switch (id) {
    case "warnings":
    case "activity": return value; // Long includes timing details instead of a label.
    case "indicator": return `${value} Pi Child`;
    case "taskId": return `Task ${value}`;
    case "elapsed": return `Elapsed ${value}`;
    default: return `${value} ${id}`;
  }
}

export const tierIcon = { light: "🪶", standard: "🤖" };

const samples = {
  warnings: "⚠ Tool: bash 1:05", indicator: "🪶", total: "🪶 4 🤖 3", cost: "≈$1.284", totalTime: "4:23", taskId: "#4",
  saved: "≈45.6k saved", elapsed: "1:11", activity: "Tool: bash", running: "🪶🤖🪶", queued: "◕ 🤖 1", completed: "✔ 2", failed: "✘ 1",
};
const details: Partial<Record<BarId, string>> = { warnings: " (8m timeout)", activity: " 0:08", running: " 3/3" };

export function example(id: BarId, format: BarItem["format"]) {
  if (id === "saved" && format === "long") return "≈45.6k parent tokens saved (17.8%)";
  const value = samples[id] + (format === "long" ? details[id] ?? "" : "");
  return formatItem({ id, format }, value) || "—";
}
