#!/usr/bin/env python3
"""Garmin Connect golf fetcher (production) — read-only.

Detects newly completed golf rounds via garminconnect and saves the raw
JSON responses. Does NOT touch the production pipeline (MyGolf /
garmin-review / ShotDistances) beyond saving raw JSON under
~/workspace/garmin-cloud/raw/<date>/ and updating state.json.

Auth: token file ~/.garminconnect/garmin_tokens.json (0700 dir, 0600 file),
created once on the user's Mac and copied here. No password is read or
stored anywhere in this script; login() refreshes the token automatically
while the refresh token lives. If the token is missing or rejected, the
script exits non-zero so the cron run can report "re-login needed".
No token or credential value is ever printed or logged.

Usage:
  fetch_golf.py                  # auto-detect new completed rounds
  fetch_golf.py --scorecard-id N # fetch one scorecard (manual)
  fetch_golf.py --date YYYY-MM-DD# fetch the round of that JST date
  fetch_golf.py --limit N        # summary page size (default 5)

Exit codes:
  0  ok (including "no new rounds")
  2  token file missing
  3  authentication failed (token rejected / MFA required)
  4  fetch / network failure
"""
import argparse, json, os, re, sys
from datetime import datetime, timezone, timedelta
from pathlib import Path

HOME = Path.home()
CLOUD_DIR = Path(os.environ.get("GARMIN_CLOUD_DIR",
                                str(HOME / 'workspace' / 'garmin-cloud')))
TOKEN_PATH = Path(os.environ.get("GARMIN_TOKEN_FILE",
                                 str(HOME / '.garminconnect' / 'garmin_tokens.json')))
STATE_PATH = CLOUD_DIR / 'state.json'
RAW_BASE = CLOUD_DIR / 'raw'
GAS_URL_FILE = Path(os.environ.get("GAS_URL_FILE",
                                   str(HOME / 'workspace' / 'mygolf' / 'GAS_URL.txt')))
JST = timezone(timedelta(hours=9))

EXIT_OK = 0
EXIT_NO_TOKEN = 2
EXIT_AUTH = 3
EXIT_FETCH = 4


def log(msg):
    print(f"{datetime.now(JST).strftime('%Y-%m-%d %H:%M:%S')} {msg}", flush=True)


def load_state():
    if STATE_PATH.exists():
        try:
            return json.loads(STATE_PATH.read_text())
        except Exception:
            log('WARN state.json unreadable, starting fresh')
    return {'last_scorecard_id': None, 'last_date': None, 'rounds': {}}


def save_state(state):
    STATE_PATH.write_text(json.dumps(state, ensure_ascii=False, indent=1))


def jst_date(iso_utc):
    """'2026-12-12T00:41:03.000Z' -> '2026-12-12' (JST)."""
    dt = datetime.fromisoformat(iso_utc.replace('Z', '+00:00'))
    return dt.astimezone(JST).strftime('%Y-%m-%d')


def gas_url():
    env = os.environ.get("GAS_URL", "").strip()
    if env:
        return env
    txt = GAS_URL_FILE.read_text()
    m = re.search(r'https://\S+', txt)
    return m.group(0) if m else None


def lookup_mygolf_round(date):
    """Best-effort: find the MyGolf round_id for a JST date via GAS getRounds.

    Returns (round_id or None, 'ready'|'pending-mygolf'|'pending-multi').
    Never raises; any failure leaves the round pending for a later run.
    """
    try:
        import requests
        url = gas_url()
        if not url:
            return None, 'pending-mygolf'
        for attempt in range(2):
            try:
                r = requests.get(url, params={'action': 'getRounds'}, timeout=120)
                d = r.json()
                break
            except Exception:
                if attempt == 1:
                    raise
        rows = d.get('rounds') or d.get('entries') or []
        hits = [x for x in rows if str(x.get('date')) == date]
        if len(hits) == 1:
            rid = hits[0].get('round_id') or hits[0].get('roundId') or hits[0].get('id')
            return (rid, 'ready') if rid else (None, 'pending-mygolf')
        if len(hits) == 0:
            return None, 'pending-mygolf'
        return None, 'pending-multi'
    except Exception as e:
        log(f'WARN MyGolf lookup failed for {date}: {type(e).__name__}')
        return None, 'pending-mygolf'


def save_raw(date, scorecard_id, summary, detail, shots, clubs):
    d = RAW_BASE / date
    d.mkdir(parents=True, exist_ok=True)
    (d / 'golf_summary.json').write_text(
        json.dumps(summary, ensure_ascii=False, indent=1))
    (d / f'golf_scorecard_{scorecard_id}.json').write_text(
        json.dumps(detail, ensure_ascii=False, indent=1))
    (d / f'golf_shots_{scorecard_id}.json').write_text(
        json.dumps(shots, ensure_ascii=False, indent=1))
    (d / 'golf_club_stats.json').write_text(
        json.dumps(clubs, ensure_ascii=False, indent=1))
    return d


def fetch_one(client, state, summary, scorecard_id):
    cards = summary.get('scorecardSummaries') or []
    card = next((c for c in cards if str(c.get('id')) == str(scorecard_id)), None)
    if card is None:
        # The requested id is outside the summary page; fetch detail directly.
        card = {'id': scorecard_id}
    date = jst_date(card['startTime']) if card.get('startTime') else None
    detail = client.get_golf_scorecard(scorecard_id)
    shots = client.get_golf_shot_data(scorecard_id)
    clubs = client.get_golf_club_stats()
    if date is None:
        sc = detail.get('scorecardDetails', [{}])[0].get('scorecard', {})
        date = jst_date(sc['startTime']) if sc.get('startTime') else 'unknown'
    raw_dir = save_raw(date, scorecard_id, summary, detail, shots, clubs)
    nshots = sum(len(h.get('shots', [])) for h in shots.get('holeShots', []))
    log(f'fetched scorecard {scorecard_id} ({date}): {nshots} shots -> {raw_dir}')
    rid, status = lookup_mygolf_round(date)
    state['rounds'][str(scorecard_id)] = {
        'date': date,
        'course': card.get('courseName') or '',
        'status': status,
        'round_id': rid,
    }
    if state.get('last_date') is None or date > state['last_date']:
        state['last_date'] = date
        state['last_scorecard_id'] = int(scorecard_id)
    save_state(state)
    log(f'scorecard {scorecard_id}: status={status}'
        + (f' round_id={rid}' if rid else ''))
    return date


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--limit', type=int, default=5)
    ap.add_argument('--scorecard-id', type=int, default=None)
    ap.add_argument('--date', default=None, help='JST date YYYY-MM-DD')
    a = ap.parse_args()

    if not TOKEN_PATH.exists():
        log('ERROR token file missing: ~/.garminconnect/garmin_tokens.json '
            '(re-login on the Mac and copy the file)')
        return EXIT_NO_TOKEN

    try:
        from garminconnect import Garmin
        from garminconnect import (
            GarminConnectAuthenticationError as AuthError)
    except ImportError as e:
        log(f'ERROR cannot import garminconnect: {e}')
        return EXIT_FETCH

    state = load_state()
    try:
        client = Garmin()
        client.login(tokenstore=str(TOKEN_PATH))
    except AuthError:
        log('ERROR authentication failed: token rejected or MFA required. '
            'Re-login on the Mac and copy the token file.')
        return EXIT_AUTH
    except Exception as e:
        log(f'ERROR login failed: {type(e).__name__}: {e}')
        return EXIT_AUTH
    log('logged in (token)')

    try:
        summary = client.get_golf_summary(start=0, limit=a.limit)
    except Exception as e:
        log(f'ERROR get_golf_summary failed: {type(e).__name__}: {e}')
        return EXIT_FETCH

    cards = summary.get('scorecardSummaries') or []
    if a.scorecard_id is not None:
        fetch_one(client, state, summary, a.scorecard_id)
        return EXIT_OK

    if a.date is not None:
        target = next((c for c in cards
                       if c.get('startTime') and jst_date(c['startTime']) == a.date), None)
        if target is None:
            log(f'no scorecard found for {a.date} in the last {a.limit}')
            return EXIT_OK
        fetch_one(client, state, summary, target['id'])
        return EXIT_OK

    # Auto-detect: completed 18-hole rounds not yet in state.
    new = []
    for c in cards:
        sid = c.get('id')
        if sid is None or str(sid) in state['rounds']:
            continue
        if c.get('roundInProgress'):
            continue
        if c.get('holesCompleted') != 18:
            log(f'skip scorecard {sid}: holesCompleted={c.get("holesCompleted")}')
            continue
        new.append(c)
    if not new:
        log(f'no new completed rounds (checked {len(cards)} scorecards)')
        # Re-check pending MyGolf lookups so a round is not lost when the
        # MyGolf record appears later.
        pending = [sid for sid, r in state['rounds'].items()
                   if r.get('status') in ('pending-mygolf', 'pending-multi')
                   and r.get('date')]
        for sid in pending:
            rid, status = lookup_mygolf_round(state['rounds'][sid]['date'])
            if status != state['rounds'][sid].get('status') or rid:
                state['rounds'][sid]['status'] = status
                state['rounds'][sid]['round_id'] = rid
                log(f'scorecard {sid}: status now {status}'
                    + (f' round_id={rid}' if rid else ''))
        save_state(state)
        return EXIT_OK

    for c in sorted(new, key=lambda x: x.get('startTime') or ''):
        try:
            fetch_one(client, state, summary, c['id'])
        except Exception as e:
            log(f'ERROR fetching scorecard {c["id"]}: {type(e).__name__}: {e}')
            return EXIT_FETCH
    return EXIT_OK


if __name__ == '__main__':
    sys.exit(main())
