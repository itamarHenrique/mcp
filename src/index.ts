#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  ConfigError,
  loadConfig,
  parseArgs,
  USAGE,
  type LoadedConfig,
  type ParsedArgs,
} from "./config.js";
import { Gateway } from "./gateway.js";
import { createLogger } from "./log.js";

const log = createLogger("main");

function readArgs(): ParsedArgs {
  try {
    return parseArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n\n${USAGE}\n`);
    process.exit(2);
  }
}

function readConfig(configPath?: string): LoadedConfig {
  try {
    return loadConfig(configPath);
  } catch (error) {
    if (error instanceof ConfigError) {
      log.error(error.message);
      process.exit(2);
    }
    throw error;
  }
}

async function main(): Promise<void> {
  const parsed = readArgs();

  if (parsed.help) {
    process.stdout.write(`${USAGE}\n`);
    return;
  }

  const { config, configPath } = readConfig(parsed.configPath);
  log.info(`config: ${configPath} (${Object.keys(config.upstreams).length} upstream(s))`);

  const gateway = new Gateway(config);
  const transport = new StdioServerTransport();

  let shuttingDown = false;
  const shutdown = async (reason: string, exitCode = 0): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    log.info(`shutting down (${reason})`);
    await gateway.close();
    process.exit(exitCode);
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("uncaughtException", (error) => {
    log.error("uncaught exception", error);
    void shutdown("uncaughtException", 1);
  });
  process.on("unhandledRejection", (reason) => {
    log.error("unhandled rejection", reason);
  });
  transport.onclose = () => void shutdown("client disconnected");
  transport.onerror = (error) => log.error("transport error", error);

  await gateway.run(transport);
}

main().catch((error) => {
  log.error("fatal", error);
  process.exit(1);
});
