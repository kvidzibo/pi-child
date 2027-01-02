export interface View {
  completed: boolean;
  failed: boolean;
  cancelled: boolean;
  queued: boolean;
  prompt: "full" | "twoLines" | "lead";
  model: boolean;
  thinking: boolean;
  elapsed: boolean;
  activity: boolean;
  toolCalls: boolean;
  context: boolean;
  tokens: boolean;
  cost: boolean;
  saved: boolean;
}

export const defaultView: View = {
  completed: true, failed: true, cancelled: true, queued: true, prompt: "lead",
  model: true, thinking: true, elapsed: true, activity: true, toolCalls: true, context: true, tokens: true, cost: true, saved: true,
};

export function readView(value: unknown): View | undefined {
  if (!value || typeof value !== "object") return;
  // Older saved views may lack profile fields, cost or savings.
  const { model, thinking, cost, saved } = defaultView;
  // Cancelled children used to follow the failed setting.
  const { failed } = value as View;
  const view = { cancelled: failed, model, thinking, cost, saved, ...value } as View;
  if (!["full", "twoLines", "lead"].includes(view.prompt)) return;
  for (const key of Object.keys(defaultView) as (keyof View)[]) {
    if (key !== "prompt" && typeof view[key] !== "boolean") return;
  }
  return view;
}
