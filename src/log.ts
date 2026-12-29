export type LogLevel = "debug" | "info" | "warn" | "error" | "silent";

const LEVELS: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
  silent: 100,
};

function resolveLevel(): LogLevel {
  const raw = (process.env.MCP_GATEWAY_LOG ?? "info").toLowerCase();
  return raw in LEVELS ? (raw as LogLevel) : "info";
}

const threshold = LEVELS[resolveLevel()];

function stringify(value: unknown): string {
  if (typeof value === "string") return value;
  if (value instanceof Error) return value.stack ?? value.message;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function write(level: Exclude<LogLevel, "silent">, scope: string, args: unknown[]): void {
  if (LEVELS[level] < threshold) return;
  const message = args.map(stringify).join(" ");
  process.stderr.write(`[mcp-gateway] ${level.toUpperCase()} (${scope}) ${message}\n`);
}

export interface Logger {
  debug(...args: unknown[]): void;
  info(...args: unknown[]): void;
  warn(...args: unknown[]): void;
  error(...args: unknown[]): void;
}

export function createLogger(scope: string): Logger {
  return {
    debug: (...args) => write("debug", scope, args),
    info: (...args) => write("info", scope, args),
    warn: (...args) => write("warn", scope, args),
    error: (...args) => write("error", scope, args),
  };
}
