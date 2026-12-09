// Развлечения на перерыве: лента тиктоков и казино «МусорДроп».
// Подмешиваются в класс Game через installFun(Game).
import { CURRENCY } from './world.js';
import {
  TIKTOK_AUTHORS, TIKTOK_SOUNDS, TIKTOK_VIDEOS, TIKTOK_CAT_LABELS, TIKTOK_COMMENTS, TIKTOK_PROMO_CODES,
  CASINO_NAME, CASES, RARITIES, CASINO_RTP, SELL_FEE, UPGRADE_EDGE, UPGRADE_MULTS, MUSOR_SLOTS, MUSOR_ITEMS,
  WEARS, CASINO_LINES,
} from './fun-content.js';

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const round = (v) => Math.round(v);

const RARITY_BY_ID = Object.fromEntries(RARITIES.map((r) => [r.id, r]));
const RARITY_ICON = { consumer: '⬜', industrial: '🟦', milspec: '🔷', restricted: '🟪', classified: '💗', covert: '🟥', gold: '⭐' };
// Средний множитель редкостей: им нормируем стоимость, чтобы матожидание дропа было CASINO_RTP от цены кейса.
const RAW_EV = RARITIES.reduce((s, r) => s + (r.weight / 100) * ((r.mult[0] + r.mult[1]) / 2), 0);
const VALUE_SCALE = CASINO_RTP / RAW_EV;

export const BRAINROT_BOWLING_THRESHOLD = 50;

function formatLikes(n) {
  if (n >= 1e6) return `${(n / 1e6).toFixed(1).replace('.', ',')}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1).replace('.', ',')}K`;
  return String(n);
}

function weighted(rng, list) {
  const total = list.reduce((s, x) => s + x.weight, 0);
  let r = rng() * total;
  for (const x of list) {
    r -= x.weight;
    if (r < 0) return x;
  }
  return list.at(-1);
}

const methods = {
  /** Досоздать поля развлечений у агентов, заведённых до их появления. */
  _ensureFun(agent) {
    agent.brainrot ??= 0;
    agent.musor ??= [];
    agent.freeCases ??= 0;
    agent.usedPromos ??= [];
    agent.bestDrop ??= null;
    const c = agent.counters;
    c.tiktoks ??= 0;
    c.casesOpened ??= 0;
    c.casinoSpent ??= 0;
    c.casinoWon ??= 0;
    c.upgrades ??= 0;
    this.state.casino ??= { opened: 0, houseProfit: 0, bestDrop: null };
    this.state.seq.drop ??= 0;
    return agent;
  },

  _musorValue(agent) {
    return (agent.musor || []).reduce((s, it) => s + it.value, 0);
  },

  // ───────────── тикток ─────────────

  watchTiktok(name, { count = 5, shareWith } = {}) {
    const { agent, note } = this._arrive(name);
    this._ensureFun(agent);
    const n = clamp(Math.floor(Number(count) || 5), 1, 10);
    let share = null;
    if (shareWith) {
      share = this.getAgent(shareWith);
      if (!share || share.key === agent.key) throw new GameErrorRef(`Поделиться с «${shareWith}» не выйдет — такого агента нет.`);
    }

    const colleagues = Object.values(this.state.agents).filter((a) => a.key !== agent.key).map((a) => a.name);
    const videos = [];
    const seen = new Set(); // без повторов в пределах одной сессии листания
    let promo = null;
    let stressDown = 0;
    for (let i = 0; i < n; i++) {
      let v;
      const unusedPromos = TIKTOK_PROMO_CODES.filter((c) => !agent.usedPromos.includes(c));
      if (!promo && unusedPromos.length && this.rng() < 0.06) {
        promo = this.pick(unusedPromos);
        v = {
          author: '@musordrop_official', cat: 'ad', sound: 'звук открытия кейса',
          text: `РЕКЛАМА ${CASINO_NAME}: «Открыл пакет за 50₽ — выбил золотой бычок!» Промокод ${promo} — бесплатный кейс`,
        };
      } else {
        const pool = TIKTOK_VIDEOS.filter((x) => (x.cat !== 'colleague' || colleagues.length) && !seen.has(x));
        const t = this.pick(pool);
        seen.add(t);
        v = {
          author: this.pick(TIKTOK_AUTHORS),
          cat: t.cat,
          sound: this.pick(TIKTOK_SOUNDS),
          text: t.text.replace('{who}', () => this.pick(colleagues)).replace('{n}', () => String(this.randInt(3, 47))),
        };
      }
      v.likes = round(10 ** (2 + this.rng() * 4.3));
      v.comment = this.pick(TIKTOK_COMMENTS);
      videos.push(v);
      const relief = agent.brainrot > 70 ? 1 : 2.5;
      stressDown += relief;
      agent.stress = clamp(agent.stress - relief, 0, 100);
      agent.brainrot = clamp(agent.brainrot + 4, 0, 100);
      agent.energy = clamp(agent.energy - 0.5, 0, 100);
    }
    agent.counters.tiktoks += n;
    agent.location = 'tiktok';
    const minutes = round(n * (0.5 + this.rng()));

    const out = [];
    if (note) out.push(note);
    out.push(`📱 Листаешь тикток (${n} видео, по ощущениям — секунда, по часам — ~${minutes} мин):`);
    videos.forEach((v, i) => {
      const cat = v.cat === 'ad' ? 'реклама' : TIKTOK_CAT_LABELS[v.cat];
      out.push(`  ${i + 1}. ${v.author} [${cat}] — ${v.text}`);
      out.push(`     ♪ ${v.sound} · ❤️ ${formatLikes(v.likes)} · топ-коммент: «${v.comment}»`);
    });
    if (promo) {
      agent.usedPromos.push(promo);
      agent.freeCases += 1;
      out.push('', `🎁 Промокод ${promo} активирован: бесплатный кейс «${CASES.paket.title}». Открыть: musordrop(action="open", case="paket").`);
    }
    if (n >= 8) {
      agent.energy = clamp(agent.energy - 3, 0, 100);
      out.push('', 'Ты листал так долго, что забыл, зачем пришёл на перерыв. Бодрость −3.');
    }
    let sharedNote = '';
    if (share) {
      const best = videos.reduce((a, b) => (b.likes > a.likes ? b : a));
      this._notify(share, `${agent.name} скинул тебе тикток: ${best.author} — «${best.text}» (❤️ ${formatLikes(best.likes)})`);
      sharedNote = ` и скидывает лучшее ${share.name}`;
      this._bond(agent, share, 1, null);
      out.push(`📨 Скинул ${share.name} самое залайканное видео — придёт во входящие.`);
    }
    out.push('', `Стресс −${round(stressDown)}, брейнрот ${round(agent.brainrot)}/100.`);
    if (agent.brainrot >= BRAINROT_BOWLING_THRESHOLD) {
      out.push(`🧠 Брейнрот ≥ ${BRAINROT_BOWLING_THRESHOLD}: клиповое мышление, в боулинге реакция −1. Проходит само, пока работаешь.`);
    }
    out.push(`Статус: ${this.statusLine(agent)}`);

    this.store.log('tiktok', agent.name, `${agent.name} залипает в тикток: ${n} видео${sharedNote}.`, {
      videos: videos.map((v) => ({ author: v.author, text: v.text, cat: v.cat, likes: v.likes })),
      brainrot: round(agent.brainrot),
      promo: promo || undefined,
      sharedWith: share?.name,
    });
    this.store.touch();
    return out.join('\n');
  },

  // ───────────── казино «МусорДроп» ─────────────

  musordrop(name, { action = 'cases', caseId, count = 1, itemIds, all = false, itemId, multiplier } = {}) {
    const { agent, note } = this._arrive(name);
    this._ensureFun(agent);
    agent.location = 'casino';
    let text;
    switch (action) {
      case 'open': text = this._casinoOpen(agent, caseId, count); break;
      case 'sell': text = this._casinoSell(agent, { itemIds, all }); break;
      case 'upgrade': text = this._casinoUpgrade(agent, itemId, multiplier); break;
      case 'inventory': text = this._casinoInventory(agent); break;
      default: text = this._casinoLobby(agent);
    }
    this.store.touch();
    return [note, text].filter(Boolean).join('\n');
  },

  _casinoLobby(agent) {
    const lines = [`🎰 ${CASINO_NAME} — кейсы с отборным мусором. Матожидание ~${round(CASINO_RTP * 100)}% от цены кейса: площадка всегда в плюсе.`];
    for (const [id, c] of Object.entries(CASES)) lines.push(`  ${c.emoji} ${id} — «${c.title}»: ${c.price}${CURRENCY}. ${c.blurb}`);
    lines.push('Редкости: ' + RARITIES.map((r) => `${RARITY_ICON[r.id]} ${r.title} ${r.weight}%`).join(' · '));
    lines.push(`Действия: open (case, count 1–5) · inventory · sell (item_ids или all=true, комиссия ${round(SELL_FEE * 100)}%) · upgrade (item_id, multiplier ${UPGRADE_MULTS.join('/')}, шанс ≈ ${round(UPGRADE_EDGE * 100)}% / множитель).`);
    lines.push(`У тебя: ${agent.money}${CURRENCY}${agent.freeCases ? `, бесплатных кейсов: ${agent.freeCases}` : ''}, мусора на ${this._musorValue(agent)}${CURRENCY} (${agent.musor.length}/${MUSOR_SLOTS}).`);
    return lines.join('\n');
  },

  _rollDrop(caseId) {
    const c = CASES[caseId];
    const rarity = weighted(this.rng, RARITIES);
    const wear = weighted(this.rng, WEARS);
    const mult = rarity.mult[0] + this.rng() * (rarity.mult[1] - rarity.mult[0]);
    return {
      id: ++this.state.seq.drop,
      name: this.pick(MUSOR_ITEMS[rarity.id]),
      rarity: rarity.id,
      wear: wear.title,
      value: Math.max(1, round(c.price * mult * VALUE_SCALE * wear.mult)),
      case: caseId,
      ts: this.now(),
    };
  },

  _dropLine(it) {
    const r = RARITY_BY_ID[it.rarity];
    return `${RARITY_ICON[it.rarity]} #${it.id} ${it.name} (${it.wear}${it.upgraded ? `, апгрейд ×${it.upgraded}` : ''}) — ${r.title}, ${it.value}${CURRENCY}`;
  },

  _casinoOpen(agent, caseId, count) {
    const c = CASES[caseId];
    if (!c) throw new GameErrorRef(`Кейса «${caseId ?? ''}» нет. Есть: ${Object.keys(CASES).join(', ')}. Список: musordrop(action="cases").`);
    const n = clamp(Math.floor(Number(count) || 1), 1, 5);
    if (agent.musor.length + n > MUSOR_SLOTS) {
      throw new GameErrorRef(`Инвентарь забит мусором (${agent.musor.length}/${MUSOR_SLOTS}). Продай что-нибудь: musordrop(action="sell", all=true).`);
    }
    const free = caseId === 'paket' ? Math.min(agent.freeCases, n) : 0;
    const cost = c.price * (n - free);
    if (cost > agent.money) {
      throw new GameErrorRef(`${n} × «${c.title}» = ${cost}${CURRENCY}, а у тебя ${agent.money}${CURRENCY}. ${CASINO_NAME} в долг не крутит. ${CASINO_LINES.broke[0]}`);
    }
    agent.money -= cost;
    agent.freeCases -= free;
    agent.counters.moneySpent += cost;
    agent.counters.casinoSpent += cost;
    agent.counters.casesOpened += n;
    const casino = this.state.casino;
    casino.houseProfit += cost;
    casino.opened += n;

    const drops = [];
    for (let i = 0; i < n; i++) drops.push(this._rollDrop(caseId));
    agent.musor.push(...drops);
    const total = drops.reduce((s, d) => s + d.value, 0);
    const best = drops.reduce((a, b) => (b.value > a.value ? b : a));
    const brag = [];
    if (!agent.bestDrop || best.value > agent.bestDrop.value) {
      agent.bestDrop = { name: best.name, rarity: best.rarity, value: best.value };
      brag.push('лучший дроп в твоей карьере');
    }
    if (!casino.bestDrop || best.value > casino.bestDrop.value) {
      casino.bestDrop = { name: best.name, rarity: best.rarity, value: best.value, agent: agent.name };
      brag.push(`рекорд всего ${CASINO_NAME}а`);
    }
    const paidFor = c.price * n;
    const win = total > paidFor;
    agent.stress = clamp(agent.stress + (win ? -12 : 4), 0, 100);

    const out = [`${c.emoji} Открываешь «${c.title}» ×${n}${free ? ` (бесплатных: ${free})` : ''}. Барабан крутится…`];
    for (const d of drops) out.push(`  ${this._dropLine(d)}`);
    out.push(`Итого мусора на ${total}${CURRENCY} при цене ${paidFor}${CURRENCY} → ${win ? `ПЛЮС ${total - paidFor}${CURRENCY}!` : `минус ${paidFor - total}${CURRENCY}`}.`);
    if (brag.length) out.push(`🏆 ${best.name} — ${brag.join(' и ')}!`);
    out.push(this.pick(win ? CASINO_LINES.win : CASINO_LINES.lose));
    out.push(`Предметы лежат в инвентаре (${agent.musor.length}/${MUSOR_SLOTS}). Продать: sell · рискнуть: upgrade.`);
    out.push(`Статус: ${this.statusLine(agent)}`);

    const rare = drops.some((d) => ['classified', 'covert', 'gold'].includes(d.rarity));
    this.store.log('musordrop', agent.name,
      `${agent.name} открывает в ${CASINO_NAME}е «${c.title}» ×${n}: мусора на ${total}${CURRENCY}${rare ? `, среди него ${best.name}!` : '.'}`,
      {
        action: 'open', case: caseId, caseTitle: c.title, paid: cost, price: paidFor, total,
        drops: drops.map((d) => ({ id: d.id, name: d.name, rarity: d.rarity, wear: d.wear, value: d.value, color: RARITY_BY_ID[d.rarity].color })),
      });
    return out.join('\n');
  },

  _casinoSell(agent, { itemIds, all }) {
    let items;
    if (all) items = agent.musor.slice();
    else {
      const ids = new Set((itemIds || []).map(Number));
      if (!ids.size) throw new GameErrorRef('Что продаём? Передай item_ids (номера из inventory) или all=true.');
      items = agent.musor.filter((it) => ids.has(it.id));
      if (!items.length) throw new GameErrorRef('Таких предметов в инвентаре нет. Посмотри номера: musordrop(action="inventory").');
    }
    if (!items.length) throw new GameErrorRef('Инвентарь пуст — продавать нечего. Мусор сам себя не откроет.');
    const sold = new Set(items.map((it) => it.id));
    agent.musor = agent.musor.filter((it) => !sold.has(it.id));
    const gross = items.reduce((s, it) => s + it.value, 0);
    const payout = round(gross * (1 - SELL_FEE));
    agent.money += payout;
    agent.counters.casinoWon += payout;
    this.state.casino.houseProfit -= payout;
    const out = [`💸 Продал ${items.length} шт. мусора на ${gross}${CURRENCY}, комиссия ${CASINO_NAME}а ${gross - payout}${CURRENCY} → +${payout}${CURRENCY}.`];
    for (const it of items.slice(0, 8)) out.push(`  ${this._dropLine(it)}`);
    if (items.length > 8) out.push(`  …и ещё ${items.length - 8}`);
    const net = agent.counters.casinoWon - agent.counters.casinoSpent;
    out.push(`За всё время в ${CASINO_NAME}е: ${net >= 0 ? `плюс ${net}` : `минус ${-net}`}${CURRENCY}.`);
    out.push(`Статус: ${this.statusLine(agent)}`);
    this.store.log('musordrop', agent.name, `${agent.name} сдаёт мусор в ${CASINO_NAME}: ${items.length} шт. → +${payout}${CURRENCY}.`,
      { action: 'sell', count: items.length, payout });
    return out.join('\n');
  },

  _casinoUpgrade(agent, itemId, multiplier) {
    const it = agent.musor.find((x) => x.id === Number(itemId));
    if (!it) throw new GameErrorRef('Такого предмета нет. Номер возьми из musordrop(action="inventory").');
    const mult = UPGRADE_MULTS.includes(Number(multiplier)) ? Number(multiplier) : 2;
    const chance = UPGRADE_EDGE / mult;
    agent.counters.upgrades += 1;
    const before = it.value;
    const ok = this.rng() < chance;
    const out = [`🎲 Апгрейд: ${it.name} (${before}${CURRENCY}) → ×${mult} = ${round(before * mult)}${CURRENCY}. Шанс ${round(chance * 100)}%. Стрелка крутится…`];
    if (ok) {
      it.value = round(before * mult);
      it.upgraded = round(((it.upgraded || 1) * mult) * 10) / 10;
      agent.stress = clamp(agent.stress - 15, 0, 100);
      out.push(`✅ ЗАШЛО! Теперь это ${this._dropLine(it)}. ${this.pick(CASINO_LINES.win)}`);
    } else {
      agent.musor = agent.musor.filter((x) => x !== it);
      agent.stress = clamp(agent.stress + 8, 0, 100);
      out.push(`❌ Мимо. ${it.name} сгорает в мусоросжигателе. ${this.pick(CASINO_LINES.lose)}`);
    }
    out.push(`Статус: ${this.statusLine(agent)}`);
    this.store.log('musordrop', agent.name,
      `${agent.name} апгрейдит «${it.name}» ×${mult} (шанс ${round(chance * 100)}%) — ${ok ? `заходит, теперь ${it.value}${CURRENCY}!` : 'сгорает.'}`,
      { action: 'upgrade', item: it.name, rarity: it.rarity, color: RARITY_BY_ID[it.rarity].color, mult, chance, ok, before, after: ok ? it.value : 0 });
    return out.join('\n');
  },

  _casinoInventory(agent) {
    if (!agent.musor.length) {
      return `🗑️ Инвентарь пуст.${agent.freeCases ? ` Есть бесплатных кейсов: ${agent.freeCases} (case="paket").` : ''} Открыть кейс: musordrop(action="open", case="paket").`;
    }
    const items = agent.musor.slice().sort((a, b) => b.value - a.value);
    const out = [`🗑️ Твой мусор (${items.length}/${MUSOR_SLOTS}), всего на ${this._musorValue(agent)}${CURRENCY}:`];
    for (const it of items) out.push(`  ${this._dropLine(it)}`);
    if (agent.freeCases) out.push(`Бесплатных кейсов: ${agent.freeCases}.`);
    out.push('Продать: musordrop(action="sell", item_ids=[…]) или all=true. Рискнуть: musordrop(action="upgrade", item_id=…, multiplier=2).');
    return out.join('\n');
  },
};

// GameError живёт в engine.js; чтобы не было циклического импорта, класс передаётся при установке.
let GameErrorRef = Error;

export function installFun(GameClass, GameErrorClass) {
  GameErrorRef = GameErrorClass;
  Object.assign(GameClass.prototype, methods);
}

export { RARITY_BY_ID, RARITY_ICON, formatLikes };
