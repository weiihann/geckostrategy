/**
 * The trader's Anthropic key and model choice. Both live in this browser's localStorage. The key leaves the browser
 * only in the request to api.anthropic.com that anthropic.ts makes.
 */
import { useCallback, useState } from "react";
import { z } from "zod";

/** Current Claude models, from Anthropic's models overview. Sonnet is the default for its speed. */
export const ModelSchema = z.enum(["claude-sonnet-5-5", "claude-opus-5-5", "claude-haiku-5-5"]);
export type ModelId = z.infer<typeof ModelSchema>;
export const DEFAULT_MODEL: ModelId = "claude-sonnet-5-5";

export const MODEL_LABELS: Record<ModelId, string> = {
  "claude-sonnet-5-5": "Claude Sonnet 5.5, fast and strong",
  "claude-opus-5-5": "Claude Opus 5.5, slower and more careful",
  "claude-haiku-5-5": "Claude Haiku 5.5, fastest and cheapest",
};

/** Anthropic API keys start with this, so a pasted key of the wrong kind is caught before a request. */
export const KeySchema = z.string().trim().startsWith("sk-ant-").min(20);

export interface AgentSettings {
  readonly key: string | null;
  readonly model: ModelId;
}

const KEY_ITEM = "geckostrategy.anthropicKey";
const MODEL_ITEM = "geckostrategy.anthropicModel";

type Store = Pick<Storage, "getItem" | "setItem" | "removeItem">;

export function readSettings(store: Store): AgentSettings {
  const key = KeySchema.safeParse(store.getItem(KEY_ITEM));
  const model = ModelSchema.safeParse(store.getItem(MODEL_ITEM));
  return { key: key.success ? key.data : null, model: model.success ? model.data : DEFAULT_MODEL };
}

export function saveSettings(store: Store, key: string, model: ModelId): void {
  store.setItem(KEY_ITEM, key);
  store.setItem(MODEL_ITEM, model);
}

export function removeKey(store: Store): void {
  store.removeItem(KEY_ITEM);
}

export interface AgentSettingsControl {
  readonly settings: AgentSettings;
  save(key: string, model: ModelId): void;
  remove(): void;
}

export function useAgentSettings(): AgentSettingsControl {
  const [settings, setSettings] = useState(() => readSettings(localStorage));
  const save = useCallback((key: string, model: ModelId) => {
    saveSettings(localStorage, key, model);
    setSettings({ key, model });
  }, []);
  const remove = useCallback(() => {
    removeKey(localStorage);
    setSettings((s) => ({ ...s, key: null }));
  }, []);
  return { settings, save, remove };
}
