# mcp-gateway

An MCP (Model Context Protocol) aggregator. It connects to several upstream MCP servers — local `stdio` processes or remote Streamable HTTP endpoints — and exposes all of their tools through a single MCP server over `stdio`.

Each tool is namespaced as `<upstream>__<tool>`, so a client (opencode, Claude Desktop, Cursor, …) only needs one MCP entry to use many servers.

## Features

- **stdio and HTTP upstreams** — spawn local servers with `command`/`args`/`env`/`cwd`, or connect to remote ones with `url`/`headers`.
- **Namespaced tools** — exposed as `<upstream><separator><tool>` (default separator `__`). Names are sanitized to `[a-zA-Z0-9_-]`; names longer than 64 chars are truncated with a hash suffix, and collisions are resolved the same way.
- **Tool list changes** — upstream `notifications/tools/list_changed` is re-aggregated and forwarded to the downstream client.
- **Failure isolation** — an upstream that fails to connect is logged and skipped; the gateway keeps working with the rest.
- **Timeouts and cancellation** — configurable connect/call timeouts; downstream request cancellations propagate to the upstream call.
- **Error handling** — unknown tool names return JSON-RPC `InvalidParams`; failures inside an upstream tool call come back as an `isError: true` result.
- **Per-upstream `enabled` flag** — keep alternative entries in the same config file and turn them on or off.
- **Environment expansion** — any string in the config can reference `${VAR}` or `${VAR:-default}`.
- **Windows-friendly** — `npx`/`npm`/`.cmd`/`.bat` commands are automatically wrapped in `cmd /d /s /c`.
- **Safe logging** — logs go to `stderr` only (`stdout` is reserved for the MCP protocol).

## How it works

```
MCP client (opencode, …)
        │  stdio (JSON-RPC)
        ▼
   mcp-gateway ── stdio ──▶ upstream "figma"  (figma-developer-mcp, PAT)
     │      │
     │      ├── stdio ──▶ upstream "notion" (mcp-remote, OAuth)
     │      └── http  ──▶ any Streamable HTTP MCP server
     ▼
 tools: figma__get_figma_data, notion__notion-search, …
```

When the client calls `tools/list`, the gateway waits for the upstream connections to finish and returns the merged, namespaced tool list. `tools/call` is dispatched to the upstream that owns the tool, with the original (un-namespaced) tool name.

## Project structure

```
src/index.ts      entrypoint: CLI args, signal handling, stdio transport
src/config.ts     config loading/validation (zod), env expansion, Windows shims
src/upstream.ts   upstream MCP client wrapper (connect, listTools, callTool)
src/gateway.ts    aggregation, namespacing, tool dispatch, list_changed relay
src/log.ts        stderr logger
scripts/smoke.mjs       smoke test: stdio upstream + broken upstream
scripts/smoke-http.mjs  smoke test: HTTP upstream + disabled upstream
```

## Requirements

- Node.js >= 18 (developed on Node 24, Windows)

## Quick start

```sh
npm install
npm run build
cp mcp-gateway.config.example.json mcp-gateway.config.json   # then edit it
npm run smoke        # optional: end-to-end check with @modelcontextprotocol/server-everything
npm run smoke:http   # optional: checks the HTTP upstream path
```

Register the gateway in your MCP client. Example for `opencode.json`:

```json
{
  "mcp": {
    "gateway": {
      "type": "local",
      "command": ["node", "C:/path/to/mcp/dist/index.js"],
      "enabled": true
    }
  }
}
```

Pass a different config file with `--config <path>` (or `-c`), or set `MCP_GATEWAY_CONFIG`.

## Configuration

`mcp-gateway.config.json` (also `./mcp-gateway.config.json` by default):

```json
{
  "server": { "name": "mcp-gateway", "version": "0.1.0" },
  "namespaceSeparator": "__",
  "callTimeoutMs": 60000,
  "connectTimeoutMs": 30000,
  "upstreams": {
    "memory": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-memory"]
    },
    "notes": {
      "type": "http",
      "url": "https://example.com/mcp",
      "headers": { "Authorization": "Bearer ${NOTES_TOKEN}" }
    }
  }
}
```

| Field | Default | Description |
| --- | --- | --- |
| `server.name` / `server.version` | `mcp-gateway` / `0.1.0` | Identity the gateway reports to clients and upstreams |
| `namespaceSeparator` | `__` | String between upstream id and tool name (1–8 chars) |
| `callTimeoutMs` | `60000` | Timeout for `tools/call` against an upstream |
| `connectTimeoutMs` | `30000` | Timeout for initializing an upstream connection |
| `upstreams.<id>` | — | Upstream id must match `[a-zA-Z0-9_-]+`; it becomes the tool prefix |

Upstream fields:

- `enabled` (default `true`) — disabled upstreams are ignored, and their env references / tokens are not evaluated.
- `type: "stdio"` — `command` (required), `args` (default `[]`), `env` (default `{}`), `cwd` (relative paths are resolved against the config file's directory).
- `type: "http"` — `url` (required), `headers` (default `{}`).

Strings may use `${VAR}` or `${VAR:-default}`; a missing variable without a default is a config error.

## Bundled config

`mcp-gateway.config.json` in this repository is a working example with two upstreams:

### `figma` — [figma-developer-mcp](https://www.npmjs.com/package/figma-developer-mcp) (Personal Access Token)

```json
"figma": {
  "type": "stdio",
  "command": "npx",
  "args": ["-y", "figma-developer-mcp", "--stdio"],
  "env": { "FIGMA_API_KEY": "${FIGMA_API_KEY:-}" }
}
```

Create a token in Figma → Settings → Security → Personal access tokens (at least **File content: Read-only**), then set `FIGMA_API_KEY` in your environment. Tools are exposed as `figma__get_figma_data` and `figma__download_figma_images`.

Notes:

- Figma's official remote server (`https://mcp.figma.com/mcp`) only authorizes clients from its catalog, so it cannot be used through the gateway (OAuth dynamic client registration is rejected). Use the PAT-based server instead, or a native remote MCP entry in your client.
- `figma-desktop` (disabled) points to the official Figma Desktop MCP server at `http://127.0.0.1:3845/mcp`; it requires the Figma desktop app with the desktop MCP server enabled and a Dev/Full seat on a paid plan.

### `notion` — official Notion MCP through `mcp-remote` (OAuth)

```json
"notion": {
  "type": "stdio",
  "command": "npx",
  "args": ["-y", "mcp-remote", "https://mcp.notion.com/mcp"]
}
```

Authorize once by running `npx -y mcp-remote https://mcp.notion.com/mcp` and completing the browser flow; the token is cached in `~/.mcp-auth`. Tools are exposed as `notion__notion-search`, `notion__notion-fetch`, `notion__notion-create-pages`, `notion__notion-query-data-sources`, and others.

`notion-token` (disabled) is the header-based alternative for Business/Enterprise workspaces: an MCP token from the Notion developer portal sent as `Authorization: Bearer ${NOTION_MCP_TOKEN}`.

## Scripts

| Command | What it does |
| --- | --- |
| `npm run build` | Compile TypeScript to `dist/` |
| `npm run typecheck` | Type-check without emitting |
| `npm start` | Run the built gateway (`--config` accepted after `--`) |
| `npm run dev` | Run `src/index.ts` directly with tsx |
| `npm run smoke` | End-to-end test: one stdio upstream (server-everything), one intentionally broken upstream, tool call, unknown tool, `list_changed` relay |
| `npm run smoke:http` | HTTP upstream test against server-everything's Streamable HTTP transport, plus a disabled upstream that must be skipped |

Both smoke tests require `npm run build` first and use the devDependency `@modelcontextprotocol/server-everything`.

## Environment variables

- `MCP_GATEWAY_CONFIG` — default config file path.
- `MCP_GATEWAY_LOG` — `debug`, `info` (default), `warn`, `error`, or `silent`.

## Limitations

- Aggregates **tools** only — upstream resources, prompts, sampling, roots and elicitation are not proxied.
- The downstream transport is `stdio` only.
- No automatic reconnect: an upstream that fails to connect stays unavailable until the gateway restarts.
