export const barLabels = {
  indicator: "Indicator",
  total: "Total",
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
  // Older layouts had no total. Follow the indicator, including when hidden.
  if (remaining.size === 1 && remaining.has("total")) {
    const index = items.findIndex(item => item.id === "indicator");
    items.splice(index + 1, 0, { id: "total", format: items[index].format });
  } else if (remaining.size) return;
  return items;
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

const samples = { indicator: "∴", total: "Σ 7", taskId: "#4", elapsed: "1:11", running: "▪▪▪", queued: "◕ 1", completed: "✔ 2", failed: "✘ 1" };

export function example(id: BarId, format: BarItem["format"]) {
  const value = id === "running" && format === "long" ? "▪▪▪ 3/3" : samples[id];
  return formatItem({ id, format }, value) || "—";
}
