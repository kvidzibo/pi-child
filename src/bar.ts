export const barLabels = {
  indicator: "Indicator",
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
  if (!Array.isArray(value) || value.length !== defaultBar.length) return;
  const remaining = new Set(defaultBar.map(item => item.id));
  const items: BarItem[] = [];
  for (const item of value) {
    if (!remaining.delete(item?.id) || !["off", "short", "long"].includes(item.format)) return;
    items.push({ id: item.id, format: item.format });
  }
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

const samples = { indicator: "∴", taskId: "#4", elapsed: "1:11", running: "3/3", queued: "◕ 1", completed: "✔ 2", failed: "✘ 1" };

export function example(id: BarId, format: BarItem["format"]) {
  return formatItem({ id, format }, samples[id]) || "—";
}
