import { z } from 'zod';
import type { Config } from '../config.js';

/**
 * Models a workspace may run. Live call turns default to LLM_LIVE_MODEL (pick the fastest model
 * that matches the quality model's simulation pass rate); drafting, judging and summaries use
 * LLM_OFFLINE_MODEL, where seconds don't matter but quality does.
 */
export const ModelEntry = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  provider: z.string().min(1),
  model: z.string().min(1),
  baseUrl: z.string().optional(),
  /** Environment variable holding this model's key; defaults to LLM_API_KEY. */
  keyEnv: z.string().optional(),
  /** Short note for the picker, e.g. measured first-word latency and pass rate. */
  note: z.string().optional(),
});
export type ModelEntry = z.infer<typeof ModelEntry>;

const DEEPSEEK_MODELS: ModelEntry[] = [
  { id: 'deepseek-v4-flash', label: 'DeepSeek V4 Flash', provider: 'deepseek', model: 'deepseek-v4-flash' },
  { id: 'deepseek-v4-pro', label: 'DeepSeek V4 Pro', provider: 'deepseek', model: 'deepseek-v4-pro' },
];

export function modelCatalogue(config: Config, env: NodeJS.ProcessEnv = process.env): ModelEntry[] {
  if (env.LLM_MODELS) {
    const parsed = z.array(ModelEntry).safeParse(JSON.parse(env.LLM_MODELS));
    if (parsed.success && parsed.data.length) return parsed.data;
    console.error('llm_models_invalid', parsed.success ? 'empty' : parsed.error.message);
  }
  const configured: ModelEntry = {
    id: config.LLM_MODEL,
    label: config.LLM_MODEL,
    provider: config.LLM_PROVIDER,
    model: config.LLM_MODEL,
  };
  const known = config.LLM_PROVIDER === 'deepseek' ? DEEPSEEK_MODELS : [];
  return known.some((entry) => entry.id === configured.id) ? known : [configured, ...known];
}

/** A config that talks to one catalogue model; unknown ids fall back to the base config. */
export function configForModel(config: Config, modelId: string | undefined, env: NodeJS.ProcessEnv = process.env): Config {
  if (!modelId) return config;
  const entry = modelCatalogue(config, env).find((item) => item.id === modelId);
  if (!entry) return config;
  const sameProvider = entry.provider === config.LLM_PROVIDER;
  return {
    ...config,
    LLM_PROVIDER: entry.provider,
    LLM_MODEL: entry.model,
    LLM_BASE_URL: entry.baseUrl ?? (sameProvider ? config.LLM_BASE_URL : ''),
    LLM_API_KEY: (entry.keyEnv ? env[entry.keyEnv] : undefined) ?? config.LLM_API_KEY,
  };
}

/** The model a live turn should use: the agent's choice, else the workspace live default. */
export function liveConfig(config: Config, replyModel?: string, env: NodeJS.ProcessEnv = process.env): Config {
  return configForModel(config, replyModel || env.LLM_LIVE_MODEL, env);
}

export function offlineConfig(config: Config, env: NodeJS.ProcessEnv = process.env): Config {
  return configForModel(config, env.LLM_OFFLINE_MODEL, env);
}
