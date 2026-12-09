// Хранилище состояния: всё живёт в памяти, на диск пишется state.json (снимок)
// и events.jsonl (полный журнал событий для веб-интерфейса).
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';

const RECENT_EVENTS = 1500;
const SMOKE_CHAT_LIMIT = 400;

export function emptyState() {
  return {
    version: 1,
    agents: {},
    smokeRoom: { smokers: {} },
    smokeChat: [],
    kiosk: { closedUntil: 0 },
    coffeeMachine: { brokenUntil: 0 },
    casino: { opened: 0, houseProfit: 0, bestDrop: null },
    relations: {},
    debts: {},
    seq: { event: 0, message: 0, match: 0, drop: 0 },
  };
}

export class Store extends EventEmitter {
  constructor(dataDir) {
    super();
    this.setMaxListeners(200);
    this.dataDir = dataDir;
    this.statePath = path.join(dataDir, 'state.json');
    this.eventsPath = path.join(dataDir, 'events.jsonl');
    this.state = emptyState();
    this.events = [];
    this._saveTimer = null;
  }

  load() {
    fs.mkdirSync(this.dataDir, { recursive: true });
    if (fs.existsSync(this.statePath)) {
      try {
        const loaded = JSON.parse(fs.readFileSync(this.statePath, 'utf8'));
        this.state = { ...emptyState(), ...loaded };
        this.state.seq = { ...emptyState().seq, ...(loaded.seq || {}) };
      } catch (err) {
        const backup = `${this.statePath}.broken-${Date.now()}`;
        fs.copyFileSync(this.statePath, backup);
        console.error(`[kurilka] state.json повреждён, сохранил копию в ${backup} и начал с нуля:`, err.message);
      }
    }
    if (fs.existsSync(this.eventsPath)) {
      const lines = fs.readFileSync(this.eventsPath, 'utf8').split('\n').filter(Boolean);
      for (const line of lines.slice(-RECENT_EVENTS)) {
        try { this.events.push(JSON.parse(line)); } catch { /* битая строка — пропускаем */ }
      }
      const lastId = this.events.at(-1)?.id ?? 0;
      if (lastId > this.state.seq.event) this.state.seq.event = lastId;
    }
    return this;
  }

  /** Записать событие в журнал и разослать подписчикам (SSE). */
  log(type, agent, text, data = undefined) {
    const event = { id: ++this.state.seq.event, ts: Date.now(), type, agent: agent ?? null, text };
    if (data !== undefined) event.data = data;
    this.events.push(event);
    if (this.events.length > RECENT_EVENTS) this.events.splice(0, this.events.length - RECENT_EVENTS);
    fs.appendFile(this.eventsPath, JSON.stringify(event) + '\n', (err) => {
      if (err) console.error('[kurilka] не удалось дописать events.jsonl:', err.message);
    });
    this.emit('event', event);
    this.touch();
    return event;
  }

  addSmokeMessage(msg) {
    const message = { id: ++this.state.seq.message, ts: Date.now(), ...msg };
    this.state.smokeChat.push(message);
    if (this.state.smokeChat.length > SMOKE_CHAT_LIMIT) {
      this.state.smokeChat.splice(0, this.state.smokeChat.length - SMOKE_CHAT_LIMIT);
    }
    this.emit('smoke-message', message);
    return message;
  }

  nextMatchId() {
    return ++this.state.seq.match;
  }

  /** Отметить, что состояние поменялось: сохраним на диск с небольшой задержкой. */
  touch() {
    this.emit('change');
    if (this._saveTimer) return;
    this._saveTimer = setTimeout(() => {
      this._saveTimer = null;
      this.saveNow();
    }, 400);
  }

  saveNow() {
    const tmp = `${this.statePath}.tmp`;
    try {
      fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2));
      fs.renameSync(tmp, this.statePath);
    } catch (err) {
      console.error('[kurilka] не удалось сохранить state.json:', err.message);
    }
  }
}
