#!/usr/bin/env node
// calc_tomodachi.mjs — MyGolf の game.js (calcTomodachi) をそのまま使い、
// mygolf_record.json から tomodachi.json / tomodachi_display.json を作る。
// 4人でなければ calcTomodachi が null を返すため、その場合は非0終了する。
//
// Usage:
//   node calc_tomodachi.mjs <mygolf_record.json> <out_dir>
//
// 出力：
//   <out_dir>/tomodachi.json         （index 形式。アプリの計算結果そのまま）
//   <out_dir>/tomodachi_display.json （名前形式＋ニアピン。make_scorebook.py の入力）
import { calcTomodachi } from '../js/game.js';
import fs from 'node:fs';
import path from 'node:path';

const [recordPath, outDir] = process.argv.slice(2);
if (!recordPath || !outDir) {
  console.error('Usage: node calc_tomodachi.mjs <mygolf_record.json> <out_dir>');
  process.exit(2);
}

const rec = JSON.parse(fs.readFileSync(recordPath, 'utf8'));
const holes = rec.holes_json;
const partners = rec.partners_json || [];
const game = rec.game_json || {};

// initial_order: '1:松村和也, 2:熊谷浩, 3:桑木修, 4:古屋典之' → ['松村和也','熊谷浩','桑木修','古屋典之']
let order = [];
if (typeof game.initial_order === 'string' && game.initial_order.trim()) {
  order = game.initial_order.split(',').map(s => {
    const parts = s.trim().split(':');
    return (parts.length > 1 ? parts.slice(1).join(':') : parts[0]).trim();
  }).filter(Boolean);
}
// nearpin: 'H15:熊谷浩' → {'H15': '熊谷浩'}（複数ある場合は 'H3:A / H15:B' 形式にも対応）
const nearpin = {};
if (typeof game.nearpin === 'string' && game.nearpin.trim()) {
  for (const seg of game.nearpin.split('/')) {
    const m = seg.trim().match(/H(\d+)\s*[:：]\s*(.+)/);
    if (m) nearpin['H' + m[1]] = m[2].trim();
  }
} else if (game.nearpin && typeof game.nearpin === 'object') {
  Object.assign(nearpin, game.nearpin);
}

const s = {
  scores: holes.scores,
  partners: partners.map(p => ({ name: p.name, scores: p.scores })),
  pars: holes.pars,
  game: { order, nearpin },
};

const res = calcTomodachi(s);
if (!res) {
  console.error('calcTomodachi returned null (not 4 players or bad order). players: ' +
    (1 + partners.length));
  process.exit(1);
}

const players = res.players;
const display = {
  players,
  perHole: res.perHole.map(ph => ({
    hole: ph.hole,
    par: ph.par,
    order: ph.order.map(i => players[i]),
    teamA: ph.teamA.map(i => players[i]),
    teamB: ph.teamB.map(i => players[i]),
    bet: ph.bet,
    carryIn: ph.carryIn,
    winner: ph.winner,
    nearpin: nearpin['H' + ph.hole] || null,
    pts: ph.pts,
  })),
  totals: res.totals,
};

fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, 'tomodachi.json'),
  JSON.stringify(res, null, 1) + '\n');
fs.writeFileSync(path.join(outDir, 'tomodachi_display.json'),
  JSON.stringify(display, null, 1) + '\n');
console.log(`tomodachi: players=${players.join(',')} totals=${JSON.stringify(res.totals)}`);
