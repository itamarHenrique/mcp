# hubmcp

Um agregador de MCP (Model Context Protocol). Ele se conecta a vários servidores MCP upstream — processos locais `stdio` ou endpoints remotos Streamable HTTP — e expõe todas as tools deles através de um único servidor MCP via `stdio`.

Cada tool recebe um namespace no formato `<upstream>__<tool>`, então o cliente (opencode, Claude Desktop, Cursor, …) precisa de uma única entrada MCP para usar vários servidores.

## Funcionalidades

- **Upstreams stdio e HTTP** — sobe servidores locais com `command`/`args`/`env`/`cwd` ou conecta em remotos com `url`/`headers`.
- **Tools com namespace** — expostas como `<upstream><separador><tool>` (separador padrão `__`). Os nomes são sanitizados para `[a-zA-Z0-9_-]`; nomes com mais de 64 caracteres são truncados com sufixo de hash, e colisões são resolvidas do mesmo jeito.
- **Filtro de tools por upstream** — `includeTools` / `excludeTools` (nomes exatos ou padrões com `*`) controlam quais tools entram no contexto do modelo; `excludeTools` vence em caso de conflito.
- **Mudanças na lista de tools** — o `notifications/tools/list_changed` de um upstream é reagregado e repassado ao cliente downstream.
- **Isolamento de falhas** — um upstream que falha ao conectar é logado e ignorado; o gateway continua funcionando com os demais.
- **Timeouts e cancelamento** — timeouts configuráveis de conexão e de chamada; cancelamentos feitos pelo cliente downstream são propagados para a chamada no upstream.
- **Tratamento de erros** — nome de tool desconhecido retorna `InvalidParams` (JSON-RPC); falhas dentro de uma tool do upstream voltam como resultado com `isError: true`.
- **Flag `enabled` por upstream** — dá para deixar entradas alternativas no mesmo arquivo de config e ligá-las/desligá-las.
- **Expansão de variáveis de ambiente** — qualquer string da config pode referenciar `${VAR}` ou `${VAR:-default}`.
- **Compatível com Windows** — comandos `npx`/`npm`/`.cmd`/`.bat` são embrulhados automaticamente em `cmd /d /s /c`.
- **Log seguro** — os logs vão apenas para `stderr` (`stdout` é reservado ao protocolo MCP).

## Como funciona

```
Cliente MCP (opencode, …)
        │  stdio (JSON-RPC)
        ▼
   hubmcp ── stdio ──▶ upstream "figma"  (figma-developer-mcp, PAT)
     │      │
     │      ├── stdio ──▶ upstream "notion" (mcp-remote, OAuth)
     │      └── http  ──▶ qualquer servidor MCP Streamable HTTP
     ▼
 tools: figma__get_figma_data, notion__notion-search, …
```

Quando o cliente chama `tools/list`, o gateway aguarda as conexões com os upstreams terminarem e devolve a lista de tools mesclada e com namespace. O `tools/call` é despachado para o upstream dono da tool, usando o nome original (sem namespace).

## Estrutura do projeto

```
src/index.ts      entrypoint: argumentos de CLI, sinais, transporte stdio
src/config.ts     carregamento/validação da config (zod), expansão de env, shims do Windows
src/upstream.ts   wrapper do cliente MCP upstream (connect, listTools, callTool)
src/gateway.ts    agregação, namespacing, despacho de tools, relay de list_changed
src/log.ts        logger para stderr
scripts/smoke.mjs       smoke test: upstream stdio + upstream quebrado
scripts/smoke-http.mjs  smoke test: upstream HTTP + upstream desabilitado
```

## Requisitos

- Node.js >= 18 (desenvolvido em Node 24, Windows)

## Início rápido

```sh
npm install
npm run build
cp hubmcp.config.example.json hubmcp.config.json   # depois edite
npm run smoke        # opcional: teste ponta a ponta com @modelcontextprotocol/server-everything
npm run smoke:http   # opcional: testa o caminho de upstream HTTP
```

Registre o gateway no seu cliente MCP. Exemplo no `opencode.json`:

```json
{
  "mcp": {
    "hubmcp": {
      "type": "local",
      "command": [
        "node", "C:/caminho/para/mcp/dist/index.js",
        "--config", "C:/caminho/para/mcp/hubmcp.config.json"
      ],
      "enabled": true
    }
  }
}
```

Para usar outro arquivo de config, passe `--config <caminho>` (ou `-c`), ou defina `HUBMCP_CONFIG`.

## Configuração

`hubmcp.config.json` (por padrão também é lido de `./hubmcp.config.json`):

```json
{
  "server": { "name": "hubmcp", "version": "0.1.0" },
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

| Campo | Padrão | Descrição |
| --- | --- | --- |
| `server.name` / `server.version` | `hubmcp` / `0.1.0` | Identidade que o gateway informa aos clientes e aos upstreams |
| `namespaceSeparator` | `__` | Texto entre o id do upstream e o nome da tool (1–8 caracteres) |
| `callTimeoutMs` | `60000` | Timeout do `tools/call` contra um upstream |
| `connectTimeoutMs` | `30000` | Timeout para inicializar a conexão com um upstream |
| `upstreams.<id>` | — | O id do upstream deve casar com `[a-zA-Z0-9_-]+`; ele vira o prefixo das tools |

Campos de um upstream:

- `enabled` (padrão `true`) — upstreams desabilitados são ignorados, e suas referências de env / tokens nem são avaliados.
- `type: "stdio"` — `command` (obrigatório), `args` (padrão `[]`), `env` (padrão `{}`), `cwd` (caminhos relativos são resolvidos a partir do diretório do arquivo de config).
- `type: "http"` — `url` (obrigatório), `headers` (padrão `{}`).
- `includeTools` / `excludeTools` (opcional) — listas de nomes de tools do upstream (sem o prefixo `<upstream>__`) ou padrões com `*` (ex.: `list_postgres_*`). Se `includeTools` existir, só entram as tools que casarem com algum padrão; em seguida `excludeTools` remove as que casarem. Serve para reduzir o contexto enviado ao modelo.

Strings podem usar `${VAR}` ou `${VAR:-default}`; variável ausente sem default é erro de config.

## Config embutida

O `hubmcp.config.json` deste repositório já vem com vários upstreams configurados (alguns desabilitados como alternativa). `hubmcp.config.example.json` traz os mesmos modelos com caminhos/placeholders genéricos.

Os três upstreams mais barulhentos vêm com `includeTools` para economizar contexto: `vercel` (47 de 331 tools), `neon` (63 de 147) e `notion` (31 de 66) — com todos os upstreams ativos, isso derruba de 665 para 262 tools expostas ao modelo. Para liberar mais, acrescente nomes/padrões (ex.: `"list_flags*"`) ao `includeTools` do upstream, ou remova o campo para expor tudo. O log de startup informa quantas tools foram expostas após os filtros.

### Upstreams locais (nenhuma conta necessária)

- **`filesystem`** — servidor de referência `@modelcontextprotocol/server-filesystem`, restrito à pasta `C:\Users\itamarpereira\Documents\projetos` (18 tools: `filesystem__read_file`, `filesystem__list_directory`, etc.). Troque o caminho nos `args` para mudar o que ele pode acessar.
- **`sequential-thinking`** — `@modelcontextprotocol/server-sequential-thinking` (1 tool: `sequential-thinking__sequentialthinking`).
- **`fetch`** — `mcp-server-fetch` (Python, via `uvx`; 1 tool: `fetch__fetch`). Requer o `uv` instalado.
- **`mongodb`** — `mongodb-mcp-server` oficial (31 tools). A connection string é opcional: `MDB_MCP_CONNECTION_STRING: "${MONGODB_URI:-}"`. Sem `MONGODB_URI`, o server sobe e expõe a tool `mongodb__connect` para o agente conectar numa URI na hora. Para apontar para um banco fixo, defina `MONGODB_URI` no ambiente.
- **`obsidian`** — `obsidian-mcp@2` (12 tools: `obsidian__obsidian_list_vaults`, `obsidian__obsidian_read_note`, `obsidian__obsidian_create_note`, …). Acessa o vault direto pelo disco (não precisa do Obsidian aberto nem de plugin); o vault configurado é `C:\Users\itamarpereira\Documents` (id `notes`). Troque o valor de `--vault id=caminho` para mudar.
- **`playwright`** — `@playwright/mcp` oficial da Microsoft (25 tools: `playwright__browser_navigate`, `playwright__browser_snapshot`, `playwright__browser_click`, …). Usa o Chrome instalado; abre uma janela de browser durante o uso e gera artefatos em `.playwright-mcp/` (ignorado no git).

### Upstreams com OAuth (via `mcp-remote`)

Nesses casos o `mcp-remote` faz o OAuth no browser na primeira vez e cacheia o token em `~/.mcp-auth`. Para autorizar antes, rode `npx -y mcp-remote <url>` uma vez.

- **`notion`** — `https://mcp.notion.com/mcp` (66 tools: `notion__notion-search`, `notion__notion-fetch`, `notion__notion-create-pages`, …). `notion-token` (desabilitado) é a alternativa por header para workspaces Business/Enterprise: um MCP token do portal de desenvolvedor do Notion enviado como `Authorization: Bearer ${NOTION_MCP_TOKEN}`.
- **`neon`** — `https://mcp.neon.tech/mcp` (147 tools). Dá para restringir pela URL, ex.: `?readonly=true`, `?projectId=<id>`, `?category=querying&category=schema`. `neon-token` (desabilitado) usa `Authorization: Bearer ${NEON_API_KEY}`.
- **`vercel`** — `https://mcp.vercel.com` (331 tools: `vercel__search_vercel_documentation`, projetos, deployments, analytics).
- **`atlassian`** — `https://mcp.atlassian.com/v2/mcp` (Jira/Confluence/Compass…). Vem **desabilitado** na config deste repositório; para ativar, autorize uma vez com `npx -y mcp-remote https://mcp.atlassian.com/v2/mcp` e mude `"enabled": true`.

### Busca e scraping (chaves de API)

Todos leem a chave de uma variável de ambiente (vazia por padrão, então não quebram a config):

| Upstream | Pacote | Variável | Observação |
| --- | --- | --- | --- |
| `brave-search` | `@brave/brave-search-mcp-server` | `BRAVE_API_KEY` | Sem a chave o server **não inicia** (upstream ignorado com log de erro). Tem plano gratuito. |
| `exa` | `exa-mcp-server` | `EXA_API_KEY` | 2 tools (busca web `exa__web_search_exa` e busca de contexto de código); precisa da chave para as chamadas. |
| `tavily` | `tavily-mcp` | `TAVILY_API_KEY` | 5 tools; sem chave roda em "keyless mode" (search/extract funcionam, o resto avisa). |
| `firecrawl` | `firecrawl-mcp` | `FIRECRAWL_API_KEY` | 26 tools (scrape, crawl, map, search, extract…). |

Defina as chaves com `setx <VAR> "..."` (e reinicie o cliente MCP).

### `figma` — [figma-developer-mcp](https://www.npmjs.com/package/figma-developer-mcp) (Personal Access Token)

```json
"figma": {
  "type": "stdio",
  "command": "npx",
  "args": ["-y", "figma-developer-mcp", "--stdio"],
  "env": { "FIGMA_API_KEY": "${FIGMA_API_KEY:-}" }
}
```

Crie um token em Figma → Settings → Security → Personal access tokens (pelo menos **File content: Read-only**) e defina `FIGMA_API_KEY` no seu ambiente. As tools aparecem como `figma__get_figma_data` e `figma__download_figma_images`.

Observações:

- O servidor remoto oficial do Figma (`https://mcp.figma.com/mcp`) só autoriza clientes do catálogo dele, então não dá para usá-lo através do gateway (o registro dinâmico de cliente OAuth é rejeitado). Use o servidor baseado em PAT, ou uma entrada MCP remota nativa no seu cliente.
- `figma-desktop` (desabilitado) aponta para o servidor MCP oficial do Figma Desktop em `http://127.0.0.1:3845/mcp`; exige o app Figma desktop com o desktop MCP server habilitado e um seat Dev/Full em plano pago.

## Scripts

| Comando | O que faz |
| --- | --- |
| `npm run build` | Compila o TypeScript para `dist/` |
| `npm run typecheck` | Checa os tipos sem emitir arquivos |
| `npm start` | Roda o gateway compilado (aceita `--config` após `--`) |
| `npm run dev` | Roda `src/index.ts` direto com tsx |
| `npm run smoke` | Teste ponta a ponta: um upstream stdio (server-everything), um upstream quebrado de propósito, chamada de tool, tool desconhecida, relay de `list_changed` |
| `npm run smoke:http` | Teste do upstream HTTP contra o transporte Streamable HTTP do server-everything, mais um upstream desabilitado que precisa ser ignorado |

Os dois smoke tests exigem `npm run build` antes e usam a devDependency `@modelcontextprotocol/server-everything`.

## Variáveis de ambiente

- `HUBMCP_CONFIG` — caminho padrão do arquivo de config.
- `HUBMCP_LOG` — `debug`, `info` (padrão), `warn`, `error` ou `silent`.

## Limitações

- Agrega somente **tools** — resources, prompts, sampling, roots e elicitation dos upstreams não são encaminhados.
- O transporte downstream é apenas `stdio`.
- Sem reconexão automática: um upstream que falhou ao conectar fica indisponível até o gateway reiniciar.
