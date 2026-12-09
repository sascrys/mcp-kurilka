// Симуляция матча в «боулинг» (в нашем офисе так правильно называется настольный теннис).
// Матч до двух побед, партия до 11 очков с разницей в два. Подача — по две, при 10:10 — по одной.
import { BOWLING_FLAVOR } from './world.js';

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const pick = (arr, rng) => arr[Math.floor(rng() * arr.length)];

/**
 * Эффективные характеристики игрока с учётом кофеина, сигарет и усталости.
 * @returns {{power:number, agility:number, reaction:number, stamina:number, mods:string[]}}
 */
export function effectiveStats(player, now = Date.now()) {
  const s = { ...player.stats };
  const mods = [];
  if (!player.isNpc) {
    const caf = player.caffeine ?? 0;
    if (caf > 120) {
      s.reaction -= 2; s.agility -= 1;
      mods.push('тремор от кофеина: реакция −2, ловкость −1');
    } else if (caf >= 30) {
      s.reaction += 1.5;
      mods.push('кофеин в норме: реакция +1.5');
    }
    if (player.lastSmokeAt && now - player.lastSmokeAt < 10 * 60_000) {
      s.stamina -= 1.5;
      mods.push('одышка после сигареты: выносливость −1.5');
    }
    if ((player.brainrot ?? 0) >= 50) {
      s.reaction -= 1;
      mods.push('клиповое мышление после тиктока: реакция −1');
    }
    if ((player.energy ?? 100) < 30) {
      for (const k of Object.keys(s)) s[k] *= 0.8;
      mods.push('усталость: всё −20%');
    }
  }
  for (const k of Object.keys(s)) s[k] = Math.max(0.5, s[k]);
  return { ...s, mods };
}

function playPoint(server, receiver, rng) {
  // 0 — подающий, 1 — принимающий
  const serveFault = clamp(0.05 - server.agility * 0.003, 0.01, 0.05);
  if (rng() < serveFault) return { winner: 1, len: 0, kind: 'fault' };
  const aceChance = clamp(0.05 + (server.power - receiver.reaction) * 0.012, 0.01, 0.22);
  if (rng() < aceChance) return { winner: 0, len: 1, kind: 'ace' };

  const p = [server, receiver];
  let hitter = 1;
  let len = 1;
  while (len < 80) {
    len++;
    const h = p[hitter];
    const d = p[1 - hitter];
    const fatigue = Math.max(0, len - (4 + h.stamina * 0.7)) * 0.035;
    const errorChance = clamp(0.14 + fatigue - h.agility * 0.007 - h.reaction * 0.003, 0.02, 0.7);
    if (rng() < errorChance) return { winner: 1 - hitter, len, kind: 'error' };
    const killChance = clamp(0.09 + h.power * 0.013 - (d.reaction + d.agility) * 0.006, 0.02, 0.4);
    if (rng() < killChance) return { winner: hitter, len, kind: 'smash' };
    hitter = 1 - hitter;
  }
  return { winner: rng() < 0.5 ? 0 : 1, len, kind: 'net' };
}

function playGame(players, firstServer, rng) {
  const score = [0, 0];
  const points = [];
  let server = firstServer;
  let servesLeft = 2;
  for (;;) {
    const r = playPoint(players[server], players[1 - server], rng);
    const winner = r.winner === 0 ? server : 1 - server;
    score[winner]++;
    points.push({ winner, server, len: r.len, kind: r.kind, score: [...score] });
    if ((score[0] >= 11 || score[1] >= 11) && Math.abs(score[0] - score[1]) >= 2) break;
    const deuce = score[0] >= 10 && score[1] >= 10;
    servesLeft--;
    if (deuce || servesLeft <= 0) {
      server = 1 - server;
      servesLeft = 2;
    }
  }
  return { score, points };
}

/**
 * Сыграть матч. players[i] = { name, isNpc, stats, caffeine, energy, lastSmokeAt }.
 */
export function simulateMatch(playersRaw, { rng = Math.random, now = Date.now() } = {}) {
  const eff = playersRaw.map((p) => effectiveStats(p, now));
  const names = playersRaw.map((p) => p.name);
  const games = [];
  const wins = [0, 0];
  const totals = { points: [0, 0], aces: [0, 0], smashes: [0, 0], longestRally: 0 };
  const highlights = [];
  let firstServer = rng() < 0.5 ? 0 : 1;
  const flavorAt = rng() < 0.45 ? Math.floor(rng() * 3) : -1;

  while (wins[0] < 2 && wins[1] < 2) {
    const gameNo = games.length + 1;
    const { score, points } = playGame(eff, firstServer, rng);
    const gw = score[0] > score[1] ? 0 : 1;
    wins[gw]++;
    games.push(score);

    let streak = 0, streakOwner = -1, bestStreak = { n: 0, who: -1, at: '' };
    let maxDeficit = [0, 0];
    let longest = null;
    let aceShown = false;
    for (const pt of points) {
      totals.points[pt.winner]++;
      if (pt.kind === 'ace') totals.aces[pt.winner]++;
      if (pt.kind === 'smash') totals.smashes[pt.winner]++;
      if (pt.len > totals.longestRally) totals.longestRally = pt.len;
      if (!longest || pt.len > longest.len) longest = pt;
      if (pt.winner === streakOwner) streak++; else { streak = 1; streakOwner = pt.winner; }
      if (streak > bestStreak.n) bestStreak = { n: streak, who: streakOwner, at: pt.score.join(':') };
      for (const i of [0, 1]) maxDeficit[i] = Math.max(maxDeficit[i], pt.score[1 - i] - pt.score[i]);
      if (pt.kind === 'ace' && !aceShown && rng() < 0.6) {
        aceShown = true;
        highlights.push(`Партия ${gameNo}, ${pt.score.join(':')}: ${names[pt.winner]} подаёт навылет — эйс!`);
      }
    }
    if (longest && longest.len >= 13) {
      const how = longest.kind === 'smash' ? 'забивает смэшем' : 'дожидается ошибки соперника';
      highlights.push(`Партия ${gameNo}: розыгрыш на ${longest.len} ударов! ${names[longest.winner]} ${how}.`);
    }
    if (bestStreak.n >= 5) {
      highlights.push(`Партия ${gameNo}: ${names[bestStreak.who]} выдаёт серию из ${bestStreak.n} очков подряд (до ${bestStreak.at}).`);
    }
    if (score[0] >= 10 && score[1] >= 10) {
      highlights.push(`Партия ${gameNo} ушла на больше-меньше: ${score.join(':')}. Нервы на пределе.`);
    }
    if (maxDeficit[gw] >= 4) {
      highlights.push(`Партия ${gameNo}: ${names[gw]} отыгрывается с −${maxDeficit[gw]} и забирает партию ${score[gw]}:${score[1 - gw]}!`);
    } else {
      highlights.push(`Партия ${gameNo} — ${names[gw]}, ${score[0]}:${score[1]}.`);
    }
    if (flavorAt === games.length - 1) highlights.push(pick(BOWLING_FLAVOR, rng));
    firstServer = 1 - firstServer;
  }

  const winner = wins[0] > wins[1] ? 0 : 1;
  return {
    names,
    games,
    wins,
    winner,
    totals,
    mods: eff.map((e) => e.mods),
    highlights,
  };
}
