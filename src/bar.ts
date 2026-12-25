export const barLabels = {
  indicator: "Indicator",
  total: "Total",
  cost: "Cost",
  taskId: "Task ID",
  elapsed: "Elapsed time",
  running: "Running",
  queued: "Queued",
  completed: "Completed",
  failed: "Failed",
};
export type BarId = keyof typeof barLabels;
export type BarItem = { id: BarId; format: "off" | "short" | "long" };
export const defaultBar: BarItem[] = (Object.keys(barLabels) as BarId[]).map(id => ({ id, format: "short" }));

export function readBar(value: unknown): BarItem[] | undefined {
  if (!Array.isArray(value)) return;
  const remaining = new Set(defaultBar.map(item => item.id));
  const items: BarItem[] = [];
  for (const item of value) {
    if (!remaining.delete(item?.id) || !["off", "short", "long"].includes(item.format)) return;
    items.push({ id: item.id, format: item.format });
  }
  // Migrate in order so older layouts inherit hidden formats through both additions.
  for (const [id, after] of [["total", "indicator"], ["cost", "total"]] as const) {
    if (!remaining.delete(id)) continue;
    const index = items.findIndex(item => item.id === after);
    if (index < 0) return;
    items.splice(index + 1, 0, { id, format: items[index].format });
  }
  if (!remaining.size) return items;
}

export function formatItem({ id, format }: BarItem, value: string): string {
  if (format === "off") return "";
  if (format === "short") return value;
  switch (id) {
    case "indicator": return `${value} Pi Child`;
    case "taskId": return `Task ${value}`;
    case "elapsed": return `Elapsed ${value}`;
    default: return `${value} ${id}`;
  }
}

export const tierIcon = { light: "🪶", standard: "🤖" };

const samples = { indicator: "🪶", total: "🪶 4 🤖 3", cost: "≈$1.284", taskId: "#4", elapsed: "1:11", running: "🪶🤖🪶", queued: "◕ 🤖 1", completed: "✔ 2", failed: "✘ 1" };

export function example(id: BarId, format: BarItem["format"]) {
  const value = id === "running" && format === "long" ? samples.running + " 3/3" : samples[id];
  return formatItem({ id, format }, value) || "—";
}
