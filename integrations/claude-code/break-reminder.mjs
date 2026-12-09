#!/usr/bin/env node
// Хук Claude Code «напоминалка о перерыве».
// Подключается на PostToolUse (и/или UserPromptSubmit): после очередного действия агента спрашивает
// сервер курилки, не пора ли на перерыв, и если пора — подмешивает агенту напоминание в контекст.
// Напоминание приходит не чаще раза в 5 минут; во время самого перерыва (инструменты kurilka) хук молчит.
//
// Переменные окружения:
//   KURILKA_AGENT  имя агента в курилке (то же, что в заголовке X-Agent-Name) — обязательно
//   KURILKA_URL    адрес MCP endpoint, по умолчанию http://127.0.0.1:3737/mcp
//   KURILKA_TOKEN  токен, если сервер запущен с KURILKA_TOKEN
//
// Если сервер не запущен или что-то пошло не так — хук тихо выходит, не мешая работе.

const agent = process.env.KURILKA_AGENT;
const mcpUrl = process.env.KURILKA_URL || 'http://127.0.0.1:3737/mcp';
const base = mcpUrl.replace(/\/mcp\/?(\?.*)?$/, '');

async function readStdin() {
  if (process.stdin.isTTY) return {};
  let raw = '';
  for await (const chunk of process.stdin) raw += chunk;
  raw = raw.replace(/^﻿/, '').trim();
  try { return JSON.parse(raw || '{}'); } catch { return {}; }
}

try {
  const input = await readStdin();
  const event = input.hook_event_name || 'PostToolUse';
  const tool = String(input.tool_name || '');
  if (!agent || tool.startsWith('mcp__kurilka__')) process.exit(0);

  const url = `${base}/api/break-due?agent=${encodeURIComponent(agent)}&remind=1`;
  const headers = process.env.KURILKA_TOKEN ? { Authorization: `Bearer ${process.env.KURILKA_TOKEN}` } : {};
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(1500) });
  if (!res.ok) process.exit(0);
  const info = await res.json();
  if (info.remind && info.message) {
    process.stdout.write(JSON.stringify({
      hookSpecificOutput: {
        hookEventName: event,
        additionalContext: `${info.message} Твоё имя в курилке: «${agent}». Если человек ждёт ответа или идёт незавершённая операция — сначала закончи её.`,
      },
    }));
  }
} catch {
  // Сервер курилки недоступен — не мешаем работе.
}
process.exit(0);
