// GAS クライアント：下書き保存・取得、確定保存、保留キュー。
// fetch はタイムアウト10秒、指数バックオフ最大3回。失敗してもローカル保存は止めない。
import { getMeta, setMeta, put, del, getAll } from './db.js';
import { emit } from './state.js';

export async function gasUrl() {
  return (await getMeta('gasUrl', '')) || '';
}

export async function setGasUrl(url) {
  await setMeta('gasUrl', (url || '').trim());
}

function fetchWithTimeout(url, options, ms = 10000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  return fetch(url, { ...options, signal: ctrl.signal })
    .finally(() => clearTimeout(timer));
}

async function call(action, payload, method = 'POST', retries = 3, timeoutMs = 10000, extraParams = null) {
  const base = await gasUrl();
  if (!base) throw new Error('GAS URL が未設定です');
  let lastErr = null;
  for (let attempt = 0; attempt < retries; attempt++) {
    try {
      let res;
      if (method === 'GET') {
        const u = new URL(base);
        u.searchParams.set('action', action);
        if (extraParams) for (const [k, v] of Object.entries(extraParams)) u.searchParams.set(k, v);
        res = await fetchWithTimeout(u.toString(), { method: 'GET' }, timeoutMs);
      } else {
        // CORS 回避のため Content-Type: text/plain で JSON 文字列を送る（現行の修正知見を継承）
        res = await fetchWithTimeout(base, {
          method: 'POST',
          headers: { 'Content-Type': 'text/plain' },
          body: JSON.stringify({ action, ...payload }),
        }, timeoutMs);
      }
      const data = await res.json();
      if (!data.ok) throw new Error(data.error || 'サーバーエラー');
      return data;
    } catch (err) {
      lastErr = err;
      if (attempt < retries - 1) {
        await new Promise(r => setTimeout(r, 1000 * Math.pow(2, attempt)));
      }
    }
  }
  throw lastErr;
}

export async function fetchMaster() {
  const data = await call('getMaster', null, 'GET', 2);
  return { courses: data.courses || [], members: data.members || [], played: data.played || [] };
}

// 下書き保存は「呼出時点のスナップショット」を直列に送る。
// 並列に走らせると、弱電波下のリトライで古い下書きが後から届いてシートに残ることがあるため。
let _draftChain = Promise.resolve();

export function saveDraft(state) {
  const snapshot = JSON.parse(JSON.stringify(state));
  const run = () => saveDraftOnce(snapshot);
  const p = _draftChain.then(run, run);
  _draftChain = p.catch(() => {});
  return p;
}

async function saveDraftOnce(snapshot) {
  try {
    const data = await call('saveDraft', { round_id: snapshot.round_id, payload: snapshot });
    await setMeta('lastDraftSave', data.updated_at || new Date().toISOString());
    emit('mygolf-draft-status', { ok: true, at: data.updated_at });
    return data;
  } catch (err) {
    emit('mygolf-draft-status', { ok: false, error: String(err && err.message || err) });
    throw err;
  }
}

export async function fetchDraft() {
  const data = await call('getDraft', null, 'GET', 2);
  return data.draft; // {round_id, updated_at, payload} | null
}

// --- 確定保存の保留キュー ---
export async function queuePending(record) {
  await put('pending', record);
}

export async function pendingList() {
  return getAll('pending');
}

export async function flushPending() {
  const items = await pendingList();
  const results = [];
  for (const rec of items) {
    try {
      const data = await call('saveRound', { round: rec });
      await del('pending', rec.round_id);
      results.push({ round_id: rec.round_id, ok: true, duplicate: !!data.duplicate });
    } catch (err) {
      results.push({ round_id: rec.round_id, ok: false, error: String(err && err.message || err) });
    }
  }
  return results;
}

export async function saveRoundNow(record) {
  return call('saveRound', { round: record });
}

// --- スコアブック / 共有画像（大きな base64 を運ぶため長タイムアウト） ---
// v0.7.6: 弱電波（コースの4G）で "Failed to fetch" になった実績を受け、リトライを付ける。
// saveScorebookPDF は結合済みPDFの全量上書きなので、同じ payload の再送は安全。
export async function fetchScoreBook() {
  return call('getScoreBook', null, 'GET', 3, 120000);
}

export async function saveScorebookPdf(payload) {
  // 181ページの累積PDF（約4MB）のGAS保存は3分を超えることがある
  // （2026-12-14、3分タイムアウトで作り直しが失敗）。GAS上限6分に収まる5分にする。
  return call('saveScorebookPDF', payload, 'POST', 2, 300000);
}

export async function saveShareImage(payload) {
  return call('saveShareImage', payload, 'POST', 2, 90000);
}

// --- 過去のスコア（閲覧専用） ---
export async function fetchRounds() {
  const data = await call('getRounds', null, 'GET', 2);
  return data.rounds || [];
}

export async function fetchRound(id) {
  const data = await call('getRound', null, 'GET', 2, 10000, { id });
  return data.record;
}

// Garminショット飛距離の全件（クラブ別集計用、v0.7.39）。
// GAS 未更新（旧デプロイ）の間は unknown action で失敗するので、呼び出し側で
// 失敗を吸収し、飛距離なし表示にフォールバックすること。
export async function fetchShotDistances() {
  const data = await call('getShotDistances', null, 'GET', 2);
  return data.shots || [];
}
