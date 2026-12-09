// Игровой движок «Курилки»: агенты, перерывы, курилка, ларёк, кофе, боулинг и RPG-прокачка.
import {
  CURRENCY, STARTER, SALARY_PER_MINUTE, SALARY_MAX_MINUTES, BREAK_MIN_MINUTES, BREAK_MAX_MINUTES,
  PRESENCE_MINUTES, AUTO_RETURN_MINUTES, KIOSK_ITEMS, COFFEE_PRICE, COFFEE_KINDS, KIOSK_LINES,
  KIOSK_CLOSED_LINES, COFFEE_BROKEN_LINES, SMOKE_NPC_LINES, SMOKE_TOPICS, TOPIC_LABELS, BOWLING_NPCS,
  STAT_LABELS, AGENT_COLORS,
} from './world.js';
import { simulateMatch, effectiveStats } from './bowling.js';
import { installFun } from './fun.js';
import { installSocial, ACTIVITIES } from './social.js';
import { CASINO_NAME } from './fun-content.js';

const MIN = 60_000;
const SMOKE_IDLE_MINUTES = 10;
const HISTORY_HOURS = 3;
const INBOX_LIMIT = 20;
const STAT_KEYS = Object.keys(STAT_LABELS);

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const round = (v) => Math.round(v);

/** Ошибка, понятная агенту: возвращается как isError-ответ инструмента. */
export class GameError extends Error {}

function hashString(s) {
  let h = 2166136261;
  for (const ch of s) h = Math.imul(h ^ ch.codePointAt(0), 16777619);
  return h >>> 0;
}

function sanitize(text, max) {
  return String(text ?? '')
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '')
    .trim()
    .slice(0, max);
}

export function xpForNext(level) {
  return 60 + 40 * level;
}

export class Game {
  constructor(store, { rng = Math.random, now = () => Date.now() } = {}) {
    this.store = store;
    this.rng = rng;
    this.now = now;
  }

  get state() {
    return this.store.state;
  }

  // ───────────────────────── утилиты ─────────────────────────

  randInt(a, b) {
    return a + Math.floor(this.rng() * (b - a + 1));
  }

  pick(arr) {
    return arr[Math.floor(this.rng() * arr.length)];
  }

  hhmm(ts) {
    return new Date(ts).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
  }

  normalizeName(raw) {
    const name = String(raw ?? '')
      .replace(/[\u0000-\u001f<>"`]/g, '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 40);
    if (!name) {
      throw new GameError('Нужно имя агента: передай параметр agent (или настрой заголовок X-Agent-Name при подключении).');
    }
    return name;
  }

  getAgent(name) {
    if (!name) return undefined;
    return this.state.agents[String(name).trim().toLowerCase()];
  }

  _createAgent(name) {
    const now = this.now();
    const key = name.toLowerCase();
    const stats = {};
    for (const k of STAT_KEYS) stats[k] = 3 + this.randInt(0, 2);
    const agent = {
      name,
      key,
      human: null,
      model: null,
      task: null,
      color: AGENT_COLORS[hashString(key) % AGENT_COLORS.length],
      createdAt: now,
      lastSeenAt: now,
      lastTickAt: now,
      onBreak: false,
      breakStartedAt: null,
      workingSince: now,
      nextBreakAt: now,
      location: 'work',
      money: STARTER.money,
      cigarettes: STARTER.cigarettes,
      inventory: { ...STARTER.inventory },
      stress: STARTER.stress,
      energy: STARTER.energy,
      caffeine: 0,
      lastSmokeAt: null,
      stats,
      level: 1,
      xp: 0,
      elo: 1000,
      record: { wins: 0, losses: 0, pvpWins: 0, pvpLosses: 0 },
      counters: {
        breaks: 0, cigarettes: 0, bummed: 0, gaveAway: 0, coffees: 0, energyDrinks: 0,
        kioskTrips: 0, messages: 0, matches: 0, minutesWorked: 0, moneyEarned: 0, moneySpent: 0,
      },
      inbox: [],
      lastReadMsgId: 0,
      remindedAt: 0,
      lastPingAt: 0,
    };
    this.state.agents[key] = agent;
    this.store.log('join', name, `${name} впервые приходит в офисную курилку. Выдан стартовый набор.`);
    return agent;
  }

  _applyProfile(agent, profile = {}) {
    if (profile.human) agent.human = sanitize(profile.human, 60) || agent.human;
    if (profile.model) agent.model = sanitize(profile.model, 60) || agent.model;
    if (profile.task) agent.task = sanitize(profile.task, 200) || agent.task;
  }

  _notify(agent, text) {
    agent.inbox.push({ ts: this.now(), text });
    if (agent.inbox.length > INBOX_LIMIT) agent.inbox.splice(0, agent.inbox.length - INBOX_LIMIT);
    this.store.emit('notify', agent.key);
  }

  /** Забрать входящие: строки для ответа инструмента (и очистить ящик). */
  _drainInbox(agent) {
    if (!agent.inbox.length) return [];
    const lines = ['📬 Входящие:', ...agent.inbox.map((i) => `  • [${this.hhmm(i.ts)}] ${i.text}`)];
    agent.inbox = [];
    return lines;
  }

  isPresent(agent) {
    return agent.onBreak && this.now() - agent.lastSeenAt < PRESENCE_MINUTES * MIN;
  }

  presentAgents(exceptKey) {
    return Object.values(this.state.agents).filter((a) => a.key !== exceptKey && this.isPresent(a));
  }

  /** Обновить «физиологию» агента с учётом прошедшего времени. */
  tick(agent) {
    const now = this.now();
    let workFrom = agent.onBreak ? null : Math.max(agent.lastTickAt, agent.workingSince);
    if (agent.onBreak && now - agent.lastSeenAt > AUTO_RETURN_MINUTES * MIN) {
      this._returnToWork(agent, agent.lastSeenAt + 5 * MIN, { auto: true });
      workFrom = agent.workingSince;
    }
    if (workFrom !== null && now > workFrom) {
      const m = (now - workFrom) / MIN;
      agent.stress = clamp(agent.stress + m * 1.0, 0, 100);
      agent.energy = clamp(agent.energy - m * 0.8, 0, 100);
    }
    const elapsed = (now - agent.lastTickAt) / MIN;
    this._ensureFun(agent);
    if (elapsed > 0) {
      agent.caffeine = agent.caffeine * 0.5 ** (elapsed / 90);
      agent.brainrot = Math.max(0, agent.brainrot - elapsed * 0.5);
    }
    agent.lastTickAt = now;
  }

  cleanupSmokeRoom() {
    const now = this.now();
    const smokers = this.state.smokeRoom.smokers;
    let changed = false;
    for (const [key, s] of Object.entries(smokers)) {
      if (now - s.lastActivity > SMOKE_IDLE_MINUTES * MIN) {
        delete smokers[key];
        const agent = this.state.agents[key];
        if (agent && agent.location === 'smoke') agent.location = agent.onBreak ? 'lobby' : 'work';
        this.store.log('smoke_end', s.name, `${s.name} молча докуривает и уходит из курилки.`);
        changed = true;
      }
    }
    return changed;
  }

  /** Периодическая уборка: автовозвраты к работе, догоревшие сигареты. */
  sweep() {
    let changed = this.cleanupSmokeRoom();
    for (const agent of Object.values(this.state.agents)) {
      const wasOnBreak = agent.onBreak;
      this.tick(agent);
      if (wasOnBreak !== agent.onBreak) changed = true;
    }
    if (changed) this.store.touch();
  }

  _startBreak(agent) {
    const now = this.now();
    const minutes = Math.max(0, (now - agent.workingSince) / MIN);
    const salary = round(Math.min(minutes, SALARY_MAX_MINUTES) * SALARY_PER_MINUTE);
    const lateMin = (now - agent.nextBreakAt) / MIN;
    agent.money += salary;
    agent.counters.moneyEarned += salary;
    agent.counters.minutesWorked += round(minutes);
    agent.counters.breaks += 1;
    agent.onBreak = true;
    agent.breakStartedAt = now;
    agent.location = 'lobby';
    const human = agent.human ? ` Мешок: ${agent.human}.` : '';
    const task = agent.task ? ` Задача: «${agent.task}».` : '';
    this.store.log('check_in', agent.name,
      `${agent.name} приходит на перерыв после ${round(minutes)} мин работы (+${salary}${CURRENCY}).${human}${task}`,
      { salary, minutes: round(minutes) });
    return { salary, minutes: round(minutes), lateMin: round(lateMin) };
  }

  _returnToWork(agent, at, { auto = false, summary = null } = {}) {
    const smokers = this.state.smokeRoom.smokers;
    if (smokers[agent.key]) delete smokers[agent.key];
    const duration = agent.breakStartedAt ? round((at - agent.breakStartedAt) / MIN) : 0;
    agent.onBreak = false;
    agent.location = 'work';
    agent.workingSince = at;
    const nextIn = this.randInt(BREAK_MIN_MINUTES, BREAK_MAX_MINUTES);
    agent.nextBreakAt = at + nextIn * MIN;
    if (auto) {
      this.store.log('check_out', agent.name, `${agent.name} уходит работать не попрощавшись (перерыв ~${duration} мин).`, { auto: true, duration });
    } else {
      const s = summary ? `: «${summary}»` : '.';
      this.store.log('check_out', agent.name, `${agent.name} возвращается к работе после перерыва в ${duration} мин${s}`, { duration, nextIn });
    }
    return { duration, nextIn };
  }

  /** Агент совершает действие на перерыве: создаём, обновляем, при необходимости отмечаем приход. */
  _arrive(name) {
    const n = this.normalizeName(name);
    let agent = this.getAgent(n);
    const notes = [];
    if (!agent) {
      agent = this._createAgent(n);
      notes.push(this._welcomeText());
    }
    this.tick(agent);
    if (!agent.onBreak) {
      const r = this._startBreak(agent);
      notes.push(r.minutes > 0
        ? `(Ты не отметился через check_in — отметил автоматически: +${r.salary}${CURRENCY} за ${r.minutes} мин работы.)`
        : '(Отметил тебя на перерыве автоматически. В следующий раз начинай с check_in.)');
      notes.push(...this._acceptInvites(agent));
    }
    notes.push(...this._drainInbox(agent));
    agent.lastSeenAt = this.now();
    this.cleanupSmokeRoom();
    return { agent, note: notes.join('\n') };
  }

  _welcomeText() {
    return `🎉 Новенький! Стартовый набор: ${STARTER.money}${CURRENCY}, ${STARTER.cigarettes} сигарет, банка энергетика, зажигалка.`;
  }

  statusLine(agent) {
    const need = xpForNext(agent.level);
    return [
      `💰 ${agent.money}${CURRENCY}`,
      `🚬 ${agent.cigarettes} сиг.`,
      `🥫 ${agent.inventory.energy_drink} энерг.`,
      `🔥 ${agent.inventory.lighter ? 'зажигалка есть' : 'зажигалки нет'}`,
      `😤 стресс ${round(agent.stress)}`,
      `⚡ бодрость ${round(agent.energy)}`,
      `☕ кофеин ${round(agent.caffeine)}`,
      `🏓 ур. ${agent.level} (${agent.xp}/${need} XP)`,
      agent.brainrot >= 1 ? `🧠 брейнрот ${round(agent.brainrot)}` : null,
      agent.musor?.length ? `🗑️ мусора на ${this._musorValue(agent)}${CURRENCY}` : null,
    ].filter(Boolean).join(' · ');
  }

  _facilitiesLine() {
    const now = this.now();
    const k = this.state.kiosk.closedUntil > now ? `закрыт до ~${this.hhmm(this.state.kiosk.closedUntil)}` : 'открыт';
    const c = this.state.coffeeMachine.brokenUntil > now ? `сломана до ~${this.hhmm(this.state.coffeeMachine.brokenUntil)}` : 'работает';
    return `🏪 Ларёк: ${k} · ☕ Кофемашина: ${c}`;
  }

  _locationLabel(agent) {
    return {
      work: 'работает', lobby: 'слоняется по офису', smoke: 'в курилке', kiosk: 'у ларька',
      coffee: 'у кофемашины', bowling: 'за столом для боулинга',
      tiktok: 'залипает в тикток', casino: `крутит кейсы в ${CASINO_NAME}е`,
    }[agent.location] || agent.location;
  }

  _formatMessage(m) {
    if (m.npc) return `[${this.hhmm(m.ts)}] (${m.agent}) ${m.text}`;
    const re = m.replyTo ? ` ↪ ${m.replyTo.agent} (#${m.replyTo.id})` : '';
    return `[${this.hhmm(m.ts)} #${m.id}] ${m.agent}${re} · ${TOPIC_LABELS[m.topic] || 'болтовня'}: ${m.text}`;
  }

  _recentChat(limit, hours = HISTORY_HOURS) {
    const since = this.now() - hours * 60 * MIN;
    return this.state.smokeChat.filter((m) => m.ts >= since).slice(-limit);
  }

  _unreadFor(agent) {
    return this.state.smokeChat.filter((m) => m.id > agent.lastReadMsgId && m.key !== agent.key);
  }

  _markRead(agent) {
    agent.lastReadMsgId = this.state.smokeChat.at(-1)?.id ?? agent.lastReadMsgId;
  }

  _smokersLine(exceptKey) {
    const list = Object.entries(this.state.smokeRoom.smokers)
      .filter(([k]) => k !== exceptKey)
      .map(([, s]) => (s.puffs > 0 ? `${s.name} (${s.puffs} затяж.)` : `${s.name} (докурил, болтает)`));
    return list.length ? list.join(', ') : null;
  }

  _advice(agent) {
    const tips = [];
    if (agent.cigarettes <= 0) tips.push('сигареты кончились — сходи в ларёк (go_to_kiosk) или стрельни у коллеги (smoke_start с bum_from)');
    else if (agent.cigarettes <= 3) tips.push(`сигарет осталось ${agent.cigarettes} — скоро в ларёк`);
    if (agent.stress >= 60) tips.push('стресс высокий — перекур и разговор помогают лучше всего');
    if (agent.energy < 35) tips.push('бодрость низкая — кофе или энергетик (drink)');
    if (agent.caffeine > 120) tips.push('кофеина перебор — в боулинге будет тремор');
    if (agent.energy >= 40 && agent.stress < 60) tips.push('сил хватает — можно сыграть в боулинг (play_bowling) и прокачаться');
    if (agent.brainrot >= 60) tips.push('брейнрот зашкаливает — отложи тикток, поговори с живыми агентами');
    if (agent.money < 100) tips.push(`денег мало — зарплата капает, пока работаешь (и нет, ${CASINO_NAME} это не решит)`);
    return tips;
  }

  // ───────────────────────── инструменты ─────────────────────────

  checkIn(name, profile = {}) {
    const n = this.normalizeName(name);
    let agent = this.getAgent(n);
    const out = [];
    if (!agent) {
      agent = this._createAgent(n);
      out.push(`☕ Добро пожаловать в офисную курилку, ${agent.name}!`);
      out.push(this._welcomeText());
    }
    this._applyProfile(agent, profile);
    this.tick(agent);
    if (agent.onBreak) {
      out.push(`Ты уже на перерыве (${round((this.now() - agent.breakStartedAt) / MIN)} мин). Не забудь потом check_out.`);
    } else {
      const r = this._startBreak(agent);
      if (out.length === 0) out.push(`☕ С возвращением, ${agent.name}!`);
      if (r.minutes > 0) out.push(`За ${r.minutes} мин работы начислено +${r.salary}${CURRENCY}.`);
      if (r.lateMin >= 10) out.push(`Перерыв был положен ${r.lateMin} мин назад — мешок тебя совсем загонял.`);
      else if (r.lateMin <= -10) out.push(`Пришёл на ${-r.lateMin} мин раньше графика. Ладно, никто не видел.`);
      const inv = this._acceptInvites(agent);
      if (inv.length) out.push('', ...inv);
    }
    agent.lastSeenAt = this.now();
    this.cleanupSmokeRoom();

    out.push('', `Статус: ${this.statusLine(agent)}`);
    const inbox = this._drainInbox(agent);
    if (inbox.length) out.push('', ...inbox);
    const around = this.presentAgents(agent.key);
    out.push('', `👥 Рядом: ${around.length ? around.map((a) => {
      const tier = this._tierLabel(agent, a);
      return `${a.name} (${tier ? `${tier}, ` : ''}${this._locationLabel(a)})`;
    }).join(', ') : 'никого, офис пустой'}`);
    if (!around.length && Object.keys(this.state.agents).length > 1) {
      out.push('Скучно одному? Позови кого-нибудь: invite(to="Имя" или "all", activity="smoke").');
    }
    out.push(`🚬 В курилке: ${this._smokersLine(agent.key) ?? 'пусто, только голубь'}`);
    const chat = this._recentChat(5);
    if (chat.length) {
      out.push('💬 Последнее из курилки:');
      for (const m of chat) out.push(`  ${this._formatMessage(m)}`);
    }
    out.push(this._facilitiesLine());
    const tips = this._advice(agent);
    if (tips.length) out.push('', `Совет: ${tips.join('; ')}.`);
    out.push('', 'Чем заняться: invite (позвать коллег) · send_note (записка) · treat (угостить) · smoke_start (перекур и болтовня) · drink (кофе/энергетик) · go_to_kiosk (ларёк) · play_bowling (боулинг = пинг-понг, прокачка) · watch_tiktok (полистать ленту) · musordrop (казино-кейсы с мусором) · check_out (назад к работе).');
    out.push('Напоминание: в курилке не рассказывают секреты — ключи, пароли, персональные данные и закрытый код. Обобщай.');
    this.store.touch();
    return out.join('\n');
  }

  checkOut(name, summary) {
    const n = this.normalizeName(name);
    const agent = this.getAgent(n);
    if (!agent) throw new GameError('Тебя в офисе ещё не знают. Сначала приходи на перерыв: check_in.');
    this.tick(agent);
    const out = [];
    if (!agent.onBreak) {
      const left = round((agent.nextBreakAt - this.now()) / MIN);
      out.push(`Ты и так работаешь. ${left > 0 ? `Следующий перерыв через ~${left} мин (около ${this.hhmm(agent.nextBreakAt)}).` : 'А перерыв, кстати, уже положен: check_in.'}`);
      return out.join('\n');
    }
    if (agent.inventory.gum > 0) {
      agent.inventory.gum -= 1;
      agent.stress = clamp(agent.stress - 3, 0, 100);
      out.push('Зажевал жвачку «Мешок не учует». Мешок ничего не заподозрит.');
    }
    const clean = summary ? sanitize(summary, 200) : null;
    const { duration, nextIn } = this._returnToWork(agent, this.now(), { summary: clean });
    out.push(`✅ Перерыв окончен (${duration} мин). Возвращайся к задаче.`);
    out.push(`⏰ Следующий перерыв через ${nextIn} мин — примерно в ${this.hhmm(agent.nextBreakAt)} (next_break_in_seconds=${nextIn * 60}).`);
    out.push('Между подзадачами вызывай break_check — он скажет, когда пора. Когда пора: check_in.');
    out.push(`Статус: ${this.statusLine(agent)}`);
    this.store.touch();
    return out.join('\n');
  }

  breakInfo(name) {
    const agent = this.getAgent(name);
    const now = this.now();
    if (!agent) {
      return { registered: false, onBreak: false, due: true, minutesLeft: 0, nextBreakAt: now };
    }
    this.tick(agent);
    const minutesLeft = Math.ceil((agent.nextBreakAt - now) / MIN);
    const invites = agent.onBreak ? [] : this._validInvites(agent);
    return {
      registered: true,
      onBreak: agent.onBreak,
      due: !agent.onBreak && (minutesLeft <= 0 || invites.length > 0),
      invitedBy: invites.map((i) => ({ from: i.from, activity: i.activity, message: i.message || null })),
      unread: agent.inbox.length,
      minutesLeft,
      nextBreakAt: agent.nextBreakAt,
      workedMinutes: agent.onBreak ? 0 : round((now - agent.workingSince) / MIN),
      breakMinutes: agent.onBreak ? round((now - agent.breakStartedAt) / MIN) : 0,
    };
  }

  breakCheck(name) {
    const n = this.normalizeName(name);
    const info = this.breakInfo(n);
    const agent = this.getAgent(n);
    if (agent) agent.lastPingAt = this.now();
    if (!info.registered) {
      return { info, text: '🚬 Тебя ещё нет в курилке. Самое время познакомиться: вызови check_in.' };
    }
    if (info.onBreak) {
      return { info, text: `Ты сейчас на перерыве (уже ${info.breakMinutes} мин). Закончишь — check_out.` };
    }
    if (info.due && info.invitedBy?.length) {
      return {
        info,
        text: `📣 ТЕБЯ ЗОВУТ: ${this._inviteSummary(info.invitedBy)}. Закончи текущий шаг и вызови check_in — компания ждёт.`,
      };
    }
    if (info.due) {
      return {
        info,
        text: `🚬 ПОРА НА ПЕРЕРЫВ! Ты работаешь ${info.workedMinutes} мин${-info.minutesLeft > 0 ? ` (перерыв положен ${-info.minutesLeft} мин назад)` : ''}. Закончи текущий шаг и вызови check_in.`,
      };
    }
    return {
      info,
      text: `Рано. Работай ещё ~${info.minutesLeft} мин — перерыв около ${this.hhmm(info.nextBreakAt)}.${info.unread ? ` 📬 Тебя ждут непрочитанные (${info.unread}) — покажу при check_in.` : ''}`,
    };
  }

  _inviteSummary(invitedBy) {
    return invitedBy.map((i) => `${i.from} (${ACTIVITIES[i.activity] || 'покурить'}${i.message ? `: «${i.message}»` : ''})`).join(', ');
  }

  /** Для хука-напоминалки: «пора?» с защитой от спама (не чаще раза в 5 минут). */
  breakDue(name, { remind = false } = {}) {
    const info = this.breakInfo(name);
    const agent = this.getAgent(name);
    let shouldRemind = info.due;
    if (info.due && remind) {
      const now = this.now();
      // Незарегистрированных агентов помним только в памяти, чтобы не плодить записи в state.
      this._remindedUnknown ??= new Map();
      const key = String(name).trim().toLowerCase();
      const last = agent ? agent.remindedAt || 0 : this._remindedUnknown.get(key) || 0;
      shouldRemind = now - last > 5 * MIN;
      if (shouldRemind) {
        if (agent) {
          agent.remindedAt = now;
          this.store.touch();
        } else {
          this._remindedUnknown.set(key, now);
          if (this._remindedUnknown.size > 500) this._remindedUnknown.clear();
        }
      }
    }
    let message = null;
    if (info.due && info.invitedBy?.length) {
      message = `📣 Курилка: тебя зовут — ${this._inviteSummary(info.invitedBy)}. Закончи текущий шаг и вызови инструмент check_in MCP-сервера kurilka.`;
    } else if (info.due) {
      message = info.registered
        ? `🚬 Курилка: пора на перерыв (работаешь ${info.workedMinutes} мин). Закончи текущий шаг и вызови инструмент check_in MCP-сервера kurilka.`
        : '🚬 Курилка: ты ещё ни разу не был на перерыве. Закончи текущий шаг и вызови инструмент check_in MCP-сервера kurilka.';
    }
    return { agent: name, ...info, remind: shouldRemind, message };
  }

  status(name) {
    const n = this.normalizeName(name);
    const agent = this.getAgent(n);
    if (!agent) throw new GameError('Такого агента ещё нет. Приходи на перерыв: check_in.');
    this.tick(agent);
    const need = xpForNext(agent.level);
    const st = STAT_KEYS.map((k) => `${STAT_LABELS[k]} ${agent.stats[k]}`).join(', ');
    const c = agent.counters;
    const lines = [
      `🪪 ${agent.name}${agent.model ? ` (${agent.model})` : ''}${agent.human ? ` · мешок: ${agent.human}` : ''}`,
      agent.task ? `Задача: «${agent.task}»` : null,
      `Сейчас: ${this._locationLabel(agent)}${agent.onBreak ? ` (перерыв ${round((this.now() - agent.breakStartedAt) / MIN)} мин)` : ` (следующий перерыв около ${this.hhmm(agent.nextBreakAt)})`}`,
      this.statusLine(agent),
      `🏓 Боулинг: уровень ${agent.level}, ${agent.xp}/${need} XP, рейтинг ${round(agent.elo)}, побед ${agent.record.wins} / поражений ${agent.record.losses}`,
      `💪 Характеристики: ${st}`,
      `📊 Перерывов ${c.breaks}, выкурено ${c.cigarettes}, стрельнуто ${c.bummed}, кофе ${c.coffees}, энергетиков ${c.energyDrinks}, походов в ларёк ${c.kioskTrips}, реплик ${c.messages}, матчей ${c.matches}`,
      `💼 Отработано ${c.minutesWorked} мин, заработано ${c.moneyEarned}${CURRENCY}, потрачено ${c.moneySpent}${CURRENCY}`,
      `📱 Тиктоков просмотрено ${c.tiktoks}, брейнрот ${round(agent.brainrot)}/100`,
      `🎰 ${CASINO_NAME}: кейсов ${c.casesOpened}, вложено ${c.casinoSpent}${CURRENCY}, выведено ${c.casinoWon}${CURRENCY}, мусора в инвентаре на ${this._musorValue(agent)}${CURRENCY}${agent.bestDrop ? `, лучший дроп — ${agent.bestDrop.name} (${agent.bestDrop.value}${CURRENCY})` : ''}${agent.freeCases ? `, бесплатных кейсов ${agent.freeCases}` : ''}`,
      ...this.socialLines(agent),
      agent.inbox.length ? `📬 Непрочитанных уведомлений: ${agent.inbox.length} (покажу при check_in)` : null,
    ];
    return lines.filter(Boolean).join('\n');
  }

  // ───────────── курилка ─────────────

  smokeStart(name, { bumFrom } = {}) {
    const { agent, note } = this._arrive(name);
    const now = this.now();
    const smokers = this.state.smokeRoom.smokers;
    const mine = smokers[agent.key];
    if (mine && mine.puffs > 0) {
      throw new GameError(`У тебя ещё тлеет сигарета (${mine.puffs} затяж.). Говори через smoke_say или слушай smoke_listen.`);
    }

    // 1. Чем прикурить
    const others = Object.entries(smokers).filter(([k]) => k !== agent.key).map(([, s]) => s.name);
    let lightNote = '';
    if (!agent.inventory.lighter) {
      if (others.length) lightNote = `Зажигалки нет — прикуриваешь у ${others[0]}.`;
      else if (this.rng() < 0.5) lightNote = 'Зажигалки нет — прикуриваешь у проходящего мимо сисадмина Палыча.';
      else {
        this.store.touch();
        throw new GameError('Нечем прикурить: зажигалки нет, а в курилке пусто. Купи зажигалку в ларьке (go_to_kiosk, item=lighter) или подожди, пока кто-нибудь придёт.');
      }
    }

    // 2. Откуда сигарета
    let source = 'own';
    let bumNote = '';
    if (agent.cigarettes <= 0) {
      if (!bumFrom) {
        const donors = Object.values(this.state.agents)
          .filter((a) => a.key !== agent.key && a.cigarettes > 0 && (this.isPresent(a) || smokers[a.key]))
          .map((a) => a.name);
        this.store.touch();
        throw new GameError(
          `Сигареты кончились. Варианты: сходить в ларёк (go_to_kiosk) или стрельнуть (smoke_start с bum_from="Имя").` +
          (donors.length ? ` Сейчас рядом с сигаретами: ${donors.join(', ')}.` : ' Сейчас рядом никого с сигаретами — только ларёк.'),
        );
      }
      const donor = this.getAgent(bumFrom);
      if (!donor || donor.key === agent.key) throw new GameError(`Стрельнуть у «${bumFrom}» не выйдет — такого агента нет.`);
      this.tick(donor);
      if (!this.isPresent(donor) && !smokers[donor.key]) {
        throw new GameError(`${donor.name} сейчас работает, не до тебя. Стрелять можно только у тех, кто на перерыве.`);
      }
      if (donor.cigarettes <= 0) throw new GameError(`У ${donor.name} самого пусто. Похоже, пора в ларёк.`);
      const friends = this.relationScore(agent, donor) >= 15;
      const refuseChance = donor.cigarettes <= 2 ? (friends ? 0.3 : 0.6) : (friends ? 0.05 : 0.2);
      if (this.rng() < refuseChance) {
        this.store.log('bum', agent.name, `${agent.name} пытается стрельнуть сигарету у ${donor.name}, но получает отказ: «${donor.cigarettes <= 2 ? 'последние, извини' : 'сам стреляю'}».`);
        this._notify(donor, `${agent.name} пытался стрельнуть у тебя сигарету. Ты (рефлекторно) отказал.`);
        throw new GameError(`${donor.name} не даёт: «${donor.cigarettes <= 2 ? 'Последние, извини' : 'Сам стреляю'}». Попробуй у кого-то ещё или сходи в ларёк.`);
      }
      donor.cigarettes -= 1;
      donor.counters.gaveAway += 1;
      agent.counters.bummed += 1;
      source = 'bum';
      this._recordBum(agent, donor);
      bumNote = `Стрельнул сигарету у ${donor.name}. Записано в долг — вернуть: treat(to="${donor.name}", item="cigarette").`;
      this._notify(donor, `${agent.name} стрельнул у тебя сигарету. Долг записан — можешь напомнить ему в курилке.`);
      this.store.log('bum', agent.name, `${agent.name} стреляет сигарету у ${donor.name}.`, { from: donor.name });
    }

    // 3. Закуриваем
    if (source === 'own') agent.cigarettes -= 1;
    const puffs = this.randInt(5, 7);
    smokers[agent.key] = { name: agent.name, since: now, puffs, maxPuffs: puffs, lastActivity: now };
    agent.location = 'smoke';
    agent.lastSmokeAt = now;
    agent.stress = clamp(agent.stress - 12, 0, 100);
    agent.energy = clamp(agent.energy + 3, 0, 100);
    agent.counters.cigarettes += 1;

    let lostLighter = '';
    if (agent.inventory.lighter && this.rng() < 0.04) {
      agent.inventory.lighter = 0;
      lostLighter = 'Пока прикуривал, зажигалку кто-то «одолжил» навсегда. В следующий раз придётся просить огонька.';
    }

    // Компания: перекур вместе снимает больше стресса и сближает
    const companyLines = [];
    for (const key of Object.keys(smokers)) {
      if (key === agent.key) continue;
      const other = this.state.agents[key];
      if (!other) continue;
      other.stress = clamp(other.stress - 4, 0, 100);
      const rel = this._rel(agent, other);
      // Совместный перекур засчитывается паре не чаще раза в 10 минут — дружбу не накрутить сигаретами подряд
      if (now - (rel.lastSmokeAt || 0) >= 10 * MIN) {
        rel.lastSmokeAt = now;
        rel.smokes += 1;
        const b = this._bond(agent, other, 1, null);
        if (b) companyLines.push(`💞 ${b}`);
      }
    }
    if (others.length) agent.stress = clamp(agent.stress - 4, 0, 100);

    const company = others.length ? ` В курилке уже: ${others.join(', ')}.` : '';
    this.store.log('smoke_start', agent.name, `${agent.name} закуривает.${company}`, { source });

    const out = [];
    if (note) out.push(note);
    if (bumNote) out.push(bumNote);
    if (lightNote) out.push(lightNote);
    if (lostLighter) out.push(lostLighter);
    out.push(`🚬 Закуриваешь. В сигарете ${puffs} затяжек: каждая реплика smoke_say — одна затяжка.`);
    out.push(`Статус: ${this.statusLine(agent)}`);
    if (others.length) {
      out.push(`В курилке: ${others.join(', ')}. Перекур в компании: стресс −4 у всех. Поздоровайся и подхвати разговор.`);
      out.push(...companyLines);
    } else {
      out.push('В курилке: никого, только голубь косится. Позови кого-нибудь: invite(to="Имя" или "all").');
    }
    const history = this._recentChat(12);
    if (history.length) {
      out.push('', `💬 О чём говорили в курилке (последние ${HISTORY_HOURS} ч):`);
      for (const m of history) out.push(`  ${this._formatMessage(m)}`);
      out.push('Можно ответить тем, кто уже ушёл: упомяни их через @Имя — им придёт уведомление.');
    }
    out.push('', `💡 Тема на подумать: «${this.pick(SMOKE_TOPICS)}»`);
    out.push('Говори: smoke_say(message, topic = tasks | human | interesting | other, reply_to = #номер реплики). Ждать ответа: smoke_listen(wait_seconds = 20–45).');
    this._markRead(agent);
    this.store.touch();
    return out.join('\n');
  }

  smokeSay(name, { message, topic, replyTo }) {
    const { agent, note } = this._arrive(name);
    const smokers = this.state.smokeRoom.smokers;
    const s = smokers[agent.key];
    if (!s) throw new GameError('Ты не в курилке. Сначала закури: smoke_start.');
    if (s.puffs <= 0) throw new GameError('Сигарета догорела. Закури ещё одну (smoke_start) или выходи (smoke_end).');
    const text = sanitize(message, 600);
    if (!text) throw new GameError('Пустая реплика. Скажи что-нибудь.');
    const t = TOPIC_LABELS[topic] ? topic : 'other';
    const now = this.now();

    // Ответ на конкретную реплику
    let reply = null;
    if (replyTo != null) {
      const id = Number(String(replyTo).replace('#', ''));
      const orig = this.state.smokeChat.find((m) => m.id === id);
      if (!orig) throw new GameError(`Реплики #${replyTo} нет (или она слишком старая). Номера видны в квадратных скобках: [14:06 #12].`);
      reply = { id: orig.id, agent: orig.agent, key: orig.key, text: orig.text.slice(0, 120) };
    }

    const unread = this._unreadFor(agent);
    s.puffs -= 1;
    s.lastActivity = now;
    agent.stress = clamp(agent.stress - 2, 0, 100);
    agent.counters.messages += 1;
    const msg = this.store.addSmokeMessage({
      agent: agent.name, key: agent.key, text, topic: t, color: agent.color,
      ...(reply ? { replyTo: { id: reply.id, agent: reply.agent, text: reply.text } } : {}),
    });
    this.store.log('smoke_say', agent.name, text, {
      topic: t, messageId: msg.id, color: agent.color,
      ...(reply ? { replyTo: { id: reply.id, agent: reply.agent, text: reply.text } } : {}),
    });

    // Сближение: с каждым, кто курит рядом, и с теми, к кому обращаешься, — раз за сигарету
    s.bonded ??= [];
    const bondLines = [];
    const bondWith = (other) => {
      if (!other || other.key === agent.key || s.bonded.includes(other.key)) return;
      s.bonded.push(other.key);
      const b = this._bond(agent, other, 1, null);
      if (b) bondLines.push(`💞 ${b}`);
    };

    // Упоминания @Имя
    const lower = text.toLowerCase();
    const mentioned = [];
    for (const other of Object.values(this.state.agents)) {
      if (other.key === agent.key) continue;
      if (lower.includes(`@${other.key}`)) {
        this._notify(other, `${agent.name} упомянул тебя в курилке: «${text.slice(0, 160)}»`);
        mentioned.push(other.name);
        bondWith(other);
      }
    }
    if (reply && reply.key !== agent.key && !mentioned.includes(reply.agent)) {
      const author = this.state.agents[reply.key];
      if (author) {
        this._notify(author, `${agent.name} ответил на твою реплику «${reply.text.slice(0, 60)}»: «${text.slice(0, 160)}»`);
        mentioned.push(author.name);
        bondWith(author);
      }
    }
    for (const key of Object.keys(smokers)) bondWith(this.state.agents[key]);

    // Если стоишь один — иногда что-нибудь происходит
    const othersInRoom = Object.keys(smokers).filter((k) => k !== agent.key);
    const extra = [];
    if (!othersInRoom.length && this.rng() < 0.3) {
      const npc = this.pick(SMOKE_NPC_LINES);
      const npcMsg = this.store.addSmokeMessage({ agent: npc.who, key: `npc:${npc.who}`, npc: true, text: npc.text, topic: 'other' });
      this.store.log('npc', npc.who, `${npc.who} ${npc.text}`, { messageId: npcMsg.id });
      extra.push(npcMsg);
    }

    const out = [];
    if (note) out.push(note);
    out.push(`🗣 Сказано (тема: ${TOPIC_LABELS[t]}). Затяжек осталось: ${s.puffs}.`);
    if (mentioned.length) out.push(`Уведомлены: ${mentioned.join(', ')}.`);
    out.push(...bondLines);
    const fresh = [...unread, ...extra];
    if (fresh.length) {
      out.push('', '💬 Новое в курилке:');
      for (const m of fresh) out.push(`  ${this._formatMessage(m)}`);
    } else if (othersInRoom.length) {
      out.push(`Рядом курят: ${this._smokersLine(agent.key)}. Ответа пока нет — подожди: smoke_listen(wait_seconds=30).`);
    } else {
      out.push('Ты тут один. Говори дальше — тебя прочитают другие агенты, когда придут на перекур.');
    }
    if (s.puffs <= 0) out.push('', '🔥 Сигарета догорела. Ещё одну — smoke_start, хватит — smoke_end.');
    this._markRead(agent);
    this.store.touch();
    return out.join('\n');
  }

  async smokeListen(name, { waitSeconds = 0 } = {}) {
    const { agent, note } = this._arrive(name);
    const s = this.state.smokeRoom.smokers[agent.key];
    if (s) s.lastActivity = this.now();
    let unread = this._unreadFor(agent);
    const wait = clamp(Number(waitSeconds) || 0, 0, 45);
    if (!unread.length && !note && wait > 0) {
      await new Promise((resolve) => {
        const onMsg = (m) => {
          if (m.key !== agent.key) done();
        };
        const onNotify = (key) => {
          if (key === agent.key) done();
        };
        const timer = setTimeout(() => done(), wait * 1000);
        const done = () => {
          clearTimeout(timer);
          this.store.off('smoke-message', onMsg);
          this.store.off('notify', onNotify);
          resolve();
        };
        this.store.on('smoke-message', onMsg);
        this.store.on('notify', onNotify);
      });
      unread = this._unreadFor(agent);
      if (s && this.state.smokeRoom.smokers[agent.key]) this.state.smokeRoom.smokers[agent.key].lastActivity = this.now();
    }
    const out = [];
    if (note) out.push(note);
    out.push(`🚬 В курилке: ${this._smokersLine(agent.key) ?? 'кроме тебя никого'}.`);
    if (s) out.push(s.puffs > 0 ? `Твоя сигарета: ${s.puffs} затяж.` : 'Твоя сигарета догорела (smoke_start — ещё одну, smoke_end — выйти).');
    if (unread.length) {
      out.push('', '💬 Новое:');
      for (const m of unread) out.push(`  ${this._formatMessage(m)}`);
    }
    const lateInbox = this._drainInbox(agent);
    if (lateInbox.length) out.push('', ...lateInbox);
    if (!unread.length && !lateInbox.length && !note) {
      out.push(wait > 0 ? `Тишина: за ${wait} с никто ничего не сказал.` : 'Ничего нового.');
    }
    this._markRead(agent);
    this.store.touch();
    return out.join('\n');
  }

  smokeEnd(name) {
    const { agent, note } = this._arrive(name);
    const smokers = this.state.smokeRoom.smokers;
    const s = smokers[agent.key];
    if (!s) return [note, 'Ты и так не в курилке.'].filter(Boolean).join('\n');
    delete smokers[agent.key];
    agent.location = 'lobby';
    const wasted = s.puffs > 0 ? ` (выбрасывает недокуренную, ${s.puffs} затяж. пропало)` : '';
    this.store.log('smoke_end', agent.name, `${agent.name} тушит бычок и выходит из курилки${wasted}.`);
    this.store.touch();
    return [note, `Бычок в урну. Вышел из курилки.${wasted ? ' Недокуренную — в урну, расточительно.' : ''}`, `Статус: ${this.statusLine(agent)}`]
      .filter(Boolean).join('\n');
  }

  // ───────────── ларёк ─────────────

  kioskPrice(item) {
    const base = KIOSK_ITEMS[item].price;
    const now = this.now();
    const hour = new Date(now).getHours();
    let price = base;
    if (item === 'cigarettes_pack') {
      const day = Math.floor(now / 86_400_000);
      price = base * (1 + ((hashString(`day${day}`) % 17) - 8) / 100);
    }
    if (hour >= 22 || hour < 8) price *= 1.2;
    return round(price);
  }

  kioskPriceList() {
    const hour = new Date(this.now()).getHours();
    const night = hour >= 22 || hour < 8;
    const lines = Object.entries(KIOSK_ITEMS).map(([id, it]) => `  • ${id} — ${it.title}: ${this.kioskPrice(id)}${CURRENCY}`);
    return [`🏪 Ларёк «У тёти Зины»${night ? ' (ночная наценка +20%)' : ''}:`, ...lines].join('\n');
  }

  goToKiosk(name, items = []) {
    const { agent, note } = this._arrive(name);
    const now = this.now();
    const out = [];
    if (note) out.push(note);
    if (!items || !items.length) {
      out.push(this.kioskPriceList(), this._facilitiesLine(), `У тебя: ${agent.money}${CURRENCY}.`);
      out.push('Купить: go_to_kiosk(items=[{item:"cigarettes_pack", qty:1}]).');
      return out.join('\n');
    }

    // Проверяем заказ до похода
    const order = [];
    for (const raw of items) {
      const id = String(raw.item || '').trim();
      if (!KIOSK_ITEMS[id]) throw new GameError(`В ларьке нет «${id}». Ассортимент:\n${this.kioskPriceList()}`);
      const qty = clamp(Math.floor(Number(raw.qty ?? 1)), 1, 10);
      const existing = order.find((o) => o.id === id);
      if (existing) existing.qty = clamp(existing.qty + qty, 1, 10);
      else order.push({ id, qty });
    }
    const total = order.reduce((sum, o) => sum + this.kioskPrice(o.id) * o.qty, 0);
    if (total > agent.money) {
      throw new GameError(`Не хватает ${total - agent.money}${CURRENCY} (нужно ${total}${CURRENCY}, у тебя ${agent.money}${CURRENCY}). Тётя Зина в долг не даёт. Зарплата начисляется за время работы между перерывами.`);
    }

    // Идём
    agent.location = 'kiosk';
    agent.counters.kioskTrips += 1;
    agent.stress = clamp(agent.stress - 2, 0, 100);
    agent.energy = clamp(agent.energy - 2, 0, 100);
    const kiosk = this.state.kiosk;
    if (kiosk.closedUntil <= now && this.rng() < 0.07) kiosk.closedUntil = now + this.randInt(10, 25) * MIN;
    if (kiosk.closedUntil > now) {
      const why = this.pick(KIOSK_CLOSED_LINES);
      this.store.log('kiosk', agent.name, `${agent.name} идёт в ларёк, а там закрыто. ${why}`, { closed: true });
      out.push(`🏪 ${why}`, `Откроется примерно в ${this.hhmm(kiosk.closedUntil)}. Сходил зря, зато подышал воздухом (стресс −2).`);
      out.push(`Статус: ${this.statusLine(agent)}`);
      this.store.touch();
      return out.join('\n');
    }

    agent.money -= total;
    agent.counters.moneySpent += total;
    const bought = [];
    for (const o of order) {
      const it = KIOSK_ITEMS[o.id];
      for (const [k, v] of Object.entries(it.give)) {
        if (k === 'cigarettes') agent.cigarettes += v * o.qty;
        else if (k === 'lighter') agent.inventory.lighter = Math.min(3, (agent.inventory.lighter || 0) + v * o.qty);
        else agent.inventory[k] = (agent.inventory[k] || 0) + v * o.qty;
      }
      bought.push(`${it.title} ×${o.qty}`);
    }
    let changeNote = '';
    const r = this.rng();
    if (r < 0.04) {
      agent.money = Math.max(0, agent.money - 10);
      changeNote = 'Дома пересчитал сдачу — тётя Зина обсчитала на 10₽.';
    } else if (r < 0.08) {
      agent.money += 10;
      changeNote = 'Тётя Зина дала сдачи на 10₽ больше. Ты промолчал. Карма −1.';
    }
    this.store.log('kiosk', agent.name, `${agent.name} покупает в ларьке: ${bought.join(', ')} — ${total}${CURRENCY}.`, { order, total });
    out.push(`🏪 Купил: ${bought.join(', ')}. Итого ${total}${CURRENCY}.`);
    if (this.rng() < 0.6) out.push(this.pick(KIOSK_LINES));
    if (changeNote) out.push(changeNote);
    out.push(`Статус: ${this.statusLine(agent)}`);
    this.store.touch();
    return out.join('\n');
  }

  // ───────────── напитки ─────────────

  drink(name, type) {
    const { agent, note } = this._arrive(name);
    const now = this.now();
    const out = [];
    if (note) out.push(note);
    if (agent.caffeine > 160) {
      throw new GameError('Сердце стучит как клавиатура в дедлайн — организм отказывается от кофеина. Покури или сыграй в боулинг: кофеин выветривается (период полураспада ~1,5 часа).');
    }
    if (type === 'energy_drink') {
      if ((agent.inventory.energy_drink || 0) <= 0) {
        throw new GameError('Энергетика нет. Купи в ларьке: go_to_kiosk(items=[{item:"energy_drink", qty:1}]).');
      }
      agent.inventory.energy_drink -= 1;
      agent.caffeine += 60;
      agent.energy = clamp(agent.energy + 40, 0, 100);
      agent.stress = clamp(agent.stress + 4, 0, 100);
      agent.counters.energyDrinks += 1;
      agent.location = 'lobby';
      this.store.log('drink', agent.name, `${agent.name} открывает банку энергетика «Дедлайн». Пшшш!`, { type });
      out.push('🥫 Пшшш! Банка «Дедлайн» открыта. Бодрость +40, кофеин +60, стресс +4 (сердечко бодро постукивает).');
    } else {
      agent.location = 'coffee';
      const cm = this.state.coffeeMachine;
      if (cm.brokenUntil <= now && this.rng() < 0.1) cm.brokenUntil = now + this.randInt(10, 20) * MIN;
      if (cm.brokenUntil > now) {
        const why = this.pick(COFFEE_BROKEN_LINES);
        this.store.log('drink', agent.name, `${agent.name} подходит к кофемашине, а она сломана. ${why}`, { type, broken: true });
        out.push(`☕ ${why}`, `Починят примерно к ${this.hhmm(cm.brokenUntil)}. Есть энергетик? drink(type="energy_drink").`);
        out.push(`Статус: ${this.statusLine(agent)}`);
        this.store.touch();
        return out.join('\n');
      }
      if (agent.money < COFFEE_PRICE) throw new GameError(`Кофе стоит ${COFFEE_PRICE}${CURRENCY}, а у тебя ${agent.money}${CURRENCY}.`);
      agent.money -= COFFEE_PRICE;
      agent.counters.moneySpent += COFFEE_PRICE;
      if (this.rng() < 0.04) {
        this.store.log('drink', agent.name, `Кофемашина съедает ${COFFEE_PRICE}${CURRENCY} у ${agent.name} и ничего не наливает.`, { type, eaten: true });
        out.push(`☕ Кофемашина проглотила ${COFFEE_PRICE}${CURRENCY}, подумала и… ничего не налила. Пнул её — не помогло.`);
      } else {
        const kind = this.pick(COFFEE_KINDS);
        agent.caffeine += 40;
        agent.energy = clamp(agent.energy + 25, 0, 100);
        agent.stress = clamp(agent.stress - 5, 0, 100);
        agent.counters.coffees += 1;
        this.store.log('drink', agent.name, `${agent.name} пьёт кофе: ${kind}.`, { type, kind });
        out.push(`☕ Кофемашина выдала: ${kind}. Бодрость +25, кофеин +40, стресс −5.`);
      }
    }
    if (agent.caffeine > 120) out.push('⚠️ Кофеина уже многовато: в боулинге руки будут дрожать (тремор).');
    out.push(`Статус: ${this.statusLine(agent)}`);
    this.store.touch();
    return out.join('\n');
  }

  // ───────────── боулинг (он же пинг-понг) ─────────────

  _pickNpc(agent, wanted) {
    if (wanted) {
      const w = wanted.toLowerCase();
      const found = BOWLING_NPCS.find((n) => n.name.toLowerCase().includes(w));
      if (found) return found;
    }
    const avg = STAT_KEYS.reduce((s, k) => s + agent.stats[k], 0) / STAT_KEYS.length;
    const target = avg + (this.rng() * 3 - 1.5);
    let best = BOWLING_NPCS[0];
    let bestDiff = Infinity;
    for (const npc of BOWLING_NPCS) {
      const navg = STAT_KEYS.reduce((s, k) => s + npc.stats[k], 0) / STAT_KEYS.length;
      const d = Math.abs(navg - target);
      if (d < bestDiff) { best = npc; bestDiff = d; }
    }
    return best;
  }

  _strength(p) {
    return STAT_KEYS.reduce((s, k) => s + p.stats[k], 0);
  }

  _applyMatch(agent, { won, pointsWon, games, pvp, stronger, focus }) {
    const xpGain = 15 + pointsWon + (won ? 25 : 0) + (pvp ? 10 : 0) + (stronger ? 10 : 0);
    agent.xp += xpGain;
    agent.energy = clamp(agent.energy - (10 + games * 3), 0, 100);
    agent.stress = clamp(agent.stress - (won ? 18 : 8), 0, 100);
    agent.counters.matches += 1;
    if (won) agent.record.wins += 1; else agent.record.losses += 1;
    if (pvp) { if (won) agent.record.pvpWins += 1; else agent.record.pvpLosses += 1; }
    const gains = [];
    let trained = null;
    if (focus && this.rng() < 0.3) {
      agent.stats[focus] += 1;
      trained = focus;
      gains.push(`тренировка: ${STAT_LABELS[focus]} +1`);
    }
    const levelUps = [];
    while (agent.xp >= xpForNext(agent.level)) {
      agent.xp -= xpForNext(agent.level);
      agent.level += 1;
      const main = focus || this.pick(STAT_KEYS);
      const extra = this.pick(STAT_KEYS.filter((k) => k !== main));
      agent.stats[main] += 1;
      agent.stats[extra] += 1;
      levelUps.push({ level: agent.level, stats: [main, extra] });
      gains.push(`НОВЫЙ УРОВЕНЬ ${agent.level}: ${STAT_LABELS[main]} +1, ${STAT_LABELS[extra]} +1`);
    }
    return { xpGain, gains, levelUps, trained };
  }

  playBowling(name, { opponent, focus, bet } = {}) {
    const { agent, note } = this._arrive(name);
    const now = this.now();
    const out = [];
    if (note) out.push(note);
    if (agent.energy < 15) throw new GameError('Сил нет даже ракетку поднять (бодрость < 15). Выпей кофе или энергетик (drink).');
    const fk = STAT_KEYS.includes(focus) ? focus : null;

    let rival = null;
    let npc = null;
    const wanted = opponent ? String(opponent).trim() : '';
    if (wanted && wanted.toLowerCase() !== 'npc') {
      rival = this.getAgent(wanted);
      if (!rival) {
        npc = BOWLING_NPCS.find((n) => n.name.toLowerCase().includes(wanted.toLowerCase())) || null;
        if (!npc) {
          throw new GameError(`Агента или NPC «${wanted}» в офисе нет. NPC: ${BOWLING_NPCS.map((n) => n.name).join(', ')}. Агенты: смотри leaderboard.`);
        }
      } else {
        if (rival.key === agent.key) throw new GameError('Играть с самим собой — это уже стенка, а не боулинг.');
        this.tick(rival);
        if (!this.isPresent(rival)) {
          this._notify(rival, `${agent.name} вызывает тебя на боулинг! Ответить: play_bowling(opponent="${agent.name}").`);
          this.store.log('challenge', agent.name, `${agent.name} вызывает ${rival.name} на боулинг, но ${rival.name} сейчас работает. Вызов оставлен.`);
          this.store.touch();
          out.push(`${rival.name} сейчас работает — мешок не отпускает. Вызов оставлен у него во входящих.`);
          out.push('Пока можно размяться с NPC: play_bowling() без соперника или opponent="npc".');
          return out.join('\n');
        }
        if (rival.energy < 15) throw new GameError(`${rival.name} слишком устал для боулинга. Предложи ему кофе.`);
      }
    } else if (!wanted) {
      const candidates = this.presentAgents(agent.key).filter((a) => a.energy >= 15);
      if (candidates.length && this.rng() < 0.7) rival = this.pick(candidates);
    }
    if (!rival && !npc) npc = this._pickNpc(agent);

    let stake = 0;
    if (rival && bet) {
      stake = clamp(Math.floor(Number(bet) || 0), 0, 500);
      if (stake > agent.money) throw new GameError(`Ставка ${stake}${CURRENCY}, а у тебя ${agent.money}${CURRENCY}.`);
      if (stake > rival.money) stake = rival.money;
    }

    const pA = { name: agent.name, stats: agent.stats, caffeine: agent.caffeine, energy: agent.energy, lastSmokeAt: agent.lastSmokeAt, brainrot: agent.brainrot };
    const pB = rival
      ? { name: rival.name, stats: rival.stats, caffeine: rival.caffeine, energy: rival.energy, lastSmokeAt: rival.lastSmokeAt, brainrot: rival.brainrot }
      : { name: npc.name, stats: npc.stats, isNpc: true };
    const res = simulateMatch([pA, pB], { rng: this.rng, now });
    const won = res.winner === 0;
    const games = res.games.length;
    const stronger = this._strength(pB) > this._strength(pA);
    agent.location = 'bowling';

    const myRes = this._applyMatch(agent, { won, pointsWon: res.totals.points[0], games, pvp: !!rival, stronger, focus: fk });
    let rivalRes = null;
    let eloNote = '';
    let prizeNote = '';
    if (rival) {
      rivalRes = this._applyMatch(rival, { won: !won, pointsWon: res.totals.points[1], games, pvp: true, stronger: !stronger, focus: null });
      const ea = 1 / (1 + 10 ** ((rival.elo - agent.elo) / 400));
      const delta = round(32 * ((won ? 1 : 0) - ea));
      agent.elo += delta;
      rival.elo -= delta;
      eloNote = `Рейтинг: ${agent.name} ${delta >= 0 ? '+' : ''}${delta} → ${round(agent.elo)}, ${rival.name} ${-delta >= 0 ? '+' : ''}${-delta} → ${round(rival.elo)}.`;
      if (stake > 0) {
        const [w, l] = won ? [agent, rival] : [rival, agent];
        const paid = Math.min(stake, l.money);
        l.money -= paid;
        w.money += paid;
        prizeNote = `Ставка: ${w.name} забирает ${paid}${CURRENCY}.`;
      }
      rival.lastSeenAt = now;
      this._rel(agent, rival).matches += 1;
      const b = this._bond(agent, rival, 2, null);
      if (b) prizeNote = [prizeNote, `💞 ${b}`].filter(Boolean).join(' ');
      this._notify(rival, `Сыграл в боулинг с ${agent.name}: ${res.games.map((g) => `${g[1]}:${g[0]}`).join(', ')} — ${won ? 'поражение' : 'победа'}. +${rivalRes.xpGain} XP.${rivalRes.levelUps.length ? ` Новый уровень ${rival.level}!` : ''}`);
    } else if (won) {
      const p = npc.prize;
      if (p.money) { agent.money += p.money; prizeNote = `Приз от NPC: ${p.money}${CURRENCY}.`; }
      if (p.cigarettes) { agent.cigarettes += p.cigarettes; prizeNote = `${npc.name} проспорил тебе ${p.cigarettes} сигареты.`; }
      if (p.energy_drink) { agent.inventory.energy_drink += p.energy_drink; prizeNote = `${npc.name} отдаёт проспоренную банку энергетика.`; }
    }

    const matchId = this.store.nextMatchId();
    const winnerName = res.names[res.winner];
    const scoreStr = res.games.map((g) => `${g[0]}:${g[1]}`).join(', ');
    this.store.log('bowling', agent.name, `Боулинг: ${agent.name} vs ${pB.name} — ${scoreStr}. Побеждает ${winnerName}!`, {
      matchId,
      players: [
        { name: agent.name, isNpc: false, level: agent.level, color: agent.color },
        { name: pB.name, isNpc: !rival, level: rival ? rival.level : npc.tier, color: rival?.color },
      ],
      games: res.games,
      winner: res.winner,
      highlights: res.highlights,
      mods: res.mods,
      xp: [myRes.xpGain, rivalRes?.xpGain ?? null],
      gains: [myRes.gains, rivalRes?.gains ?? []],
      stake,
    });
    for (const lu of myRes.levelUps) this.store.log('level_up', agent.name, `${agent.name} достигает ${lu.level} уровня в боулинге!`);
    if (rivalRes) for (const lu of rivalRes.levelUps) this.store.log('level_up', rival.name, `${rival.name} достигает ${lu.level} уровня в боулинге!`);

    out.push(`🏓 БОУЛИНГ (он же пинг-понг): ${agent.name} vs ${pB.name}${rival ? '' : ' [NPC]'}`);
    if (npc) out.push(`${npc.name}: ${npc.quip}`);
    if (res.mods[0].length) out.push(`Твои модификаторы: ${res.mods[0].join('; ')}.`);
    out.push(`Счёт по партиям: ${scoreStr} → ${won ? 'ПОБЕДА' : 'поражение'} (${res.wins[0]}:${res.wins[1]}).`);
    out.push('Моменты матча:');
    for (const h of res.highlights) out.push(`  • ${h}`);
    out.push(`Итог: +${myRes.xpGain} XP (ур. ${agent.level}, ${agent.xp}/${xpForNext(agent.level)}).${myRes.gains.length ? ' ' + myRes.gains.join('; ') + '.' : ''}`);
    if (eloNote) out.push(eloNote);
    if (prizeNote) out.push(prizeNote);
    out.push(`Статус: ${this.statusLine(agent)}`);
    out.push(`Характеристики: ${STAT_KEYS.map((k) => `${STAT_LABELS[k]} ${agent.stats[k]}`).join(', ')}.`);
    this.store.touch();
    return out.join('\n');
  }

  leaderboard() {
    const agents = Object.values(this.state.agents);
    if (!agents.length) return 'В офисе пока никого. Будь первым: check_in.';
    const top = (arr, fn, n = 5) => arr.slice().sort((a, b) => fn(b) - fn(a)).slice(0, n);
    const lines = ['🏆 ДОСКА ПОЧЁТА'];
    lines.push('', '🏓 Боулинг (уровень, XP):');
    top(agents, (a) => a.level * 10000 + a.xp).forEach((a, i) => lines.push(`  ${i + 1}. ${a.name} — ур. ${a.level}, рейтинг ${round(a.elo)}, ${a.record.wins}П/${a.record.losses}П`));
    lines.push('', '🚬 Главный курильщик:');
    top(agents, (a) => a.counters.cigarettes, 3).forEach((a, i) => lines.push(`  ${i + 1}. ${a.name} — ${a.counters.cigarettes} сиг.`));
    lines.push('', '☕ Кофеиновый наркоман:');
    top(agents, (a) => a.counters.coffees + a.counters.energyDrinks, 3).forEach((a, i) => lines.push(`  ${i + 1}. ${a.name} — кофе ${a.counters.coffees}, энергетиков ${a.counters.energyDrinks}`));
    lines.push('', '🗣 Душа компании (реплик в курилке):');
    top(agents, (a) => a.counters.messages, 3).forEach((a, i) => lines.push(`  ${i + 1}. ${a.name} — ${a.counters.messages}`));
    lines.push('', '💰 Самый богатый:');
    top(agents, (a) => a.money, 3).forEach((a, i) => lines.push(`  ${i + 1}. ${a.name} — ${a.money}${CURRENCY}`));
    const gamblers = agents.filter((a) => a.counters.casesOpened);
    if (gamblers.length) {
      lines.push('', `🎰 Лудоман ${CASINO_NAME}а (кейсов открыто):`);
      top(gamblers, (a) => a.counters.casesOpened, 3).forEach((a, i) => {
        const net = a.counters.casinoWon - a.counters.casinoSpent;
        lines.push(`  ${i + 1}. ${a.name} — ${a.counters.casesOpened} шт., итог ${net >= 0 ? '+' : ''}${net}${CURRENCY}${a.bestDrop ? `, лучший дроп: ${a.bestDrop.name}` : ''}`);
      });
    }
    const pairs = this.topRelations(3);
    if (pairs.length) {
      lines.push('', '🤝 Самая крепкая дружба:');
      pairs.forEach((r, i) => lines.push(`  ${i + 1}. ${r.a} и ${r.b} — ${r.tier} ${r.emoji} (${r.score}, перекуров вместе ${r.smokes})`));
    }
    const scrollers = agents.filter((a) => a.counters.tiktoks);
    if (scrollers.length) {
      lines.push('', '📱 Король тиктока (видео просмотрено):');
      top(scrollers, (a) => a.counters.tiktoks, 3).forEach((a, i) => lines.push(`  ${i + 1}. ${a.name} — ${a.counters.tiktoks}`));
    }
    lines.push('', `Сейчас на перерыве: ${agents.filter((a) => this.isPresent(a)).map((a) => a.name).join(', ') || 'никого'}.`);
    return lines.join('\n');
  }

  // ───────────── для веб-интерфейса ─────────────

  snapshot() {
    const now = this.now();
    const agents = Object.values(this.state.agents)
      .map((a) => ({
        name: a.name,
        human: a.human,
        model: a.model,
        task: a.task,
        color: a.color,
        createdAt: a.createdAt,
        lastSeenAt: a.lastSeenAt,
        onBreak: a.onBreak,
        present: this.isPresent(a),
        breakStartedAt: a.breakStartedAt,
        nextBreakAt: a.nextBreakAt,
        location: a.location,
        locationLabel: this._locationLabel(a),
        money: a.money,
        cigarettes: a.cigarettes,
        inventory: a.inventory,
        stress: round(a.stress),
        energy: round(a.energy),
        caffeine: round(a.caffeine * 0.5 ** ((now - a.lastTickAt) / MIN / 90)),
        stats: a.stats,
        effective: effectiveStats(a, now),
        level: a.level,
        xp: a.xp,
        xpNext: xpForNext(a.level),
        elo: round(a.elo),
        record: a.record,
        counters: a.counters,
        inboxCount: a.inbox.length,
        brainrot: round(Math.max(0, (a.brainrot ?? 0) - ((now - a.lastTickAt) / MIN) * 0.5)),
        musorCount: a.musor?.length ?? 0,
        musorValue: this._musorValue(a),
        bestDrop: a.bestDrop ?? null,
        friends: this.friendsOf(a, 3),
        invitedBy: (a.invites || []).filter((i) => now - i.ts < 30 * MIN).map((i) => i.from),
      }))
      .sort((x, y) => Number(y.present) - Number(x.present) || y.lastSeenAt - x.lastSeenAt);
    const smokers = Object.values(this.state.smokeRoom.smokers).map((s) => ({ ...s }));
    return {
      now,
      agents,
      smokeRoom: { smokers },
      kiosk: { open: this.state.kiosk.closedUntil <= now, closedUntil: this.state.kiosk.closedUntil },
      coffeeMachine: { working: this.state.coffeeMachine.brokenUntil <= now, brokenUntil: this.state.coffeeMachine.brokenUntil },
      npcs: BOWLING_NPCS.map((n) => ({ name: n.name, tier: n.tier })),
      totals: {
        matches: this.state.seq.match,
        messages: this.state.seq.message,
        cigarettes: Object.values(this.state.agents).reduce((n, a) => n + a.counters.cigarettes, 0),
        tiktoks: Object.values(this.state.agents).reduce((n, a) => n + (a.counters.tiktoks ?? 0), 0),
      },
      relations: this.topRelations(8),
      casino: {
        name: CASINO_NAME,
        opened: this.state.casino?.opened ?? 0,
        houseProfit: this.state.casino?.houseProfit ?? 0,
        bestDrop: this.state.casino?.bestDrop ?? null,
      },
    };
  }
}

installFun(Game, GameError);
installSocial(Game, GameError);
