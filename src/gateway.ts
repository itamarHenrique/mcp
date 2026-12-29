import { createHash } from "node:crypto";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  ErrorCode,
  ListToolsRequestSchema,
  McpError,
  type CallToolResult,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
  sanitizeToolNamePart,
  type GatewayConfig,
} from "./config.js";
import { createLogger } from "./log.js";
import { Upstream } from "./upstream.js";

const MAX_TOOL_NAME_LENGTH = 64;

interface ToolEntry {
  exposedName: string;
  upstreamId: string;
  originalName: string;
  tool: Tool;
}

interface ToolFilter {
  includeTools?: string[];
  excludeTools?: string[];
}

function withHash(prefix: string): string {
  const hash = createHash("sha1").update(prefix).digest("hex").slice(0, 10);
  const room = MAX_TOOL_NAME_LENGTH - hash.length - 1;
  return `${prefix.slice(0, room)}_${hash}`;
}

function patternToRegExp(pattern: string): RegExp {
  const body = pattern
    .split("*")
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join(".*");
  return new RegExp(`^${body}$`);
}

function isToolAllowed(name: string, filter: ToolFilter): boolean {
  if (filter.includeTools && filter.includeTools.length > 0) {
    if (!filter.includeTools.some((pattern) => patternToRegExp(pattern).test(name))) {
      return false;
    }
  }
  if (filter.excludeTools && filter.excludeTools.length > 0) {
    if (filter.excludeTools.some((pattern) => patternToRegExp(pattern).test(name))) {
      return false;
    }
  }
  return true;
}

export class Gateway {
  private readonly config: GatewayConfig;
  private readonly server: Server;
  private readonly log = createLogger("gateway");
  private readonly upstreams: Upstream[] = [];
  private readonly upstreamById = new Map<string, Upstream>();
  private entries = new Map<string, ToolEntry>();
  private readonly ready: Promise<void>;
  private resolveReady!: () => void;
  private closing = false;

  constructor(config: GatewayConfig) {
    this.config = config;

    this.ready = new Promise<void>((resolveReady) => {
      this.resolveReady = resolveReady;
    });

    for (const [id, upstreamConfig] of Object.entries(config.upstreams)) {
      const upstream = new Upstream(id, upstreamConfig, config, (changedId) => {
        this.rebuildIndex();
        this.log.info(`tool list changed for "${changedId}" (${this.entries.size} tool(s) total)`);
        this.notifyToolsChanged();
      });
      this.upstreams.push(upstream);
      this.upstreamById.set(id, upstream);
    }

    this.server = new Server(
      { name: config.server.name, version: config.server.version },
      {
        capabilities: { tools: { listChanged: true } },
        instructions: `This server aggregates tools from ${this.upstreams.length} upstream MCP server(s). Every exposed tool name is prefixed with "<upstream>${config.namespaceSeparator}" to avoid collisions.`,
      },
    );

    this.server.setRequestHandler(ListToolsRequestSchema, async () => {
      await this.ready;
      return {
        tools: [...this.entries.values()].map((entry) => ({
          ...entry.tool,
          name: entry.exposedName,
        })),
      };
    });

    this.server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
      await this.ready;
      const { name, arguments: args } = request.params;
      const entry = this.entries.get(name);
      if (!entry) {
        throw new McpError(ErrorCode.InvalidParams, `Unknown tool: ${name}`);
      }
      const upstream = this.upstreamById.get(entry.upstreamId);
      if (!upstream) {
        throw new McpError(ErrorCode.InternalError, `Upstream "${entry.upstreamId}" is unavailable`);
      }

      try {
        return await upstream.callTool(entry.originalName, args, extra.signal);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.log.warn(
          `call to "${entry.originalName}" on upstream "${entry.upstreamId}" failed: ${message}`,
        );
        const result: CallToolResult = {
          isError: true,
          content: [{ type: "text", text: `Upstream "${entry.upstreamId}" failed: ${message}` }],
        };
        return result;
      }
    });
  }

  private exposeName(upstreamId: string, toolName: string, taken: Map<string, ToolEntry>): string {
    const raw = sanitizeToolNamePart(`${upstreamId}${this.config.namespaceSeparator}${toolName}`);
    let candidate = raw.length <= MAX_TOOL_NAME_LENGTH ? raw : withHash(raw);
    if (taken.has(candidate)) {
      candidate = withHash(`${raw}#${upstreamId}#${toolName}`);
    }
    return candidate;
  }

  private rebuildIndex(): void {
    const next = new Map<string, ToolEntry>();
    for (const upstream of this.upstreams) {
      const filter = this.config.upstreams[upstream.id];
      for (const tool of upstream.getTools()) {
        if (!isToolAllowed(tool.name, filter)) continue;
        const exposedName = this.exposeName(upstream.id, tool.name, next);
        next.set(exposedName, {
          exposedName,
          upstreamId: upstream.id,
          originalName: tool.name,
          tool,
        });
      }
    }
    this.entries = next;
  }

  private notifyToolsChanged(): void {
    if (this.closing) return;
    this.server.notification({ method: "notifications/tools/list_changed" }).catch((error) => {
      this.log.debug("could not send tools/list_changed", error);
    });
  }

  async run(transport: Transport): Promise<void> {
    await this.server.connect(transport);
    this.log.info(
      `gateway "${this.config.server.name}" ${this.config.server.version} listening over stdio`,
    );

    await this.connectUpstreams();
    this.rebuildIndex();
    for (const upstream of this.upstreams) {
      const total = upstream.getTools().length;
      const kept = [...this.entries.values()].filter(
        (entry) => entry.upstreamId === upstream.id,
      ).length;
      if (kept !== total) {
        this.log.info(
          `upstream "${upstream.id}": ${kept} of ${total} tool(s) exposed after includeTools/excludeTools`,
        );
      }
    }
    this.log.info(`ready: ${this.entries.size} tool(s) from ${this.connectedCount()} upstream(s)`);
    this.resolveReady();
    this.notifyToolsChanged();
  }

  private async connectUpstreams(): Promise<void> {
    const results = await Promise.allSettled(
      this.upstreams.map(async (upstream) => {
        try {
          await upstream.connect();
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          this.log.error(`failed to connect upstream "${upstream.id}": ${message}`);
          throw error;
        }
      }),
    );
    const failed = results.filter((result) => result.status === "rejected").length;
    if (failed > 0) {
      this.log.warn(`${failed} of ${this.upstreams.length} upstream(s) failed to connect`);
    }
  }

  private connectedCount(): number {
    return this.upstreams.filter((upstream) => upstream.connected).length;
  }

  async close(): Promise<void> {
    if (this.closing) return;
    this.closing = true;
    this.resolveReady();
    await Promise.allSettled(this.upstreams.map((upstream) => upstream.close()));
    try {
      await this.server.close();
    } catch (error) {
      this.log.debug("error while closing gateway server", error);
    }
  }
}
