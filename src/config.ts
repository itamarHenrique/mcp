import { readFileSync } from "node:fs";
import { basename, dirname, isAbsolute, resolve } from "node:path";
import { z } from "zod";

export const DEFAULT_CONFIG_FILE = "hubmcp.config.json";

const upstreamIdSchema = z
  .string()
  .regex(/^[a-zA-Z0-9_-]+$/, "must contain only letters, digits, '_' or '-'");

const toolFilters = {
  includeTools: z.array(z.string().min(1)).optional(),
  excludeTools: z.array(z.string().min(1)).optional(),
};

const stdioUpstreamSchema = z.object({
  type: z.literal("stdio"),
  enabled: z.boolean().default(true),
  command: z.string().min(1),
  args: z.array(z.string()).default([]),
  env: z.record(z.string(), z.string()).default({}),
  cwd: z.string().optional(),
  ...toolFilters,
});

const httpUpstreamSchema = z.object({
  type: z.literal("http"),
  enabled: z.boolean().default(true),
  url: z.url(),
  headers: z.record(z.string(), z.string()).default({}),
  ...toolFilters,
});

const upstreamSchema = z.discriminatedUnion("type", [stdioUpstreamSchema, httpUpstreamSchema]);

const configSchema = z.object({
  server: z
    .object({
      name: z.string().min(1).default("hubmcp"),
      version: z.string().min(1).default("0.1.0"),
    })
    .default({ name: "hubmcp", version: "0.1.0" }),
  namespaceSeparator: z.string().min(1).max(8).default("__"),
  callTimeoutMs: z.number().int().positive().default(60_000),
  connectTimeoutMs: z.number().int().positive().default(30_000),
  upstreams: z.record(upstreamIdSchema, upstreamSchema),
});

export type UpstreamConfig = z.infer<typeof upstreamSchema>;
export type StdioUpstreamConfig = z.infer<typeof stdioUpstreamSchema>;
export type HttpUpstreamConfig = z.infer<typeof httpUpstreamSchema>;
export type GatewayConfig = z.infer<typeof configSchema>;

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

const ENV_PATTERN = /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g;

function expandEnvInString(value: string, where: string): string {
  return value.replace(ENV_PATTERN, (_match, name: string, fallback: string | undefined) => {
    const found = process.env[name];
    if (found !== undefined) return found;
    if (fallback !== undefined) return fallback;
    throw new ConfigError(`Environment variable "${name}" referenced at ${where} is not set and has no default (use \${${name}:-default})`);
  });
}

function expandEnv(value: unknown, where: string): unknown {
  if (typeof value === "string") return expandEnvInString(value, where);
  if (Array.isArray(value)) return value.map((item, index) => expandEnv(item, `${where}[${index}]`));
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      out[key] = expandEnv(item, where ? `${where}.${key}` : key);
    }
    return out;
  }
  return value;
}

export interface ParsedArgs {
  configPath?: string;
  help: boolean;
}

export function parseArgs(argv: string[]): ParsedArgs {
  let configPath: string | undefined;
  let help = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      help = true;
    } else if (arg === "--config" || arg === "-c") {
      const next = argv[i + 1];
      if (!next || next.startsWith("-")) {
        throw new ConfigError(`Missing value for ${arg}`);
      }
      configPath = next;
      i += 1;
    } else if (arg.startsWith("--config=")) {
      configPath = arg.slice("--config=".length);
    } else {
      throw new ConfigError(`Unknown argument: ${arg}`);
    }
  }

  return { configPath, help };
}

export const USAGE = `Usage: hubmcp [--config <path>]

Options:
  -c, --config <path>   Path to the gateway config file
                        (default: $HUBMCP_CONFIG or ./${DEFAULT_CONFIG_FILE})
  -h, --help            Show this message

Environment:
  HUBMCP_CONFIG    Default config path
  HUBMCP_LOG       Log level: debug | info | warn | error | silent (default: info)

Config values may reference environment variables as \${VAR} or \${VAR:-default}.`;

export interface LoadedConfig {
  config: GatewayConfig;
  configPath: string;
}

function stripDisabledUpstreams(raw: unknown): unknown {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return raw;
  const record = raw as Record<string, unknown>;
  const upstreams = record.upstreams;
  if (upstreams === null || typeof upstreams !== "object" || Array.isArray(upstreams)) return raw;

  const kept: Record<string, unknown> = {};
  for (const [id, entry] of Object.entries(upstreams as Record<string, unknown>)) {
    const disabled =
      entry !== null &&
      typeof entry === "object" &&
      !Array.isArray(entry) &&
      (entry as Record<string, unknown>).enabled === false;
    if (!disabled) kept[id] = entry;
  }
  return { ...record, upstreams: kept };
}

export function loadConfig(configPathArg?: string): LoadedConfig {
  const rawPath = configPathArg ?? process.env.HUBMCP_CONFIG ?? DEFAULT_CONFIG_FILE;
  const configPath = resolve(rawPath);

  let text: string;
  try {
    text = readFileSync(configPath, "utf8");
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new ConfigError(`Cannot read config file at ${configPath}: ${reason}`);
  }

  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new ConfigError(`Config file ${configPath} is not valid JSON: ${reason}`);
  }

  const expanded = expandEnv(stripDisabledUpstreams(raw), "");
  const parsed = configSchema.safeParse(expanded);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `  - ${issue.path.length ? issue.path.join(".") : "<root>"}: ${issue.message}`)
      .join("\n");
    throw new ConfigError(`Invalid config in ${configPath}:\n${details}`);
  }

  const config = parsed.data;
  const configDir = dirname(configPath);

  for (const upstream of Object.values(config.upstreams)) {
    if (upstream.type === "stdio" && upstream.cwd && !isAbsolute(upstream.cwd)) {
      upstream.cwd = resolve(configDir, upstream.cwd);
    }
  }

  return { config, configPath };
}

const WINDOWS_SHIM_COMMANDS = new Set(["npx", "npm", "pnpm", "yarn", "bunx", "deno"]);

export function normalizeStdioCommand(
  command: string,
  args: string[],
): { command: string; args: string[] } {
  if (process.platform !== "win32") return { command, args };

  const base = basename(command).toLowerCase();
  const isShim = base.endsWith(".cmd") || base.endsWith(".bat") || WINDOWS_SHIM_COMMANDS.has(base);
  if (!isShim) return { command, args };

  return {
    command: process.env.ComSpec ?? "cmd.exe",
    args: ["/d", "/s", "/c", command, ...args],
  };
}

export function sanitizeToolNamePart(value: string): string {
  return value.replace(/[^a-zA-Z0-9_-]/g, "_");
}
