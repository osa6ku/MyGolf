#!/usr/bin/env python3
"""Device record fetcher for MyGolf v0.7.66 Part 1 (read-only, no GAS writes).

For a given JST date (a golf round day), fetches:
  - distance_km : from Garmin scorecard detail `distanceWalked` (m).
                  If the day has 2 golf activities, sums their distances.
  - hr_out / hr_in / hr_max : from the golf activity's HR time series
                  (get_activity_details), split at the end of hole 9
                  (last shot time of hole 9 from golf_shots raw JSON;
                  falls back to the midpoint of start/end).
  - temp_am / temp_pm / hum_am / hum_pm : from Open-Meteo archive API
                  (hourly temperature_2m / relative_humidity_2m at the
                  course lat/lon), AM = round start..12:00, PM = 12:00..end.
                  Values are min-max ranges, e.g. "8-12" / "92-98".

Output: raw/<date>/device_record.json

Usage: fetch_device_record.py --date YYYY-MM-DD [--date ...]
Auth: same token file as fetch_golf.py (~/.garminconnect/garmin_tokens.json).
"""
import argparse, json, os, sys
from datetime import datetime, timezone, timedelta
from pathlib import Path
import urllib.request

HOME = Path.home()
CLOUD_DIR = Path(os.environ.get("GARMIN_CLOUD_DIR",
                                str(HOME / 'workspace' / 'garmin-cloud')))
TOKEN_PATH = Path(os.environ.get("GARMIN_TOKEN_FILE",
                                 str(HOME / '.garminconnect' / 'garmin_tokens.json')))
RAW_BASE = CLOUD_DIR / 'raw'
JST = timezone(timedelta(hours=9))


def log(msg):
    print(f"{datetime.now(JST).strftime('%Y-%m-%d %H:%M:%S')} {msg}", flush=True)


def parse_iso(s):
    return datetime.fromisoformat(s.replace('Z', '+00:00'))


def fmt_range(vals):
    """[8.1, 11.9, ...] -> '8-12' (rounded, min-max)."""
    if not vals:
        return None
    lo, hi = min(vals), max(vals)
    lo_r, hi_r = round(lo), round(hi)
    return f"{lo_r}-{hi_r}" if lo_r != hi_r else f"{lo_r}"


def load_scorecard(date):
    d = RAW_BASE / date
    for f in sorted(d.glob('golf_scorecard_*.json')):
        sc = json.loads(f.read_text())
        det = sc['scorecardDetails'][0]['scorecard']
        snap = sc['courseSnapshots'][0]
        return det, snap
    return None, None


def hole9_split_time(date):
    """End-of-front-nine time from shots raw JSON (last shot of hole 9)."""
    d = RAW_BASE / date
    for f in sorted(d.glob('golf_shots_*.json')):
        shots = json.loads(f.read_text())
        times = []
        for h in shots.get('holeShots', []):
            if h.get('holeNumber') == 9:
                for s in h.get('shots', []):
                    ms = s.get('shotTime')
                    if ms:
                        times.append(datetime.fromtimestamp(
                            ms / 1000, tz=timezone.utc))
        if times:
            return max(times)
    return None


def fetch_activity_hr(client, date, start_dt, end_dt):
    """Find golf activities on the date; return (distance_km, hr_out, hr_in, hr_max).

    distance comes from the scorecard (distanceWalked), not the activity,
    because the activity distance for golf is the sum of shot distances.
    HR comes from the activity detail metrics time series.
    """
    acts = client.get_activities_fordate(date)
    if isinstance(acts, dict):
        acts = acts.get('ActivitiesForDay') or []
        if isinstance(acts, dict):  # response wrapper {payload: [...]}
            acts = acts.get('payload') or []
    golf = []
    for a in acts:
        t = (a.get('activityType') or {}).get('typeKey') or ''
        name = a.get('activityName') or ''
        if t == 'golf' or 'ゴルフ' in name or 'Golf' in name:
            golf.append(a)
    log(f'{date}: {len(golf)} golf activities found')
    if not golf:
        return None
    split = hole9_split_time(date)
    if split is None:
        split = start_dt + (end_dt - start_dt) / 2
        log(f'{date}: no hole-9 time, split at midpoint {split}')
    else:
        log(f'{date}: front/back split at hole-9 end {split}')
    hr_out, hr_in, hr_max = [], [], None
    total_dist_m = 0.0
    for a in golf:
        aid = a.get('activityId')
        det = client.get_activity_details(aid)
        metrics = det.get('activityDetailMetrics') or []
        descs = det.get('metricDescriptors') or []
        hr_idx = next((i for i, dsc in enumerate(descs)
                       if dsc.get('key') in ('directHeartRate', 'heartRate')),
                      None)
        ts_idx = next((i for i, dsc in enumerate(descs)
                       if dsc.get('key') == 'directTimestamp'), None)
        if hr_idx is None:
            log(f'{date}: activity {aid} has no heartRate metric')
            continue
        for m in metrics:
            vals = m.get('metrics') or []
            if len(vals) <= hr_idx or vals[hr_idx] is None:
                continue
            t = None
            if ts_idx is not None and len(vals) > ts_idx and vals[ts_idx]:
                t = datetime.fromtimestamp(vals[ts_idx] / 1000, tz=timezone.utc)
            elif m.get('directTimestamp'):
                t = parse_iso(m['directTimestamp'])
            hr = vals[hr_idx]
            hr_max = hr if hr_max is None or hr > hr_max else hr_max
            if t is None:
                continue
            (hr_out if t <= split else hr_in).append(hr)
        # activity distance is NOT used (golf activity distance = shot sum)
    def avg(xs):
        return round(sum(xs) / len(xs)) if xs else None
    return {
        'hr_out': avg(hr_out), 'hr_in': avg(hr_in),
        'hr_max': int(hr_max) if hr_max is not None else None,
        'hr_n_out': len(hr_out), 'hr_n_in': len(hr_in),
    }


def fetch_weather(lat, lon, date, start_dt, end_dt):
    url = ('https://archive-api.open-meteo.com/v1/archive'
           f'?latitude={lat:.4f}&longitude={lon:.4f}'
           f'&start_date={date}&end_date={date}'
           '&hourly=temperature_2m,relative_humidity_2m&timezone=Asia%2FTokyo')
    with urllib.request.urlopen(url, timeout=60) as r:
        data = json.loads(r.read())
    hourly = data.get('hourly') or {}
    times = hourly.get('time') or []
    temps = hourly.get('temperature_2m') or []
    hums = hourly.get('relative_humidity_2m') or []
    noon = datetime.combine(start_dt.date(), datetime.min.time(),
                            tzinfo=JST).replace(hour=12)
    am_t, pm_t, am_h, pm_h = [], [], [], []
    for ts, tp, hu in zip(times, temps, hums):
        if tp is None:
            continue
        t = datetime.fromisoformat(ts).replace(tzinfo=JST)
        if t < start_dt or t > end_dt:
            continue
        if t < noon:
            am_t.append(tp)
            if hu is not None:
                am_h.append(hu)
        else:
            pm_t.append(tp)
            if hu is not None:
                pm_h.append(hu)
    return {
        'temp_am': fmt_range(am_t), 'temp_pm': fmt_range(pm_t),
        'hum_am': fmt_range(am_h), 'hum_pm': fmt_range(pm_h),
        'weather_hours_am': len(am_t), 'weather_hours_pm': len(pm_t),
    }


def gas_url():
    import re
    env = os.environ.get("GAS_URL", "").strip()
    if env:
        return env
    gas_file = Path(os.environ.get("GAS_URL_FILE",
                                   str(HOME / 'workspace' / 'mygolf' / 'GAS_URL.txt')))
    txt = gas_file.read_text()
    m = re.search(r'https://\S+', txt)
    return m.group(0) if m else None


def post_device_to_gas(rec):
    """Step 3 用：GAS の saveDeviceRecord へデバイス記録を書き込む。
    書き込み前に GET getRound で現状を確認し、round_id が存在する時のみ送る。
    Step 2 では GAS 未デプロイのため使わない（--post を付けた時のみ実行）。
    """
    import requests
    url = gas_url()
    if not url:
        log('WARN GAS URL not found, skip post')
        return False
    rid = None
    try:
        rows = requests.get(url, params={'action': 'getRounds'},
                            timeout=120).json().get('rounds') or []
        hit = [x for x in rows if str(x.get('date')) == rec['date']]
        if len(hit) != 1:
            log(f"WARN {rec['date']}: rounds={len(hit)}, skip post")
            return False
        rid = hit[0].get('round_id')
        cur = requests.get(url, params={'action': 'getRound', 'id': rid},
                           timeout=120).json().get('record') or {}
        if (cur.get('device') or {}).get('distance_km') is not None:
            log(f"{rec['date']}: device already stored for {rid}, skip post")
            return False
    except Exception as e:
        log(f'WARN pre-check failed for {rec["date"]}: {type(e).__name__}: {e}')
        return False
    dev = {k: rec[k] for k in
           ('distance_km', 'hr_out', 'hr_in', 'hr_max',
            'temp_am', 'temp_pm', 'hum_am', 'hum_pm')}
    r = requests.post(url, json={'action': 'saveDeviceRecord',
                                 'round_id': rid, 'device': dev},
                      timeout=120)
    d = r.json()
    if not d.get('ok'):
        log(f"ERROR post {rec['date']}: {d.get('error')}")
        return False
    log(f"{rec['date']}: device posted to GAS for {rid}")
    return True


def process(client, date):
    det, snap = load_scorecard(date)
    if det is None:
        log(f'{date}: no scorecard raw JSON, skip')
        return None
    start_dt = parse_iso(det['startTime'])
    end_dt = parse_iso(det['endTime'])
    dist_m = det.get('distanceWalked')
    distance_km = round(dist_m / 1000, 1) if dist_m else None
    log(f'{date}: {snap["name"]} {start_dt} - {end_dt} '
        f'distanceWalked={dist_m}m')
    hr = fetch_activity_hr(client, date, start_dt, end_dt) or {}
    lat = snap['lat'] / 1e6
    lon = snap['lon'] / 1e6
    wx = fetch_weather(lat, lon, date, start_dt, end_dt)
    rec = {
        'date': date,
        'course': snap['name'],
        'start': det.get('formattedStartTime'),
        'end': det.get('formattedEndTime'),
        'distance_km': distance_km,
        'hr_out': hr.get('hr_out'), 'hr_in': hr.get('hr_in'),
        'hr_max': hr.get('hr_max'),
        'temp_am': wx['temp_am'], 'temp_pm': wx['temp_pm'],
        'hum_am': wx['hum_am'], 'hum_pm': wx['hum_pm'],
        '_debug': {'hr_n_out': hr.get('hr_n_out'), 'hr_n_in': hr.get('hr_n_in'),
                   'weather_hours_am': wx['weather_hours_am'],
                   'weather_hours_pm': wx['weather_hours_pm'],
                   'lat': lat, 'lon': lon},
    }
    out = RAW_BASE / date / 'device_record.json'
    out.write_text(json.dumps(rec, ensure_ascii=False, indent=1))
    log(f'{date}: -> {out}\n  {json.dumps(rec, ensure_ascii=False)}')
    return rec


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--date', action='append', required=True)
    ap.add_argument('--post', action='store_true',
                    help='Step 3: POST the device record to GAS '
                         '(requires deployed v0.7.66 GAS; off by default)')
    a = ap.parse_args()
    if not TOKEN_PATH.exists():
        log('ERROR token file missing')
        return 2
    from garminconnect import Garmin
    from garminconnect import GarminConnectAuthenticationError as AuthError
    try:
        client = Garmin()
        client.login(tokenstore=str(TOKEN_PATH))
    except AuthError:
        log('ERROR authentication failed')
        return 3
    log('logged in (token)')
    for date in a.date:
        try:
            rec = process(client, date)
            if rec and a.post:
                post_device_to_gas(rec)
        except Exception as e:
            log(f'ERROR {date}: {type(e).__name__}: {e}')
    return 0


if __name__ == '__main__':
    sys.exit(main())
