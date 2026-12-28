import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export interface CtoUserConfig {
  defaultModel?: string;
  defaultAgent?: string;
  defaultServerUrl?: string;
}

export const CONFIG_KEYS: ReadonlyArray<keyof CtoUserConfig> = [
  "defaultModel",
  "defaultAgent",
  "defaultServerUrl",
];

export function resolveConfigPath(): string {
  if (process.env.CTO_CONFIG_PATH) return process.env.CTO_CONFIG_PATH;
  const xdg = process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
  return join(xdg, "cto", "config.json");
}

export async function readCtoConfig(): Promise<CtoUserConfig> {
  const path = resolveConfigPath();
  if (!existsSync(path)) return {};
  try {
    const raw = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
    const cfg: CtoUserConfig = {};
    if (typeof raw.defaultModel === "string" && raw.defaultModel.trim()) {
      cfg.defaultModel = raw.defaultModel.trim();
    }
    if (typeof raw.defaultAgent === "string" && raw.defaultAgent.trim()) {
      cfg.defaultAgent = raw.defaultAgent.trim();
    }
    if (typeof raw.defaultServerUrl === "string" && raw.defaultServerUrl.trim()) {
      cfg.defaultServerUrl = raw.defaultServerUrl.trim();
    }
    return cfg;
  } catch {
    return {};
  }
}

export async function writeCtoConfig(config: CtoUserConfig): Promise<string> {
  const path = resolveConfigPath();
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(config, null, 2) + "\n", "utf8");
  return path;
}
