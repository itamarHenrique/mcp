import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type {
  CallToolResult,
  Implementation,
  Tool,
} from "@modelcontextprotocol/sdk/types.js";
import {
  normalizeStdioCommand,
  type GatewayConfig,
  type UpstreamConfig,
} from "./config.js";
import { createLogger } from "./log.js";

export class Upstream {
  readonly id: string;
  private readonly config: UpstreamConfig;
  private readonly options: Pick<GatewayConfig, "server" | "callTimeoutMs" | "connectTimeoutMs">;
  private readonly onToolsChanged: (upstreamId: string) => void;
  private readonly log = createLogger("upstream");
  private readonly client: Client;
  private tools: Tool[] = [];
  private isConnected = false;

  constructor(
    id: string,
    config: UpstreamConfig,
    options: Pick<GatewayConfig, "server" | "callTimeoutMs" | "connectTimeoutMs">,
    onToolsChanged: (upstreamId: string) => void,
  ) {
    this.id = id;
    this.config = config;
    this.options = options;
    this.onToolsChanged = onToolsChanged;

    const gatewayInfo: Implementation = {
      name: options.server.name,
      version: options.server.version,
    };

    this.client = new Client(gatewayInfo, {
      capabilities: {},
      listChanged: {
        tools: {
          onChanged: (error, tools) => {
            if (error) {
              this.log.warn(`tool list refresh failed: ${error.message}`);
              return;
            }
            this.log.debug(`tools/list_changed received (${tools?.length ?? 0} tools)`);
            if (tools) {
              this.tools = tools;
              this.onToolsChanged(this.id);
            }
          },
        },
      },
    });
  }

  private createTransport(): StdioClientTransport | StreamableHTTPClientTransport {
    if (this.config.type === "http") {
      this.log.debug(`using streamable HTTP transport for ${this.config.url}`);
      return new StreamableHTTPClientTransport(new URL(this.config.url), {
        requestInit: { headers: this.config.headers },
      });
    }

    const { command, args } = normalizeStdioCommand(this.config.command, this.config.args);
    this.log.debug(`using stdio transport: ${command} ${args.join(" ")}`);
    return new StdioClientTransport({
      command,
      args,
      env: this.config.env,
      cwd: this.config.cwd,
      stderr: "inherit",
    });
  }

  async connect(): Promise<void> {
    const transport = this.createTransport();
    await this.client.connect(transport, { timeout: this.options.connectTimeoutMs });
    await this.refreshTools();
    this.isConnected = true;
    const serverInfo = this.client.getServerVersion();
    this.log.info(
      `connected to "${this.id}" (${serverInfo?.name ?? "unknown"} ${serverInfo?.version ?? ""}): ${this.tools.length} tool(s)`,
    );
  }

  async refreshTools(): Promise<void> {
    const all: Tool[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.client.listTools(cursor ? { cursor } : undefined);
      all.push(...page.tools);
      cursor = page.nextCursor;
    } while (cursor);
    this.tools = all;
  }

  get connected(): boolean {
    return this.isConnected;
  }

  getTools(): readonly Tool[] {
    return this.tools;
  }

  async callTool(
    name: string,
    args: Record<string, unknown> | undefined,
    signal?: AbortSignal,
  ): Promise<CallToolResult> {
    const result = await this.client.callTool({ name, arguments: args }, undefined, {
      signal,
      timeout: this.options.callTimeoutMs,
    });
    return result as CallToolResult;
  }

  async close(): Promise<void> {
    try {
      await this.client.close();
    } catch (error) {
      this.log.debug(`error while closing "${this.id}"`, error);
    }
  }
}
