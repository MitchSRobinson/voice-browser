import { existsSync } from "node:fs";
import path from "node:path";
import { z } from "zod";

const optionalKey = z
  .string()
  .optional()
  .transform((value) => value || undefined);

const Env = z.object({
  DEEPGRAM_API_KEY: optionalKey,
  OPENROUTER_API_KEY: optionalKey,
  VB_AGENT_MODEL: z.string().min(1).default("openai/gpt-6-luna:nitro"),
  VB_AGENT_REASONING_EFFORT: z.enum(["none", "minimal", "low", "medium", "high"]).default("low"),
  VB_STT_MODEL: z.string().min(1).default("nova-3"),
  VB_STT_LANGUAGE: z.string().min(1).default("en"),
  /** System 1: a fast decision (Jev) before the assistant. "off" sends every request to the assistant. */
  VB_SYSTEM1: z.enum(["jev", "off"]).default("jev"),
  VB_JEV_MODEL: z.string().min(1).default("typesafe/jev-1.14"),
});
export type Env = z.infer<typeof Env>;

/** Reads `.env` from the project root, if there is one. Voice and the assistant stay off without their keys. */
export function loadEnv(directory: string): Env {
  const file = path.join(directory, ".env");
  if (existsSync(file)) process.loadEnvFile(file);
  const parsed = Env.safeParse(process.env);
  if (!parsed.success) throw new Error(`Invalid settings in ${file}:\n${z.prettifyError(parsed.error)}`);
  return parsed.data;
}
