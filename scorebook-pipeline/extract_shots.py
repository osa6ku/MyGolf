#!/usr/bin/env python3
"""Extract Garmin golf shots from a SCORECARD FIT file (file_id type 38).

Pipeline reverse-engineered from the 2026-11-20 round and verified to
reproduce shots_2026-11-20.json from GBK92304.fit exactly (47/47 on
hole/time/club/f12/coords; 46/47 on dist_yd — the H14 145 vs computed 144
case is a 1-yd anomaly in the original, likely a hand edit).

Message layout (Garmin proprietary, decoded via fitparse raw fields):
  unknown_194 = one shot:  f253 timestamp(FIT epoch), f1 hole number,
    f2/f3 start lat/lon (semicircles), f4/f5 end lat/lon, f6 ?, f7 club id
    (0 = Club Prompt unanswered), f12 ? (copied verbatim as "f12"), f0/f9/f26 = 0
  unknown_193 = one hole:  f0 hole number, f4/f5 pin lat/lon (semicircles),
    f2 par
  unknown_192 = one hole scorecard row (not needed here)

Activity FIT files (file_id type 'activity', e.g. Garmin Connect
"Export Original") do NOT contain these messages — only GPS records.
Running this on an activity FIT yields zero shots, which is the correct
extraction result for that file type.

Usage: extract_shots.py SCORECARD.fit [--offset N] [--out shots.json]
  --offset N: add N to hole numbers (for a separate 9-hole back-nine
  scorecard file whose holes are numbered 1-9 -> 10-18).
"""
import argparse, datetime, json, math, sys
from fitparse import FitFile

CLUBS = {869: '1W', 871: '5W', 391: '5H', 877: '6I', 878: '7I', 879: '8I',
         880: '9I', 881: 'W', 882: '50°', 883: '54°', 884: '58°'}
FIT_EPOCH = 631065600  # 1989-12-31 UTC


def fields(msg):
    return {fld.def_num: fld.value for fld in msg.fields}


def sc2deg(v):
    return v * 180.0 / 2**31


def hav_yd(a, b):
    R = 6371000.0
    la1, lo1, la2, lo2 = map(math.radians, (a[0], a[1], b[0], b[1]))
    h = math.sin((la2 - la1) / 2) ** 2 + math.cos(la1) * math.cos(la2) * math.sin((lo2 - lo1) / 2) ** 2
    return 2 * R * math.asin(math.sqrt(h)) * 1.0936


def extract(path, offset=0):
    fit = FitFile(path)
    shots, pins = [], {}
    for m in fit.get_messages('unknown_194'):
        g = fields(m)
        if g.get(2) is None or g.get(253) is None:
            continue
        start = [round(sc2deg(g[2]), 6), round(sc2deg(g[3]), 6)]
        end = [round(sc2deg(g[4]), 6), round(sc2deg(g[5]), 6)]
        ts = g[253] + FIT_EPOCH + 9 * 3600  # JST
        shots.append({
            'hole': g[1] + offset,
            'time': datetime.datetime.utcfromtimestamp(ts).strftime('%H:%M:%S'),
            'club': g[7],
            'dist_yd': round(hav_yd(start, end)),
            'f12': g[12],
            'start': start,
            'end': end,
        })
    for m in fit.get_messages('unknown_193'):
        g = fields(m)
        if g.get(4) is not None:
            # pins keep full float precision (the 2026-11-20 shotmap did);
            # only shot start/end coords were rounded to 6 dp
            pins[g[0] + offset] = [sc2deg(g[4]), sc2deg(g[5])]
    return shots, pins


def norm_club(name):
    """MyGolf表記 -> Garmin表記 (9i -> 9I)."""
    return name.replace('i', 'I')


def label_shots(shots, mygolf_holes):
    """Attach shotmap-style {club, kind} labels to extracted shots.

    Deterministic approximation of the manual curation done on 2026-11-20:
      kind 'id'      club id known and consistent with MyGolf order
      kind 'ref'     club id 0, but the shot aligns 1:1 with a MyGolf shot
      kind 'unknown' ambiguous: label is '/'-joined candidates
                     (remaining MyGolf candidates, or 'MyGolf/ID' on conflict)
    MyGolf candidates = the hole's shot list excluding 'PT' (on-green putts
    are never AutoShot-detected). 'PT外' stays a candidate.
    Ambiguous holes still need the manual pass the 2026-11-20 book got.
    """
    by_hole = {}
    for s in shots:
        by_hole.setdefault(s['hole'], []).append(s)
    out = {}
    for hole, gs in by_hole.items():
        cands = [x['club'] for x in mygolf_holes['shots'][hole - 1] if x['club'] != 'PT']
        ptr = 0
        labeled = []
        for i, s in enumerate(gs):
            cid = s['club']
            idname = CLUBS.get(cid % 1000) if cid else None
            cand = norm_club(cands[ptr]) if ptr < len(cands) else None
            last = (i == len(gs) - 1)
            if cid and cand and idname == cand:
                labeled.append((idname, 'id')); ptr += 1
            elif cid and cand and idname != cand:
                # look ahead: if the ID name matches a candidate within the
                # next 2, trust the ID and skip the skipped MyGolf entries
                ahead = [norm_club(c) for c in cands[ptr + 1:ptr + 3]]
                if idname in ahead:
                    ptr += 1 + ahead.index(idname) + 1
                    labeled.append((idname, 'id'))
                else:
                    labeled.append((f'{cand}/{idname}', 'unknown')); ptr += 1
            elif cid:
                labeled.append((idname, 'id'))
            else:  # club id 0 (Club Prompt unanswered)
                remaining = [norm_club(c) for c in cands[ptr:]]
                if len(remaining) == len(gs) - i and remaining:
                    labeled.append((remaining[0], 'ref')); ptr += 1
                elif last and remaining:
                    labeled.append(('/'.join(remaining), 'unknown')); ptr = len(cands)
                elif remaining:
                    labeled.append((remaining[0], 'ref')); ptr += 1
                else:
                    labeled.append(('?', 'unknown'))
            s2 = dict(s)
            s2['label'], s2['kind'] = labeled[-1]
            out.setdefault(hole, []).append(s2)
    return out


if __name__ == '__main__':
    ap = argparse.ArgumentParser()
    ap.add_argument('fit')
    ap.add_argument('--offset', type=int, default=0)
    ap.add_argument('--out')
    a = ap.parse_args()
    shots, pins = extract(a.fit, a.offset)
    print(f'{a.fit}: {len(shots)} shots, {len(pins)} pins', file=sys.stderr)
    if a.out:
        json.dump(shots, open(a.out, 'w'), ensure_ascii=False, indent=1)
