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
// 保留には2種類ある：saveRound（確定保存そのもの）と appendBook（累積PDFへの
// 1ページ追加）。どちらも同じ pending ストアに入れ、ホームの保留カードから
// まとめて再送する（v0.7.66）。
export async function queuePending(record) {
  await put('pending', record);
}

export async function queueAppendBook(job) {
  await put('pending', { kind: 'appendBook', ...job });
}

export async function pendingList() {
  return getAll('pending');
}

export async function flushPending() {
  const items = await pendingList();
  const results = [];
  for (const rec of items) {
    try {
      if (rec.kind === 'appendBook') {
        const data = await appendBookPage({
          round_id: rec.round_id,
          date: rec.date,
          course_name: rec.course_name,
          ...(rec.pageFileId ? { pageFileId: rec.pageFileId } : { pageBase64: rec.pageBase64 }),
        });
        await del('pending', rec.round_id);
        results.push({ round_id: rec.round_id, kind: 'appendBook', ok: true, duplicate: !!data.duplicate });
      } else {
        const data = await call('saveRound', { round: rec });
        await del('pending', rec.round_id);
        results.push({ round_id: rec.round_id, kind: 'saveRound', ok: true, duplicate: !!data.duplicate });
      }
    } catch (err) {
      results.push({ round_id: rec.round_id, kind: rec.kind || 'saveRound', ok: false, error: String(err && err.message || err) });
    }
  }
  return results;
}

export async function saveRoundNow(record) {
  return call('saveRound', { round: record });
}

// --- スコアブック / 共有画像（大きな base64 を運ぶため長タイムアウト） ---
// v0.7.6: 弱電波（コースの4G）で "Failed to fetch" になった実績を受け、リトライを付ける。
export async function fetchScoreBook() {
  return call('getScoreBook', null, 'GET', 3, 120000);
}

// 累積PDFへの1ページ追加を GAS へ依頼する（v0.7.66）。GAS はページをキューへ入れ、
// 時間トリガーで結合する。応答は {queued:true, pageUrl, pageFileId}。
export async function appendBookPage(payload) {
  return call('appendBookPage', payload, 'POST', 2, 120000);
}

// 1ページPDFの単独保存（結合失敗時の逃げ道。v0.7.66）。
export async function saveBookPage(payload) {
  return call('saveBookPage', payload, 'POST', 2, 120000);
}

// 累積PDFへの追加ジョブの状態（v0.7.66）。{exists, status, pdfUrl, pages}。
export async function fetchBookAppendStatus(roundId) {
  const data = await call('getBookAppendStatus', null, 'GET', 2, 10000, { round_id: roundId });
  return data;
}

// 次のゴルフ行事（v0.7.66）。{event: null | {date, course, start_time, title, location}}。
export async function fetchNextGolfEvent() {
  const data = await call('getNextGolfEvent', null, 'GET', 2);
  return data.event || null;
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
