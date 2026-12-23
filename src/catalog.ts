import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { getBuiltinProviders } from "@earendil-works/pi-ai/providers/all";
import { getAgentDir, type ExtensionContext } from "@earendil-works/pi-coding-agent";

type Model = NonNullable<ExtensionContext["model"]>;
type Registry = ExtensionContext["modelRegistry"];
type Provider = NonNullable<ReturnType<Registry["getProvider"]>>;
type Snapshot = { models: Model[]; failedProvider?: Provider };

const pending = new WeakMap<Registry, ReturnType<Registry["refresh"]>>();
const snapshots = new WeakMap<Registry, Map<string, Snapshot>>();

export function available(registry: Registry) {
  const live = registry.getAvailable();
  const cached = snapshots.get(registry);
  if (!cached?.size) return live;
  const models = [...live];
  for (const [id, snapshot] of cached) {
    // Pi recomposes extension providers on external refreshes (including /model).
    if (snapshot.failedProvider && (registry.getProvider(id) !== snapshot.failedProvider ||
        !registry.hasConfiguredAuth(snapshot.models[0]))) {
      cached.delete(id);
      continue;
    }
    // Don't duplicate static models or bypass availability checks on known models.
    models.push(...snapshot.models.filter(m => !registry.find(id, m.id)));
  }
  return models;
}

// Finish before the native picker's 15s timeout so it can render successful
// catalogs even when another provider hangs. Closing the picker doesn't cancel
// discovery: Pi removes dynamic models while rebuilding the registry.
function deadline() {
  return AbortSignal.timeout(14_000);
}

// The registry exposes configured provider IDs only after they have models.
// Include new models.json entries too; Pi still validates and loads the file.
async function configuredIds(): Promise<string[]> {
  try {
    const raw = await readFile(join(getAgentDir(), "models.json"), "utf8");
    // Pi accepts a BOM, line comments and trailing commas.
    const json = raw.trimStart()
      .replace(/"(?:\\.|[^"\\])*"|\/\/[^\n]*/g, token => token.startsWith('"') ? token : "")
      .replace(/"(?:\\.|[^"\\])*"|,(?=\s*[}\]])/g, token => token === "," ? "" : token);
    return Object.keys(JSON.parse(json).providers);
  } catch {
    return []; // Missing or invalid file; registry.getError() reports config errors.
  }
}

async function refreshBatch(registry: Registry, providers?: string[]) {
  const result = await registry.refresh({ providers, signal: deadline() });
  if (!result.aborted) return result;
  // The selector only recognizes aborts from its own timer, so report ours.
  const errors = new Map(result.errors);
  errors.set("provider catalogs (timeout)", new Error("Model discovery timed out"));
  return { aborted: true, errors };
}

async function refreshCatalogs(registry: Registry) {
  const registered = registry.getRegisteredProviderIds();
  const dynamic = registered.filter(id => registry.getRegisteredProviderConfig(id)?.refreshModels);
  if (!dynamic.length) return refreshBatch(registry);

  const previous = available(registry);
  const cached = new Map<string, Snapshot>();
  snapshots.set(registry, cached);
  const others = new Set([...getBuiltinProviders(), ...registered, ...registry.getAll().map(m => m.provider)]);
  const errors = new Map<string, Error>();

  // Only extension discovery loses its prior list on rebuild. Give each such
  // provider its own outcome; a successful empty list is authoritative.
  const jobs = dynamic.map(async id => {
    const models = previous.filter(m => m.provider === id);
    if (models.length) cached.set(id, { models });
    try {
      const result = await registry.refresh({ providers: [id], signal: deadline() });
      const error = result.errors.get(id);
      if (error) errors.set(id, error);
      else if (result.aborted) errors.set(id, new Error("Model discovery timed out"));
    } catch (error) {
      errors.set(id, error instanceof Error ? error : new Error(String(error)));
    }
    const provider = registry.getProvider(id);
    if (errors.has(id) && provider && models.length) cached.set(id, { models, failedProvider: provider });
    else cached.delete(id);
  });

  // Batch the rest: one config reload, not one for every built-in provider.
  const other = configuredIds().then(ids => {
    for (const id of ids) others.add(id);
    for (const id of dynamic) others.delete(id);
    return refreshBatch(registry, [...others]);
  });
  const [batch, ...discoveries] = await Promise.allSettled([other, ...jobs]);
  for (const job of discoveries) if (job.status === "rejected") throw job.reason;
  if (batch.status === "rejected") throw batch.reason;
  for (const [id, error] of batch.value.errors) errors.set(id, error);
  return { aborted: batch.value.aborted, errors };
}

export function refresh(registry: Registry) {
  const running = pending.get(registry);
  if (running) return running;
  const promise = refreshCatalogs(registry).finally(() => pending.delete(registry));
  pending.set(registry, promise);
  return promise;
}
