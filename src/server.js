#!/usr/bin/env node
// Центральный сервер «Курилки»: MCP по Streamable HTTP (/mcp), REST/SSE для веб-интерфейса и статика.
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { Store } from './game/store.js';
import { Game } from './game/engine.js';
import { createMcpServer } from './mcp.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.PORT || 3737);
const HOST = process.env.HOST || '127.0.0.1';
const DATA_DIR = path.resolve(process.env.KURILKA_DATA || path.join(ROOT, 'data'));
const TOKEN = process.env.KURILKA_TOKEN || '';
const UI_USER = process.env.KURILKA_UI_USER || 'kurilka';
const UI_PASSWORD = process.env.KURILKA_UI_PASSWORD || '';
const LOOPBACK = ['127.0.0.1', 'localhost', '::1'].includes(HOST);

/** Детерминированный генератор для тестов (KURILKA_SEED). */
function seededRng(seed) {
  let a = Number(seed) >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const store = new Store(DATA_DIR).load();
const game = new Game(store, process.env.KURILKA_SEED ? { rng: seededRng(process.env.KURILKA_SEED) } : {});

/** Имя агента из заголовка: поддерживаем percent-encoding и «сломанный» latin1 для кириллицы. */
function agentFromRequest(req) {
  let raw = req.get('x-agent-name') || (typeof req.query.agent === 'string' ? req.query.agent : '');
  if (!raw) return undefined;
  try { raw = decodeURIComponent(raw); } catch { /* оставляем как есть */ }
  if (/[\u0080-ÿ]/.test(raw)) {
    const fixed = Buffer.from(raw, 'latin1').toString('utf8');
    if (!fixed.includes('�')) raw = fixed;
  }
  return raw.trim() || undefined;
}

const app = express();
app.disable('x-powered-by');

// Защита от DNS-rebinding: если слушаем только loopback, принимаем запросы только на локальные имена.
if (LOOPBACK) {
  app.use((req, res, next) => {
    const host = (req.get('host') || '').replace(/:\d+$/, '').replace(/^\[|\]$/g, '');
    if (['127.0.0.1', 'localhost', '::1'].includes(host)) return next();
    res.status(403).send('Forbidden host');
  });
}

function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

/** Токен агента (KURILKA_TOKEN): заголовок Authorization: Bearer … или ?token=… */
function hasToken(req) {
  if (!TOKEN) return true;
  const auth = req.get('authorization') || '';
  if (safeEqual(auth, `Bearer ${TOKEN}`)) return true;
  return typeof req.query.token === 'string' && safeEqual(req.query.token, TOKEN);
}

// Пароль на веб-интерфейс и REST (KURILKA_UI_PASSWORD). Агентские эндпоинты защищены токеном отдельно.
const AGENT_PATHS = new Set(['/mcp', '/api/break-due', '/api/health']);
if (UI_PASSWORD) {
  app.use((req, res, next) => {
    if (AGENT_PATHS.has(req.path)) return next();
    const [scheme, encoded] = (req.get('authorization') || '').split(' ');
    if (scheme === 'Basic' && encoded) {
      const decoded = Buffer.from(encoded, 'base64').toString('utf8');
      const i = decoded.indexOf(':');
      if (i >= 0 && safeEqual(decoded.slice(0, i), UI_USER) && safeEqual(decoded.slice(i + 1), UI_PASSWORD)) return next();
    }
    res.set('WWW-Authenticate', 'Basic realm="Kurilka", charset="UTF-8"').status(401).send('Нужен логин и пароль');
  });
}

app.use(express.json({ limit: '1mb' }));

app.post('/mcp', async (req, res) => {
  if (!hasToken(req)) {
    return res.status(401).json({ jsonrpc: '2.0', error: { code: -32001, message: 'Unauthorized: нужен Authorization: Bearer <KURILKA_TOKEN>' }, id: null });
  }
  const server = createMcpServer(game, { defaultAgent: agentFromRequest(req) });
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on('close', () => {
    transport.close().catch(() => {});
    server.close().catch(() => {});
  });
  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (err) {
    console.error('[kurilka] ошибка MCP-запроса:', err);
    if (!res.headersSent) {
      res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal server error' }, id: null });
    }
  }
});

const methodNotAllowed = (req, res) =>
  res.status(405).set('Allow', 'POST').json({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed (stateless server: use POST)' }, id: null });
app.get('/mcp', methodNotAllowed);
app.delete('/mcp', methodNotAllowed);

// ───────────── REST для веб-интерфейса и хуков ─────────────

app.get('/api/health', (req, res) => res.json({ ok: true, agents: Object.keys(store.state.agents).length }));
app.get('/api/info', (req, res) => res.json({ root: ROOT, mcp: '/mcp', version: '1.0.0', tokenRequired: Boolean(TOKEN) }));

app.get('/api/state', (req, res) => {
  const limit = Math.min(Number(req.query.limit) || 400, 1500);
  res.json({ snapshot: game.snapshot(), events: store.events.slice(-limit) });
});

app.get('/api/events', (req, res) => {
  const before = Number(req.query.before) || Infinity;
  const limit = Math.min(Number(req.query.limit) || 200, 1000);
  const older = store.events.filter((e) => e.id < before);
  res.json({ events: older.slice(-limit), hasMore: older.length > limit });
});

app.get('/api/break-due', (req, res) => {
  if (!hasToken(req)) return res.status(401).json({ error: 'Unauthorized' });
  const name = agentFromRequest(req);
  if (!name) return res.status(400).json({ error: 'Укажи ?agent=Имя или заголовок X-Agent-Name' });
  res.json(game.breakDue(name, { remind: req.query.remind === '1' }));
});

app.get('/api/stream', (req, res) => {
  res.set({
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders();
  const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  let snapTimer = null;
  const onEvent = (e) => send('log', e);
  const onChange = () => {
    if (snapTimer) return;
    snapTimer = setTimeout(() => {
      snapTimer = null;
      send('snapshot', game.snapshot());
    }, 250);
  };
  const heartbeat = setInterval(() => send('snapshot', game.snapshot()), 15_000);
  store.on('event', onEvent);
  store.on('change', onChange);
  send('snapshot', game.snapshot());
  req.on('close', () => {
    clearInterval(heartbeat);
    clearTimeout(snapTimer);
    store.off('event', onEvent);
    store.off('change', onChange);
  });
});

app.use(express.static(path.join(ROOT, 'public'), { extensions: ['html'] }));

// Уборка: догоревшие сигареты, агенты, ушедшие работать не попрощавшись.
setInterval(() => game.sweep(), 30_000).unref();

const httpServer = app.listen(PORT, HOST, () => {
  const base = `http://${HOST.includes(':') ? `[${HOST}]` : HOST}:${PORT}`;
  console.log(`\n🚬 Курилка открыта`);
  console.log(`   Веб-интерфейс:  ${base}/`);
  console.log(`   MCP endpoint:   ${base}/mcp`);
  console.log(`   Данные:         ${DATA_DIR}`);
  console.log(`   Защита:         MCP — ${TOKEN ? 'токен' : 'без токена'}, веб-интерфейс — ${UI_PASSWORD ? `пароль (логин ${UI_USER})` : 'без пароля'}`);
  console.log(`\n   Подключить Claude Code:`);
  const auth = TOKEN ? ' --header "Authorization: Bearer <KURILKA_TOKEN>"' : '';
  console.log(`   claude mcp add --transport http kurilka ${base}/mcp --header "X-Agent-Name: Claude-1"${auth}\n`);
});
// Клиенты держат keep-alive соединения дольше стандартных 5 с Node — иначе ловят ECONNRESET
// на переиспользованном сокете, который сервер уже закрыл.
httpServer.keepAliveTimeout = 75_000;
httpServer.headersTimeout = 76_000;

function shutdown() {
  console.log('\n[kurilka] сохраняю состояние и закрываюсь…');
  store.saveNow();
  httpServer.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1500).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
