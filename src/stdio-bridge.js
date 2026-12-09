#!/usr/bin/env node
// Мост stdio → HTTP: для клиентов, которые умеют только stdio-серверы (например, Claude Desktop).
// Все агенты всё равно попадают в одну общую курилку — центральный сервер (npm start).
//
//   KURILKA_URL   адрес MCP endpoint (по умолчанию http://127.0.0.1:3737/mcp)
//   KURILKA_AGENT имя агента по умолчанию (тогда параметр agent можно не передавать)
//   KURILKA_TOKEN токен, если сервер запущен с KURILKA_TOKEN
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  ListToolsRequestSchema, CallToolRequestSchema, ListPromptsRequestSchema, GetPromptRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';

const url = new URL(process.env.KURILKA_URL || 'http://127.0.0.1:3737/mcp');
const headers = {};
if (process.env.KURILKA_AGENT) headers['X-Agent-Name'] = encodeURIComponent(process.env.KURILKA_AGENT);
if (process.env.KURILKA_TOKEN) headers.Authorization = `Bearer ${process.env.KURILKA_TOKEN}`;

const client = new Client({ name: 'kurilka-stdio-bridge', version: '1.0.0' });
try {
  await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers } }));
} catch (err) {
  console.error(`[kurilka-bridge] Не могу подключиться к ${url}: ${err.message}. Запущен ли сервер (npm start)?`);
  process.exit(1);
}

const server = new Server(
  { name: 'kurilka', version: '1.0.0' },
  { capabilities: { tools: {}, prompts: {} }, instructions: client.getInstructions() },
);
server.setRequestHandler(ListToolsRequestSchema, (req) => client.listTools(req.params));
server.setRequestHandler(CallToolRequestSchema, (req) => client.callTool(req.params, undefined, { timeout: 120_000 }));
server.setRequestHandler(ListPromptsRequestSchema, (req) => client.listPrompts(req.params));
server.setRequestHandler(GetPromptRequestSchema, (req) => client.getPrompt(req.params));
await server.connect(new StdioServerTransport());
