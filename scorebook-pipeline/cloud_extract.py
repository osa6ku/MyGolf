#!/usr/bin/env python3
"""Convert Garmin Connect golf JSON to the FIT-derived intermediate format.

Input: a raw dir with golf_shots_<id>.json (+ golf_scorecard_<id>.json as
pin fallback) as saved by fetch_golf.py.
Output: shots_raw.json + pins.json in the same format extract_shots.py
produces from a scorecard FIT file — except `f12`, which has no cloud
equivalent and is unused downstream, so it is omitted (design §4-2).

Field mapping (design §4-2):
  hole      <- shots[].holeNumber
  time      <- shots[].shotTime (epoch ms) + shotTimeZoneOffset (ms);
               offset missing -> JST (+9h) fallback
  club      <- shots[].clubId (0 = unanswered), same numeric ID system as FIT f7
  dist_yd   <- round(meters * 1.0936); haversine from coords if meters missing
  start/end <- startLoc/endLoc lat/lon (semicircles -> degrees, 6 dp)
  pin       <- holeShots[].pinPosition (full precision, like FIT pins)

Usage:
  cloud_extract.py <raw-dir> <out-dir> [--exclude <excluded_practice.json>]
  --exclude drops shots matching the given practice-shot file
  (hole/time/club) and reports how many were dropped.

Exit codes: 0 ok, 1 input error.
"""
import argparse, datetime, json, math, sys
from pathlib import Path

CLUBS = {869: '1W', 871: '5W', 391: '5H', 877: '6I', 878: '7I', 879: '8I',
         880: '9I', 881: 'W', 882: '50°', 883: '54°', 884: '58°', 792: 'ChipR'}
JST_OFFSET_MS = 9 * 3600 * 1000


def sc2deg(v):
    return v * 180.0 / 2 ** 31


def hav_yd(a, b):
    R = 6371000.0
    la1, lo1, la2, lo2 = map(math.radians, (a[0], a[1], b[0], b[1]))
    h = math.sin((la2 - la1) / 2) ** 2 + math.cos(la1) * math.cos(la2) * math.sin((lo2 - lo1) / 2) ** 2
    return 2 * R * math.asin(math.sqrt(h)) * 1.0936


def shot_time_str(shot):
    ms = shot.get('shotTime')
    if ms is None:
        return None
    off = shot.get('shotTimeZoneOffset')
    if off is None:
        off = JST_OFFSET_MS
    dt = datetime.datetime.fromtimestamp((ms + off) / 1000.0, datetime.timezone.utc)
    return dt.strftime('%H:%M:%S')


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('raw_dir')
    ap.add_argument('out_dir')
    ap.add_argument('--exclude', default=None,
                    help='excluded_practice.json: drop matching shots')
    a = ap.parse_args()

    raw = Path(a.raw_dir)
    shots_files = sorted(raw.glob('golf_shots_*.json'))
    if not shots_files:
        print('ERROR: no golf_shots_*.json in', raw, file=sys.stderr)
        return 1
    shots_doc = json.loads(shots_files[0].read_text())
    sc_files = sorted(raw.glob('golf_scorecard_*.json'))
    sc_doc = json.loads(sc_files[0].read_text()) if sc_files else {}

    # Pin fallback from the scorecard (same values as holeShots pinPosition).
    sc_pins = {}
    try:
        for h in sc_doc['scorecardDetails'][0]['scorecard']['holes']:
            if h.get('pinPositionLat') is not None:
                sc_pins[h['number']] = [sc2deg(h['pinPositionLat']),
                                        sc2deg(h['pinPositionLon'])]
    except (KeyError, IndexError, TypeError):
        pass

    excluded = set()
    if a.exclude:
        ex = json.loads(Path(a.exclude).read_text())
        for e in ex:
            # Match on (hole, time, club) only: dist_yd can differ by 1yd
            # between FIT haversine and cloud meters rounding (e.g. the
            # 12-11 10:09:37 practice shot: FIT 138yd vs cloud 139yd).
            excluded.add((e.get('hole'), e.get('time'), e.get('club')))

    shots, pins = [], {}
    unknown_clubs = {}
    dropped = 0
    for hs in shots_doc.get('holeShots', []):
        hole = hs['holeNumber']
        pin = hs.get('pinPosition')
        if pin and pin.get('lat') is not None:
            pins[hole] = [sc2deg(pin['lat']), sc2deg(pin['lon'])]
        elif hole in sc_pins:
            pins[hole] = sc_pins[hole]
        for s in hs.get('shots', []):
            start = [round(sc2deg(s['startLoc']['lat']), 6),
                     round(sc2deg(s['startLoc']['lon']), 6)]
            end = [round(sc2deg(s['endLoc']['lat']), 6),
                   round(sc2deg(s['endLoc']['lon']), 6)]
            meters = s.get('meters')
            dist = round(meters * 1.0936) if meters is not None else round(hav_yd(start, end))
            shot = {
                'hole': hole,
                'time': shot_time_str(s),
                'club': s.get('clubId', 0),
                'dist_yd': dist,
                'start': start,
                'end': end,
            }
            key = (shot['hole'], shot['time'], shot['club'])
            if key in excluded:
                dropped += 1
                continue
            shots.append(shot)
            cid = shot['club']
            if cid and (cid % 1000) not in CLUBS:
                unknown_clubs.setdefault(cid, 0)
                unknown_clubs[cid] += 1

    shots.sort(key=lambda s: (s['hole'], s['time'] or ''))
    out = Path(a.out_dir)
    out.mkdir(parents=True, exist_ok=True)
    (out / 'shots_raw.json').write_text(json.dumps(shots, ensure_ascii=False, indent=1))
    (out / 'pins.json').write_text(
        json.dumps({str(k): v for k, v in sorted(pins.items())}, ensure_ascii=False, indent=1))
    print(f'{len(shots)} shots, {len(pins)} pins -> {out}')
    if dropped:
        print(f'excluded {dropped} practice shot(s) via --exclude')
    for cid, n in sorted(unknown_clubs.items()):
        print(f'WARN unknown club_id {cid} ({n} shot(s)): not in CLUBS table',
              file=sys.stderr)
    return 0


if __name__ == '__main__':
    sys.exit(main())
