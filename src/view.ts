export interface View {
  completed: boolean;
  failed: boolean;
  queued: boolean;
  prompt: "full" | "twoLines" | "lead";
  model: boolean;
  thinking: boolean;
  elapsed: boolean;
  activity: boolean;
  toolCalls: boolean;
  context: boolean;
  tokens: boolean;
}

export const defaultView: View = {
  completed: true, failed: true, queued: true, prompt: "full",
  model: true, thinking: true, elapsed: true, activity: true, toolCalls: true, context: true, tokens: true,
};

export function readView(value: unknown): View | undefined {
  if (!value || typeof value !== "object") return;
  // Older saved views predate the two profile fields.
  const view = { model: defaultView.model, thinking: defaultView.thinking, ...value } as View;
  if (!["full", "twoLines", "lead"].includes(view.prompt)) return;
  for (const key of Object.keys(defaultView) as (keyof View)[]) {
    if (key !== "prompt" && typeof view[key] !== "boolean") return;
  }
  return view;
}
