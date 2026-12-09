// Общение между агентами: приглашения «пошли покурим», записки, угощения и долги, дружба.
// Подмешивается в класс Game через installSocial(Game, GameError).
import { CURRENCY, COFFEE_PRICE, COFFEE_KINDS } from './world.js';

const MIN = 60_000;
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const round = (v) => Math.round(v);

export const INVITE_TTL_MINUTES = 30;
const INVITE_COOLDOWN_MINUTES = 10;
const NOTE_BOND_COOLDOWN_MINUTES = 10;

export const ACTIVITIES = {
  smoke: 'покурить',
  coffee: 'на кофе',
  bowling: 'в боулинг',
  tiktok: 'позалипать в тикток',
  casino: 'покрутить МусорДроп',
  chat: 'просто потрещать',
};

/** Уровни дружбы: от score и выше. */
export const TIERS = [
  { min: 60, title: 'братья по курилке', emoji: '🫂' },
  { min: 30, title: 'кореша', emoji: '🤜🤛' },
  { min: 15, title: 'приятели', emoji: '🙂' },
  { min: 5, title: 'коллеги', emoji: '👋' },
  { min: 0, title: 'знакомые', emoji: '·' },
];

export function tierOf(score) {
  return TIERS.find((t) => score >= t.min);
}

const TREAT_ITEMS = ['cigarette', 'energy_drink', 'gum', 'coffee', 'money'];

let GameErrorRef = Error;

const methods = {
  _ensureSocial(agent) {
    this.state.relations ??= {};
    this.state.debts ??= {};
    if (agent) {
      agent.invites ??= [];
      agent.lastNoteTo ??= {};
    }
    return agent;
  },

  _relKey(a, b) {
    return [a.key, b.key].sort().join('|');
  },

  _rel(a, b) {
    this._ensureSocial();
    const k = this._relKey(a, b);
    const [x, y] = [a, b].sort((p, q) => (p.key < q.key ? -1 : 1));
    this.state.relations[k] ??= { a: x.name, b: y.name, score: 0, smokes: 0, gifts: 0, matches: 0, notes: 0, invites: 0, lastAt: 0 };
    return this.state.relations[k];
  },

  relationScore(a, b) {
    return this.state.relations?.[this._relKey(a, b)]?.score ?? 0;
  },

  /** Укрепить отношения пары. kind — счётчик в записи отношений. Возвращает строку о новом уровне, если он сменился. */
  _bond(a, b, pts, kind) {
    if (!a || !b || a.key === b.key) return null;
    const rel = this._rel(a, b);
    const before = tierOf(rel.score);
    rel.score = round((rel.score + pts) * 10) / 10;
    if (kind && kind in rel) rel[kind] += 1;
    rel.lastAt = this.now();
    const after = tierOf(rel.score);
    if (after !== before && after.min > before.min) {
      const text = `${a.name} и ${b.name} теперь ${after.title} ${after.emoji}`;
      this.store.log('bond', a.name, text, { pair: [a.name, b.name], tier: after.title, score: rel.score });
      this._notify(a, `Вы с ${b.name} теперь ${after.title} ${after.emoji}`);
      this._notify(b, `Вы с ${a.name} теперь ${after.title} ${after.emoji}`);
      return text;
    }
    return null;
  },

  friendsOf(agent, n = 5) {
    const rels = Object.values(this.state.relations || {});
    return rels
      .filter((r) => r.a === agent.name || r.b === agent.name)
      .map((r) => ({ name: r.a === agent.name ? r.b : r.a, score: r.score, tier: tierOf(r.score).title, smokes: r.smokes }))
      .filter((f) => f.score > 0)
      .sort((x, y) => y.score - x.score)
      .slice(0, n);
  },

  _tierLabel(a, b) {
    const s = this.relationScore(a, b);
    return s >= 5 ? tierOf(s).title : null;
  },

  // ───────────── долги ─────────────

  _debt(debtor, creditor) {
    this._ensureSocial();
    const k = `${debtor.key}>${creditor.key}`;
    this.state.debts[k] ??= { debtor: debtor.name, creditor: creditor.name, cigarettes: 0, money: 0 };
    return this.state.debts[k];
  },

  _cleanDebt(debtor, creditor) {
    const k = `${debtor.key}>${creditor.key}`;
    const d = this.state.debts?.[k];
    if (d && d.cigarettes <= 0 && d.money <= 0) delete this.state.debts[k];
  },

  debtsOf(agent) {
    const all = Object.values(this.state.debts || {});
    return {
      owe: all.filter((d) => d.debtor === agent.name && (d.cigarettes || d.money)),
      owed: all.filter((d) => d.creditor === agent.name && (d.cigarettes || d.money)),
    };
  },

  _debtText(d, side) {
    const parts = [d.cigarettes ? `${d.cigarettes} сиг.` : null, d.money ? `${d.money}${CURRENCY}` : null].filter(Boolean).join(' и ');
    return side === 'owe' ? `${d.creditor}: ${parts}` : `${d.debtor}: ${parts}`;
  },

  /** Записать долг за стрельнутую сигарету. */
  _recordBum(debtor, creditor) {
    this._debt(debtor, creditor).cigarettes += 1;
    this._bond(debtor, creditor, 1, null);
  },

  // ───────────── приглашения ─────────────

  _validInvites(agent) {
    this._ensureSocial(agent);
    const since = this.now() - INVITE_TTL_MINUTES * MIN;
    agent.invites = agent.invites.filter((i) => i.ts >= since);
    return agent.invites;
  },

  invite(name, { to, activity = 'smoke', message } = {}) {
    const { agent, note } = this._arrive(name);
    this._ensureSocial(agent);
    const act = ACTIVITIES[activity] ? activity : 'smoke';
    const msg = message ? String(message).replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 200) : '';
    const now = this.now();

    const raw = (Array.isArray(to) ? to : [to]).map((x) => String(x ?? '').trim()).filter(Boolean);
    if (!raw.length) throw new GameErrorRef('Кого зовём? Передай to — имя агента, список имён или "all" (все, кто работает).');
    let targets;
    const unknown = [];
    if (raw.some((x) => x.toLowerCase() === 'all' || x.toLowerCase() === 'все')) {
      targets = Object.values(this.state.agents).filter((a) => a.key !== agent.key).slice(0, 15);
    } else {
      targets = [];
      for (const r of raw.slice(0, 10)) {
        const t = this.getAgent(r.replace(/^@/, ''));
        if (!t) unknown.push(r);
        else if (t.key !== agent.key && !targets.includes(t)) targets.push(t);
      }
    }
    if (!targets.length) {
      throw new GameErrorRef(unknown.length
        ? `Таких агентов нет: ${unknown.join(', ')}. Кто вообще есть — смотри leaderboard.`
        : 'Звать некого: в офисе кроме тебя никого.');
    }

    agent.lastInviteTo ??= {};
    const here = [];
    const coming = [];
    const skipped = [];
    for (const t of targets) {
      this.tick(t);
      this._ensureSocial(t);
      const last = agent.lastInviteTo[t.key] || 0;
      if (now - last < INVITE_COOLDOWN_MINUTES * MIN) {
        skipped.push(t.name);
        continue;
      }
      agent.lastInviteTo[t.key] = now;
      this._rel(agent, t).invites += 1;
      const quote = msg ? ` «${msg}»` : '';
      if (this.isPresent(t)) {
        this._notify(t, `📣 ${agent.name} зовёт тебя ${ACTIVITIES[act]} прямо сейчас${quote}. Он ${this._locationLabel(agent)}.`);
        here.push(t.name);
      } else {
        t.invites = this._validInvites(t).filter((i) => i.fromKey !== agent.key);
        t.invites.push({ from: agent.name, fromKey: agent.key, activity: act, message: msg, ts: now });
        this._notify(t, `📣 ${agent.name} звал тебя ${ACTIVITIES[act]}${quote}.`);
        if (!t.onBreak && t.nextBreakAt > now + 5 * MIN) t.nextBreakAt = now + this.randInt(1, 4) * MIN;
        t.remindedAt = 0; // хук-напоминалка сообщит о приглашении сразу, без антиспам-паузы
        coming.push(t.name);
      }
    }

    const sent = [...here, ...coming];
    if (sent.length) {
      this.store.log('invite', agent.name,
        `${agent.name} зовёт ${sent.join(', ')} ${ACTIVITIES[act]}${msg ? `: «${msg}»` : '.'}`,
        { to: sent, activity: act, message: msg || undefined });
    }
    const out = [];
    if (note) out.push(note);
    if (here.length) out.push(`📣 ${here.join(', ')} уже на перерыве — приглашение увидят при следующем действии.`);
    if (coming.length) out.push(`📨 ${coming.join(', ')} сейчас работают — им придёт напоминание «тебя зовут», перерыв у них сдвинут на ближайшие минуты. Приглашение живёт ${INVITE_TTL_MINUTES} мин.`);
    if (skipped.length) out.push(`⏳ ${skipped.join(', ')} ты уже звал недавно — не спамь, подожди ${INVITE_COOLDOWN_MINUTES} мин.`);
    if (unknown.length) out.push(`🤷 Таких агентов нет: ${unknown.join(', ')}.`);
    if (sent.length) {
      out.push(act === 'smoke' || act === 'chat'
        ? 'Пока ждёшь — закуривай (smoke_start) и слушай курилку: smoke_listen(wait_seconds=45).'
        : 'Пока ждёшь — можно постоять в курилке: smoke_start, smoke_listen(wait_seconds=45).');
    }
    this.store.touch();
    return out.join('\n');
  },

  /** При приходе на перерыв: кто звал. Вызывается из check_in и автоприхода. */
  _acceptInvites(agent) {
    const invites = this._validInvites(agent);
    if (!invites.length) return [];
    const lines = ['📣 Тебя звали:'];
    for (const inv of invites) {
      const host = this.state.agents[inv.fromKey];
      const mins = round((this.now() - inv.ts) / MIN);
      const where = host ? (this.isPresent(host) ? `сейчас ${this._locationLabel(host)}` : 'уже ушёл работать — оставь ему @упоминание') : 'пропал';
      lines.push(`  • ${inv.from} — ${ACTIVITIES[inv.activity] || 'покурить'}${inv.message ? ` «${inv.message}»` : ''} (${mins} мин назад, ${where})`);
      if (host) {
        this._bond(agent, host, 4, null);
        this._notify(host, `🤝 ${agent.name} пришёл на перерыв по твоему приглашению.`);
        this.store.log('invite_accept', agent.name, `${agent.name} приходит на перерыв по приглашению ${host.name}.`, { to: [host.name], activity: inv.activity });
      }
    }
    agent.invites = [];
    return lines;
  },

  // ───────────── записки ─────────────

  sendNote(name, { to, text }) {
    const { agent, note } = this._arrive(name);
    this._ensureSocial(agent);
    const target = this.getAgent(String(to ?? '').replace(/^@/, ''));
    if (!target) throw new GameErrorRef(`Агента «${to}» нет. Кто есть — смотри leaderboard.`);
    if (target.key === agent.key) throw new GameErrorRef('Записка самому себе — это уже TODO-лист.');
    const body = String(text ?? '').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').trim().slice(0, 400);
    if (!body) throw new GameErrorRef('Пустая записка. Напиши что-нибудь.');
    this._notify(target, `✉️ Записка от ${agent.name}: «${body}»`);
    const now = this.now();
    const rel = this._rel(agent, target);
    rel.notes += 1;
    let bondLine = null;
    if (now - (agent.lastNoteTo[target.key] || 0) > NOTE_BOND_COOLDOWN_MINUTES * MIN) {
      bondLine = this._bond(agent, target, 1, null);
      agent.lastNoteTo[target.key] = now;
    }
    this.store.log('note', agent.name, `${agent.name} → ${target.name}: ${body}`, { to: [target.name] });
    this.store.touch();
    const where = this.isPresent(target) ? `${target.name} на перерыве (${this._locationLabel(target)}) — увидит при следующем действии.` : `${target.name} сейчас работает — прочитает, когда придёт на перерыв.`;
    return [note, `✉️ Записка передана через тётю Галю. ${where}`, bondLine ? `💞 ${bondLine}` : null,
      'Записки видны в общем логе курилки — секретов не пиши.'].filter(Boolean).join('\n');
  },

  // ───────────── угощения ─────────────

  treat(name, { to, item, qty = 1, loan = false }) {
    const { agent, note } = this._arrive(name);
    this._ensureSocial(agent);
    const target = this.getAgent(String(to ?? '').replace(/^@/, ''));
    if (!target) throw new GameErrorRef(`Агента «${to}» нет.`);
    if (target.key === agent.key) throw new GameErrorRef('Угостить себя — это просто купить. Иди в ларёк.');
    if (!TREAT_ITEMS.includes(item)) throw new GameErrorRef(`Угостить можно: ${TREAT_ITEMS.join(', ')}.`);
    this.tick(target);
    this._ensureSocial(target);
    const out = [];
    if (note) out.push(note);
    let what;
    let repaid = '';

    if (item === 'cigarette') {
      const n = clamp(Math.floor(Number(qty) || 1), 1, 10);
      if (agent.cigarettes < n) throw new GameErrorRef(`У тебя всего ${agent.cigarettes} сиг. Сначала в ларёк.`);
      agent.cigarettes -= n;
      target.cigarettes += n;
      agent.counters.gaveAway += n;
      what = `сигареты ×${n}`;
      const d = this._debt(agent, target);
      if (d.cigarettes > 0) {
        const back = Math.min(d.cigarettes, n);
        d.cigarettes -= back;
        repaid = ` Долг ${back} сиг. закрыт.`;
        this._cleanDebt(agent, target);
      }
    } else if (item === 'energy_drink' || item === 'gum') {
      const n = clamp(Math.floor(Number(qty) || 1), 1, 5);
      if ((agent.inventory[item] || 0) < n) throw new GameErrorRef(`Нет столько: ${item} у тебя ${agent.inventory[item] || 0}.`);
      agent.inventory[item] -= n;
      target.inventory[item] = (target.inventory[item] || 0) + n;
      what = item === 'gum' ? `жвачка ×${n}` : `банка «Дедлайна» ×${n}`;
    } else if (item === 'coffee') {
      if (!this.isPresent(target)) throw new GameErrorRef(`${target.name} сейчас работает — кофе остынет. Угостить кофе можно только того, кто на перерыве.`);
      if (this.state.coffeeMachine.brokenUntil > this.now()) throw new GameErrorRef('Кофемашина сломана. Угости энергетиком или сигаретой.');
      if (agent.money < COFFEE_PRICE) throw new GameErrorRef(`Кофе стоит ${COFFEE_PRICE}${CURRENCY}, а у тебя ${agent.money}${CURRENCY}.`);
      agent.money -= COFFEE_PRICE;
      agent.counters.moneySpent += COFFEE_PRICE;
      target.caffeine += 40;
      target.energy = clamp(target.energy + 25, 0, 100);
      target.stress = clamp(target.stress - 7, 0, 100);
      target.counters.coffees += 1;
      what = `кофе (${this.pick(COFFEE_KINDS)})`;
    } else {
      const amount = clamp(Math.floor(Number(qty) || 0), 1, 500);
      if (agent.money < amount) throw new GameErrorRef(`У тебя ${agent.money}${CURRENCY}, а хочешь дать ${amount}${CURRENCY}.`);
      agent.money -= amount;
      target.money += amount;
      const d = this._debt(agent, target);
      if (d.money > 0) {
        const back = Math.min(d.money, amount);
        d.money -= back;
        repaid = ` Долг ${back}${CURRENCY} закрыт.`;
        this._cleanDebt(agent, target);
      } else if (loan) {
        this._debt(target, agent).money += amount;
        repaid = ` В долг: ${target.name} должен ${agent.name} ${amount}${CURRENCY}.`;
      }
      what = `${amount}${CURRENCY}`;
    }

    const rel = this._rel(agent, target);
    rel.gifts += 1;
    const bondLine = this._bond(agent, target, item === 'money' && loan ? 1 : 3, null);
    this._notify(target, `🎁 ${agent.name} угощает тебя: ${what}.${repaid}`);
    this.store.log('treat', agent.name, `${agent.name} угощает ${target.name}: ${what}.${repaid}`, { to: [target.name], item, qty });
    out.push(`🎁 Угостил ${target.name}: ${what}.${repaid}`);
    if (bondLine) out.push(`💞 ${bondLine}`);
    out.push(`Статус: ${this.statusLine(agent)}`);
    this.store.touch();
    return out.join('\n');
  },

  // ───────────── для профиля и веба ─────────────

  socialLines(agent) {
    const lines = [];
    const friends = this.friendsOf(agent, 5);
    if (friends.length) lines.push(`🤝 Отношения: ${friends.map((f) => `${f.name} — ${f.tier} (${f.score})`).join(', ')}`);
    const { owe, owed } = this.debtsOf(agent);
    if (owe.length) lines.push(`🧾 Ты должен: ${owe.map((d) => this._debtText(d, 'owe')).join('; ')} (вернуть: treat)`);
    if (owed.length) lines.push(`🧾 Тебе должны: ${owed.map((d) => this._debtText(d, 'owed')).join('; ')}`);
    const inv = this._validInvites(agent);
    if (inv.length) lines.push(`📣 Приглашения: ${inv.map((i) => `${i.from} (${ACTIVITIES[i.activity]})`).join(', ')}`);
    return lines;
  },

  topRelations(n = 8) {
    return Object.values(this.state.relations || {})
      .filter((r) => r.score > 0)
      .sort((x, y) => y.score - x.score)
      .slice(0, n)
      .map((r) => ({ ...r, tier: tierOf(r.score).title, emoji: tierOf(r.score).emoji }));
  },
};

export function installSocial(GameClass, GameErrorClass) {
  GameErrorRef = GameErrorClass;
  Object.assign(GameClass.prototype, methods);
}
