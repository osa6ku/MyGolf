#!/usr/bin/env python3
"""ScoreBook generator (template: 2026-11-28 make_scorebook.py).

Usage: make_scorebook.py <round-dir> <title> <subtitle> <outfile-name>
Round dir must contain: mygolf_holes.json, mygolf_record.json,
tomodachi_display.json, shotmap_holes.json.
Scores/putts/memos are MyGolf only — Garmin scores are NOT used.
"""
import json, math, os, re, sys, base64, io
import requests
from PIL import Image, ImageDraw, ImageFont

BASE = sys.argv[1]
TITLE = sys.argv[2]
# テンプレート側で <title>スコアブック | {TITLE}</title> と
# <h1>スコアブック ― {TITLE}</h1> を付けるため、TITLE に接頭辞が
# 付いていても二重にならないよう剥がす（2026-12-15：12-11/12-12 で
# TITLE に「スコアブック | 」が入って二重表記になった）。
if TITLE.startswith('スコアブック | '):
    TITLE = TITLE[len('スコアブック | '):]
SUBTITLE = sys.argv[3]
OUTNAME = sys.argv[4]
TILECACHE = os.path.join(BASE, 'tiles')
os.makedirs(TILECACHE, exist_ok=True)
# デバイス記録の参照先（ラウンドフォルダ直下か garmin-cloud/raw/<日付>/）。
# 既定は $MYGOLF_WORKSPACE/garmin-cloud/raw。環境変数で変更できる。
_WS = os.environ.get("MYGOLF_WORKSPACE",
                     os.path.join(os.path.expanduser("~"), "workspace"))
GARMIN_CLOUD_RAW = os.path.join(
    os.environ.get("GARMIN_CLOUD_DIR", os.path.join(_WS, "garmin-cloud")), "raw")


def _load_font(size):
    """ホールマップのラベル用 CJK 太字フォント。環境変数 → Linux Noto →
    macOS ヒラギノ → Pillow 既定フォント（見つからなくても落ちない）。"""
    candidates = [
        os.environ.get("SCOREBOOK_FONT_BOLD", ""),
        "/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc",
        "/System/Library/Fonts/ヒラギノ角ゴ ProN W6.ttc",
        "/System/Library/Fonts/Hiragino Sans GB.ttc",
    ]
    for p in candidates:
        if p and os.path.exists(p):
            try:
                return ImageFont.truetype(p, size)
            except Exception:
                pass
    return ImageFont.load_default()
hj = json.load(open(os.path.join(BASE, 'mygolf_holes.json')))
tomo = json.load(open(os.path.join(BASE, 'tomodachi_display.json')))
# トモダチは4人制のみ。3人以下のラウンドでは perHole が空のスタブが入り、
# トモダチのチップと帯は出さない（2026-12-30：ひととのや3名で対応）。
HAS_TOMO = bool(tomo.get('perHole'))
holes_map = json.load(open(os.path.join(BASE, 'shotmap_holes.json')))
rec = json.load(open(os.path.join(BASE, 'mygolf_record.json')))
partners = rec['partners_json']
obpb = rec['ob_pen_bunker'] if isinstance(rec['ob_pen_bunker'], dict) else json.loads(rec['ob_pen_bunker'])
memos = {}
# 改行を含むメモへの対応：正規表現は変えず、抽出前に改行を「、」へ正規化する。
memo_src = (rec.get('memo') or '').replace('\r\n', '、').replace('\n', '、').replace('\r', '、')
for m in re.finditer(r'H(\d+)[:：](.*?)(?= / H\d+[:：]|$)', memo_src):
    memos[int(m.group(1))] = m.group(2).strip()
half_names = rec.get('half_names') or ['', '']

def tile_xy(lat, lon, z):
    n = 2 ** z
    x = (lon + 180.0) / 360.0 * n
    y = (1.0 - math.log(math.tan(math.radians(lat)) + 1 / math.cos(math.radians(lat))) / math.pi) / 2.0 * n
    return x, y

def fetch_tile(z, x, y):
    p = os.path.join(TILECACHE, f'{z}_{x}_{y}.jpg')
    if not os.path.exists(p):
        url = f'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}'
        r = requests.get(url, headers={'User-Agent': 'Mozilla/5.0'}, timeout=30)
        r.raise_for_status()
        open(p, 'wb').write(r.content)
    return Image.open(p).convert('RGB')

CANVAS_W, CANVAS_H = 1080, 760

def hole_image(h):
    pts = []
    if h['shots']:
        pts.append(h['shots'][0]['start'])
        pts += [s['end'] for s in h['shots']]
    pts.append(h['pin'])
    lats = [p[0] for p in pts]; lons = [p[1] for p in pts]
    pad_lat = (max(lats) - min(lats)) * 0.14 + 0.0005
    pad_lon = (max(lons) - min(lons)) * 0.14 + 0.0007
    la0, la1 = min(lats) - pad_lat, max(lats) + pad_lat
    lo0, lo1 = min(lons) - pad_lon, max(lons) + pad_lon
    for z in (18, 17, 16):
        x0f, y0f = tile_xy(la1, lo0, z)
        x1f, y1f = tile_xy(la0, lo1, z)
        if (x1f - x0f) * 256 <= CANVAS_W - 24 and (y1f - y0f) * 256 <= CANVAS_H - 24:
            break
    cx, cy = (x0f + x1f) / 2 * 256, (y0f + y1f) / 2 * 256
    win_l, win_t = cx - CANVAS_W / 2, cy - CANVAS_H / 2
    tx0, ty0 = int(win_l // 256), int(win_t // 256)
    tx1, ty1 = int((win_l + CANVAS_W) // 256), int((win_t + CANVAS_H) // 256)
    mosaic = Image.new('RGB', ((tx1 - tx0 + 1) * 256, (ty1 - ty0 + 1) * 256))
    for tx in range(tx0, tx1 + 1):
        for ty in range(ty0, ty1 + 1):
            t = fetch_tile(z, tx, ty)
            mosaic.paste(t, ((tx - tx0) * 256, (ty - ty0) * 256))
    ox, oy = tx0 * 256, ty0 * 256
    cl, ct = int(win_l - ox), int(win_t - oy)
    def px(lat, lon):
        xf, yf = tile_xy(lat, lon, z)
        return (xf * 256 - ox - cl, yf * 256 - oy - ct)
    crop = mosaic.crop((cl, ct, cl + CANVAS_W, ct + CANVAS_H))
    img = crop.copy()
    d = ImageDraw.Draw(img, 'RGBA')
    line_pts = [px(*p) for p in pts]
    if len(line_pts) > 1:
        d.line(line_pts, fill=(255, 255, 255, 235), width=7)
        d.line(line_pts, fill=(255, 87, 34, 255), width=3)
    font = _load_font(28)
    font_s = _load_font(24)
    pinx, piny = px(*h['pin'])
    d.ellipse([pinx - 11, piny - 11, pinx + 11, piny + 11], fill=(212, 33, 61, 255), outline=(255, 255, 255, 255), width=2)
    d.text((pinx - 5, piny - 11), '⚑', font=font_s, fill=(255, 255, 255, 255))
    placed = [(pinx - 28, pinx + 28, piny - 28, piny + 28)]
    for i, s in enumerate(h['shots']):
        ex, ey = px(*s['end'])
        d.ellipse([ex - 8, ey - 8, ex + 8, ey + 8], fill=(255, 213, 79, 255), outline=(30, 30, 30, 255), width=2)
        label = f"{s['club']} {s['dist']}"
        tb = d.textbbox((0, 0), label, font=font)
        tw, th = tb[2] - tb[0] + 30, tb[3] - tb[1] + 16
        candidates = [
            (ex + 12, ey - th - 10),
            (ex - tw - 12, ey - th - 10),
            (ex + 12, ey + 10),
            (ex - tw - 12, ey + 10),
            (ex - tw / 2, ey - th - 14),
            (ex - tw / 2, ey + 14),
        ]
        lx = ly = None
        for cx, cy in candidates:
            cx = max(2, min(cx, img.width - tw - 2))
            cy = max(2, min(cy, img.height - th - 2))
            clash = any(not (cx + tw < a or cx > b or cy + th < c or cy > e) for a, b, c, e in placed)
            if not clash:
                lx, ly = cx, cy
                break
        if lx is None:
            lx = max(2, min(ex + 12, img.width - tw - 2))
            ly = max(2, min(ey - th - 10, img.height - th - 2))
        placed.append((lx, lx + tw, ly, ly + th))
        d.rounded_rectangle([lx, ly, lx + tw, ly + th], radius=10, fill=(255, 255, 255, 235), outline=(90, 90, 90, 255), width=1)
        d.text((lx + 15 - tb[0], ly + 8 - tb[1]), label, font=font, fill=(20, 20, 20, 255))
    if h['shots']:
        sx, sy = px(*h['shots'][0]['start'])
        d.ellipse([sx - 9, sy - 9, sx + 9, sy + 9], fill=(26, 122, 26, 255), outline=(255, 255, 255, 255), width=2)
        d.text((sx + 12, sy - 12), 'TEE', font=font_s, fill=(255, 255, 255, 255),
               stroke_width=3, stroke_fill=(26, 90, 26, 255))
    buf = io.BytesIO()
    img.save(buf, 'JPEG', quality=82)
    return base64.b64encode(buf.getvalue()).decode(), img.width, img.height

def split_next(memo):
    # 「／次回：」または「次回」の区切りで、次回向けメモを分離する。原文は変えない。
    m = re.search(r'／?次回[：:]?', memo or '')
    if not m:
        return memo or '', ''
    main = memo[:m.start()].rstrip('、，, 　')
    nxt = memo[m.end():].lstrip('：:、，, 　')
    return main, nxt

def hole_badges(i):
    # ホール見出しのバッジ。判定は holes_json の ob／pen／bunker＋スコアvsパー＋メモ内キーワード。
    # フラグまたはメモのどちらかにあれば付ける（2026-12-14決定：ANDだと漏れるため）。
    # プレ4はOBと同じ扱いのため別バッジなし（ob配列にプレ4が含まれる）。
    badges = []
    memo = memos.get(i + 1, '')
    if (hj['ob'][i] if i < len(hj.get('ob', [])) else 0) or 'OB' in memo:
        badges.append('<span class="badge ob">OB</span>')
    if (hj['pen'][i] if i < len(hj.get('pen', [])) else 0) or 'ペナ' in memo:
        badges.append('<span class="badge pen">ペナ</span>')
    if (hj['bunker'][i] if i < len(hj.get('bunker', [])) else 0) or 'バンカー' in memo:
        badges.append('<span class="badge bk">バンカー</span>')
    sc, par = hj['scores'][i], hj['pars'][i]
    if sc and par:
        if sc < par:
            badges.append('<span class="badge good">バーディ</span>')
        elif sc == par:
            badges.append('<span class="badge good">パー</span>')
    return ''.join(badges)

# ラウンド要約ストリップ：メモの言葉の集計（断片＝「、」区切り単位で数える）。
# 構造化データとは突き合わせず、訂正にも使わない。
STRIP_TERMS = [('OB', 'OB'), ('ペナ', 'ペナ'), ('プレ4', 'プレ4'), ('バンカー', 'バンカー'),
               ('ダフり', 'ダフり'), ('ショート', 'ショート'),
               ('オーバー', 'オーバー'), ('スリーパット', 'スリーパット'), ('フォーパット', 'フォーパット')]
def memo_strip_html():
    frags = []
    for n in range(1, 19):
        frags += [f for f in (memos.get(n, '').split('、')) if f]
    if not frags:
        return ''
    counts = [(label, sum(1 for f in frags if kw in f)) for kw, label in STRIP_TERMS]
    counts = [(l, c) for l, c in counts if c]
    right = sum(1 for f in frags if '右' in f)
    left = sum(1 for f in frags if '左' in f)
    if not counts and not right and not left:
        return ''
    items = ''.join(f'<span class="strip-item">{l} <b>{c}回</b></span>' for l, c in counts)
    if right or left:
        items += f'<span class="strip-item">右 <b>{right}回</b>／左 <b>{left}回</b></span>'
    return (f'<div class="memo-strip"><span class="strip-label">メモから見るこのラウンド</span>{items}'
            '<span class="strip-note">※メモの言葉の集計です</span></div>')

def esc(s):
    return str(s).replace('&', '&amp;').replace('<', '&lt;')

parts = []
parts.append('''<!DOCTYPE html><html lang="ja"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>スコアブック | ''' + esc(TITLE) + '''</title>
<style>
 body{margin:0;font-family:-apple-system,"Hiragino Kaku Gothic ProN",sans-serif;background:#f4f4f4;color:#222}
 .wrap{max-width:1180px;margin:0 auto;padding:18px 14px 40px}
 h1{font-size:21px;margin:0 0 4px} .sub{color:#666;font-size:13px;margin:0 0 14px}
 .chips{display:flex;flex-wrap:wrap;gap:8px;margin-bottom:16px}
 .chip{background:#fff;border:1px solid #ccc;border-radius:999px;padding:5px 12px;font-size:13px}
 .chip b{font-size:15px}
 table{border-collapse:collapse;background:#fff;font-size:13px;margin-bottom:8px}
 th,td{border:1px solid #bbb;padding:4px 7px;text-align:center;white-space:nowrap}
 th{background:#eef3ee} td.hole{background:#f7f7f7;font-weight:600}
 .tot td{font-weight:700}
 .cardwrap{overflow-x:auto}
 table.card th,table.card td{box-sizing:border-box}
 .card .fx{position:sticky;z-index:2;background:#fff}
 .card th.fx{background:#eef3ee;z-index:3}
 .card td.fx.lab{background:#f7f7f7;font-weight:600;text-align:left}
 .card .tot td.fx{background:#eef3ee}
 .card .fx1{left:0;width:78px;min-width:78px}
 .card .fx2{left:78px;width:36px;min-width:36px}
 .card .fx3{left:114px;width:44px;min-width:44px;box-shadow:2px 0 3px rgba(0,0,0,.18)}
 .card .fxo{position:sticky;left:158px;z-index:1}
 .card th.fxo{z-index:2}
 .card .fxo.stuck{box-shadow:2px 0 3px rgba(0,0,0,.18)}
 .card .agg{background:#eef3ee;font-weight:700}
 .card .ptband td{border-top:4px double #555;background:#f0f3f0;font-weight:700}
 .card .ptband td.fx{background:#f0f3f0}
 .grid{display:grid;grid-template-columns:1fr 1fr;gap:16px}
 @media(max-width:820px){.grid{grid-template-columns:1fr}}
 .hole{background:#fff;border-radius:12px;overflow:hidden;box-shadow:0 1px 4px rgba(0,0,0,.18)}
 .hole img{width:100%;display:block;cursor:zoom-in}
 .viewer{position:fixed;inset:0;background:rgba(0,0,0,.93);display:none;overflow:auto;z-index:60;-webkit-overflow-scrolling:touch}
 .viewer.open{display:block}
 .viewer img{width:100%;display:block}
 .viewer .x{position:fixed;top:10px;right:12px;background:#fff;border:none;border-radius:999px;
   width:38px;height:38px;font-size:18px;line-height:38px;text-align:center;cursor:pointer;z-index:61}
 .hole .cap{padding:10px 12px 12px}
 .hole .cap b{font-size:15px}
 .hole .cap .yd{color:#666}
 .hole-score-line{margin-top:2px}
 .hole-score{font-size:28px;font-weight:700;color:#222}
 .legend{display:flex;flex-wrap:wrap;gap:12px;font-size:12px;color:#444;margin:2px 0 8px}
 .legend i{display:inline-block;width:14px;height:14px;border:1px solid #bbb;border-radius:3px;vertical-align:-2px;margin-right:4px}
 .card td,.hole-score,.legend i{-webkit-print-color-adjust:exact;print-color-adjust:exact}
 .hole-putts{font-size:20px;color:#666}
 .badge{display:inline-block;border-radius:4px;padding:1px 7px;margin-left:5px;font-size:12px;color:#fff;vertical-align:1px}
 .badge.ob{background:#c02828}.badge.pen{background:#e67e22}.badge.good{background:#22663e}.badge.bk{background:#b59a55}
 .hole .memo{background:#f0f7f2;border-left:3px solid #22663e;border-radius:0 6px 6px 0;padding:7px 10px;font-size:13.5px;color:#222;margin-top:6px;line-height:1.7}
 .hole .memo .memo-label{font-weight:700;color:#22663e}
 .hole .memo-next{background:#fdf6ec;border-left:3px solid #b07c14;border-radius:0 6px 6px 0;padding:7px 10px;font-size:13.5px;color:#222;margin-top:6px;line-height:1.7}
 .hole .memo-next .memo-label{font-weight:700;color:#b07c14}
 .memo-strip{background:#fff;border:1px solid #c3d2cb;border-left:5px solid #22663e;border-radius:8px;padding:10px 14px;margin-bottom:16px;font-size:13.5px;line-height:1.9}
 .memo-strip .strip-label{font-weight:700;margin-right:10px}
 .memo-strip .strip-item{margin-right:12px;white-space:nowrap}
 .memo-strip .strip-note{color:#666;font-size:12px}
 .hole .shots{font-size:12.5px;color:#333;margin-top:5px;line-height:1.7}
 .hole .shots span{display:inline-block;background:#f0f3f0;border:1px solid #d5ddd5;border-radius:6px;padding:0 7px;margin:0 3px 3px 0}
 .hole .shots span.shot-pen{color:#e67e22;border-color:#e67e22}
 .hole .shots span.shot-ob{color:#c02828;border-color:#c02828}
 .hole .shots span.shot-bk{color:#b59a55;border-color:#b59a55}
 h2{font-size:16px;margin:22px 0 8px}
 .note{font-size:12px;color:#666;line-height:1.8}
 @media print{.hole{break-inside:avoid} body{background:#fff}}
</style></head><body><div class="wrap">''')
parts.append(f'<h1>スコアブック ― {esc(TITLE)}</h1>')
parts.append(f'<p class="sub">{esc(SUBTITLE)}</p>')
t = tomo['totals']; pl = tomo['players']
tomo_chip = (f'<span class="chip">トモダチ <b>{esc(pl[1])} +{t[1]}pt</b>'
             f'（桑木 {"+" if t[0] >= 0 else ""}{t[0]}pt）</span>') if HAS_TOMO else ''
nshots = sum(len(e['shots']) for e in holes_map)
nmg = sum(len([c for c in hj['shots'][i] if c['club'] != 'PT']) for i in range(18))
out_p = obpb.get('out_putts'); in_p = obpb.get('in_putts')
parts.append('<div class="chips">'
             f'<span class="chip">スコア <b>{rec["score"]}</b>（OUT {obpb["out_score"]} / IN {obpb["in_score"]}）</span>'
             f'<span class="chip">パット <b>{rec["putts"]}</b>（{out_p} / {in_p}）</span>'
             f'<span class="chip">FWキープ <b>{obpb.get("fw_keep_rate")}%</b></span>'
             f'<span class="chip">OB {obpb["ob"]} ／ ペナルティ {obpb["pen"]} ／ バンカー {obpb["bunker"]}</span>'
             f'{tomo_chip}'
             f'<span class="chip">Garmin検出ショット <b>{nshots}</b>（MyGolf記録の非パット{nmg}打中）</span></div>')
# デバイス記録（v0.7.66）：device_record.json があれば冒頭にチップで出す。
# 無い項目は出さない。ファイルはラウンドフォルダ直下か garmin-cloud/raw/<日付>/ を見る。
_dev = {}
for _p in (os.path.join(BASE, 'device_record.json'),
           os.path.join(GARMIN_CLOUD_RAW, rec['date'], 'device_record.json')):
    try:
        _dev = json.load(open(_p)); break
    except Exception:
        pass
if _dev:
    def _rng(v):
        return None if v is None or v == '' else str(v).replace('-', '–')
    _chips = []
    if _dev.get('distance_km') is not None:
        _chips.append(f'<span class="chip">移動距離 <b>{_dev["distance_km"]} km</b></span>')
    if _dev.get('hr_out') is not None or _dev.get('hr_in') is not None or _dev.get('hr_max') is not None:
        _chips.append(f'<span class="chip">心拍 平均 前半<b>{_dev.get("hr_out") or "—"}</b>・後半<b>{_dev.get("hr_in") or "—"}</b> ／ 最高 <b>{_dev.get("hr_max") or "—"}</b></span>')
    if _rng(_dev.get('temp_am')) is not None or _rng(_dev.get('temp_pm')) is not None:
        _chips.append(f'<span class="chip">気温 午前 <b>{_rng(_dev.get("temp_am")) or "—"}℃</b> ／ 午後 <b>{_rng(_dev.get("temp_pm")) or "—"}℃</b></span>')
    if _rng(_dev.get('hum_am')) is not None or _rng(_dev.get('hum_pm')) is not None:
        _chips.append(f'<span class="chip">湿度 午前 <b>{_rng(_dev.get("hum_am")) or "—"}%</b> ／ 午後 <b>{_rng(_dev.get("hum_pm")) or "—"}%</b></span>')
    if _chips:
        parts.append('<div class="chips">' + ''.join(_chips) + '</div>')
parts.append(memo_strip_html())

FW_SYM = {'K': '○', 'L': '←', 'R': '→', 'S': '↓', 'O': '↑',
          '◯': '○', '左': '←', '右': '→', '短': '↓', '奥': '↑'}
def fw_symbol(i):
    res = hj['shots'][i][0]['res'] if hj['shots'][i] else ''
    if hj['pars'][i] == 3:
        return FW_SYM.get(res, '−')
    if hj['fw'][i]:
        return FW_SYM.get(hj['fw'][i], '−')
    return FW_SYM.get(res, '−')
fw_disp = [fw_symbol(i) for i in range(18)]
h1_order = tomo['perHole'][0]['order'] if HAS_TOMO else []
def order_of(name):
    key = name.replace(' ', '').replace('　', '')
    for idx, n in enumerate(h1_order):
        if n.replace(' ', '').replace('　', '') == key:
            return str(idx + 1)
    return ''
SHOW_ORDER = (1 + len(partners)) >= 4
# パーとの差による背景色（タスク4-13。アプリ js/book.js の DIFF_BG と同一）
DIFF_BG = {'-2': '#8fd0f5', '-1': '#cdeffd', '1': '#fdf0b8', '2': '#ffd9a8', '3': '#ffc7c7'}
def diff_bg(v, p):
    try:
        d = int(v) - int(p)
    except (TypeError, ValueError):
        return ''
    if d <= -2: return DIFF_BG['-2']
    if d == -1: return DIFF_BG['-1']
    if d == 0: return ''
    if d == 1: return DIFF_BG['1']
    if d == 2: return DIFF_BG['2']
    return DIFF_BG['3']
def crow(label, order, out_v, in_v, tot_v, cells, cls='', color='', pars=None):
    # colorを指定すると0・空欄は空白にし、0以外をその色で太字にする（ハザード行用。2026-12-14追加）
    def cell(v):
        if color:
            return f'<span style="color:{color};font-weight:700">{v}</span>' if v else ''
        return v
    # parsを指定すると各ホールセルにパーとの差の背景色を付ける（タスク4-13）。
    # 合計セル（OUT／IN／TOTAL）は対象外。数値でないセルは無色。
    def scell(v, p):
        bg = diff_bg(v, p) if pars is not None else ''
        inner = cell(v)
        return f'<td style="background:{bg}">{inner}</td>' if bg else f'<td>{inner}</td>'
    c = [f'<td class="fx fx1 lab">{label}</td>']
    if SHOW_ORDER:
        c.append(f'<td class="fx fx2">{order}</td>')
    c.append(f'<td class="fx fx3">{cell(tot_v)}</td>')
    c += [scell(v, pars[i] if pars is not None else None) for i, v in enumerate(cells[:9])]
    c.append(f'<td class="agg fxo">{cell(out_v)}</td>')
    c += [scell(v, pars[9 + i] if pars is not None else None) for i, v in enumerate(cells[9:])]
    c.append(f'<td class="agg">{cell(in_v)}</td>')
    return f'<tr class="{cls}">' + ''.join(c) + '</tr>'
def B(v):
    return f'<b>{v}</b>'
parts.append('<h2>スコアカード</h2>')
if not SHOW_ORDER:
    parts.append('<style>.card .fx3{left:78px}.card .fxo{left:122px}</style>')
parts.append('<div class="cardwrap"><table class="card">')
heads = (''.join(f'<th>{i}</th>' for i in range(1, 10)) + '<th class="agg fxo">OUT</th>'
         + ''.join(f'<th>{i}</th>' for i in range(10, 19)) + '<th class="agg">IN</th>')
hdr_fixed = ('<th class="fx fx1">名前</th>' + ('<th class="fx fx2">打順</th>' if SHOW_ORDER else '')
             + '<th class="fx fx3">合計</th>')
parts.append(f'<tr>{hdr_fixed}{heads}</tr>')
parts.append(crow('Par', '', B(36), B(36), B(72), hj['pars']))
parts.append(crow('Yards', '', B(sum(hj['yards'][:9])), B(sum(hj['yards'][9:])), B(sum(hj['yards'])), hj['yards']))
parts.append(crow('桑木 修', order_of('桑木 修'), B(obpb['out_score']), B(obpb['in_score']), B(rec['score']), hj['scores'], 'tot', pars=hj['pars']))
parts.append(crow('パット', '', B(out_p), B(in_p), B(rec['putts']), hj['putts']))
parts.append(crow('FW', '', '', '', '', fw_disp))
# ハザード行（2026-12-14追加。OB／ペナ／バンカーの順。プレ4はOBと同じ扱いのため別行なし。
# 件数0の行は出さない。色は統一パレット）
for _lab, _arr, _col in [('OB', hj.get('ob', []), '#c02828'), ('ペナ', hj.get('pen', []), '#e67e22'), ('バンカー', hj.get('bunker', []), '#b59a55')]:
    if sum(_arr or []):
        parts.append(crow(_lab, '', sum(_arr[:9]), sum(_arr[9:]), sum(_arr), _arr, color=_col))
parts.append(crow('ティー', '', '', '', '', hj['clubs']))
for p in partners:
    parts.append(crow(esc(p['name']), order_of(p['name']), B(sum(p['scores'][:9])), B(sum(p['scores'][9:])), B(p['total_score']), p['scores'], pars=hj['pars']))
def ptfmt(v):
    return f'{v:+d}' if v else '0'
if HAS_TOMO:
    parts.append('<tr class="ptband"><td class="fx fx1 lab">トモダチ</td>'
                 + ('<td class="fx fx2"></td>' if SHOW_ORDER else '')
                 + '<td class="fx fx3"></td>' + '<td></td>' * 9 + '<td class="agg fxo"></td>'
                 + '<td></td>' * 9 + '<td class="agg"></td></tr>')
    for pi, name in enumerate(pl):
        cells = []
        for ph in tomo['perHole']:
            s = ptfmt(ph['pts'][pi])
            if ph['nearpin'] == name:
                s += '★'
            cells.append(s)
        outp = sum(tomo['perHole'][h]['pts'][pi] for h in range(9))
        inp = sum(tomo['perHole'][h]['pts'][pi] for h in range(9, 18))
        parts.append(crow(esc(name), order_of(name), B(ptfmt(outp)), B(ptfmt(inp)), B(ptfmt(t[pi])), cells))
parts.append('</table></div>')
parts.append('<div class="legend">' + ''.join(
    f'<span><i style="background:{c}"></i>{lab}</span>' for c, lab in
    [('#8fd0f5', 'イーグル以下'), ('#cdeffd', 'バーディ'), ('#ffffff', 'パー'),
     ('#fdf0b8', 'ボギー'), ('#ffd9a8', 'ダボ'), ('#ffc7c7', 'トリ以上')]) + '</div>')

parts.append('<h2>ホール別ショットマップ（衛星写真）</h2>')
parts.append('<p style="margin:-4px 0 10px">マップはタップ／クリックで全画面表示（ピンチで拡大できます）。</p>')
parts.append('<div class="grid">')
for i in range(18):
    n = i + 1
    seg = half_names[0] if n <= 9 else half_names[1]
    memo_main, memo_next = split_next(memos.get(n, ''))
    memo = esc(memo_main)
    memo_html = f'<div class="memo"><span class="memo-label">メモ</span> {memo}</div>' if memo else ''
    memo_next_html = (f'<div class="memo-next"><span class="memo-label">次回へのメモ</span> {esc(memo_next)}</div>'
                      if memo_next else '')
    badges = hole_badges(i)
    par_v = hj['pars'][i]; yd_v = hj['yards'][i]; sc_v = hj['scores'][i]; pt_v = hj['putts'][i]
    par_s = f'Par{par_v}' if par_v is not None else 'Par−'
    yd_s = f'{yd_v}y' if yd_v is not None else '−y'
    sc_s = str(sc_v) if sc_v is not None else '—'
    hs_bg = diff_bg(sc_v, par_v)
    hs_style = f' style="background:{hs_bg};padding:0 8px;border-radius:6px"' if hs_bg else ''
    pt_s = f'({pt_v})' if pt_v is not None else '(−)'
    shot_spans = []
    for s in hj['shots'][i]:
        label = esc(s['club'])
        if s.get('res'):
            label += ' ' + esc(s['res'])
        if s.get('isBunker'):
            label += '（バンカー）'
        if s.get('ob'):
            label += '（OB）'
        if s.get('pen'):
            label += '（ペナ）'
        if s.get('pre4'):
            label += '（プレ4）'
        # ハザードの打はその打全体に色を付ける（2026-12-14決定。MyGolf v0.7.54と同色：
        # ペナ＝橙 #e67e22、OB・プレ4＝赤 #c02828、バンカー＝金 #b59a55。優先度は赤＞橙＞金。
        # プレ4はOBと同じ扱いのため別クラスなし）
        cls = 'shot-ob' if (s.get('ob') or s.get('pre4')) else ('shot-pen' if s.get('pen') else ('shot-bk' if s.get('isBunker') else ''))
        shot_spans.append(f'<span class="{cls}">{label}</span>' if cls else f'<span>{label}</span>')
    b64, w, hh2 = hole_image(holes_map[i])
    parts.append(f'''<div class="hole"><img src="data:image/jpeg;base64,{b64}" alt="H{n}">
<div class="cap"><b>H{n}</b>{badges} {par_s} <span class="yd">{yd_s}</span>
<div class="hole-score-line"><span class="hole-score"{hs_style}>{sc_s}</span> <span class="hole-putts">{pt_s}</span></div>
<div class="shots">{''.join(shot_spans)}</div>
{memo_html}{memo_next_html}</div></div>''')
    print(f'H{n} image done ({w}x{hh2})', file=sys.stderr)
parts.append('</div>')

from collections import defaultdict
def _norm_club(c):
    return (c or '').replace('i', 'I').replace('°', '°')
_cstats = defaultdict(list)
for hi, e in enumerate(holes_map):
    # MyGolfの非パットショット（PTを除く。PT外はクラブショットとして残す）を
    # Garmin検出と順に突き合わせ、ペナルティ／OBのショットとその直後の打ち直しは集計から外す。
    # 突き合わせはクラブ名一致を優先し、なければ順番で取る。
    mg = [s for s in (hj['shots'][hi] if hi < len(hj['shots']) else []) if s.get('club') != 'PT']
    used = [False] * len(mg)
    prev_pen_ob = False  # 直前ショットが pen/ob なら次ショットは打ち直し（after_pen）。連続ペナルティは連鎖
    for s in e['shots']:
        if s['kind'] not in ('id', 'ref') and not (s['kind'] == 'unknown' and '/' not in s['club']):
            continue
        match = None
        for j, m in enumerate(mg):
            if not used[j] and _norm_club(m.get('club')) == _norm_club(s['club']):
                match = j
                break
        if match is None:
            for j, m in enumerate(mg):
                if not used[j]:
                    match = j
                    break
        is_pen_ob = False
        if match is not None:
            used[match] = True
            is_pen_ob = bool(mg[match].get('pen') or mg[match].get('ob'))
        if is_pen_ob:
            prev_pen_ob = True
            continue
        if prev_pen_ob:
            prev_pen_ob = False
            continue  # after_pen：ペナルティ／OB直後の打ち直しは除外（v0.7.73・タスク4-16）
        if s['dist'] < 10:
            continue
        _cstats[s['club']].append(s['dist'])
parts.append('<h2>クラブ別実測飛距離（このラウンド、GPS直線距離）</h2><div style="overflow-x:auto"><table>')
parts.append('<tr><th>クラブ</th><th>本数</th><th>平均(yd)</th><th>最大(yd)</th></tr>')
for c in ['1W', '5W', '5H', '6I', '7I', '8I', '9I', 'W', '50°', '54°', '58°', 'ChipR']:
    if c in _cstats:
        v = _cstats[c]
        parts.append(f'<tr><td>{c}</td><td>{len(v)}</td><td>{round(sum(v) / len(v))}</td><td>{max(v)}</td></tr>')
parts.append('</table></div>')
parts.append('<p style="margin:-4px 0 10px">ペナルティ／OBのショットとその直後の打ち直し、10yd未満の誤検出は集計から除外しています（マップ上の表示はそのまま）。</p>')
parts.append('''</div>
<div class="viewer" id="viewer"><button class="x" id="viewerx">✕</button><img id="viewerimg" alt="拡大マップ"></div>
<script>
 const v = document.getElementById('viewer'), vi = document.getElementById('viewerimg');
 document.querySelectorAll('.hole img').forEach(im => {
   im.addEventListener('click', () => { vi.src = im.src; v.classList.add('open'); v.scrollTop = 0; });
 });
 const close = () => v.classList.remove('open');
 document.getElementById('viewerx').addEventListener('click', close);
 v.addEventListener('click', e => { if (e.target === v) close(); });
 const cw = document.querySelector('.cardwrap'), fxo = document.querySelectorAll('.card .fxo');
 if (cw && fxo.length) {
   const onScroll = () => {
     const stuck = fxo[0].getBoundingClientRect().left <= cw.getBoundingClientRect().left + parseFloat(getComputedStyle(fxo[0]).left) + 1;
     fxo.forEach(c => c.classList.toggle('stuck', stuck));
   };
   cw.addEventListener('scroll', onScroll, {passive: true});
   window.addEventListener('resize', onScroll);
   onScroll();
 }
</script></body></html>''')

outpath = os.path.join(BASE, OUTNAME)
open(outpath, 'w').write(''.join(parts))
print('written', outpath, os.path.getsize(outpath), 'bytes')
