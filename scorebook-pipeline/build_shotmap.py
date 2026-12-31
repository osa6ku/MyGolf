#!/usr/bin/env python3
"""Build shotmap_holes.json from the intermediate files.

Input (round dir): shots_raw.json + pins.json (FIT-derived via
extract_shots.py, or cloud-derived via cloud_extract.py) and
mygolf_holes.json (MyGolf record: pars/scores/putts/shots).
Output: shotmap_holes.json in the same format the manual merge produced
(real/par/score/putts/pin/shots[{start,end,dist,club,kind,time,club_id}]).

{club, kind} labels come from extract_shots.py's label_shots (unchanged
logic), so FIT and cloud inputs behave identically. The only difference
from FIT-derived shotmaps is the absence of `f12` per shot: the cloud has
no equivalent and nothing downstream reads it.

Must run under the pipeline .venv (scorebook-pipeline/.venv/bin/python), because
label_shots lives in extract_shots.py (same folder), which imports fitparse.

Usage:
  build_shotmap.py <round-dir> [--out shotmap_holes.json]
"""
import argparse, importlib.util, json, sys
from pathlib import Path

EXTRACT_SHOTS = Path(__file__).resolve().parent / 'extract_shots.py'


def load_label_shots():
    spec = importlib.util.spec_from_file_location('extract_shots', EXTRACT_SHOTS)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    # Runtime patches for the shared labeling step (extract_shots.py itself
    # is not edited):
    # 1. 792 = ChipR, confirmed by the user on 2026-12-12. Without it,
    #    label_shots renders unknown club ids as "<cand>/None".
    # 2. norm_club's blanket 'i' -> 'I' replacement mangles 'ChipR' into
    #    'ChIpR'. Its only purpose is MyGolf iron names ('9i' -> '9I'), so
    #    narrow it to digit+'i' names.
    mod.CLUBS = dict(mod.CLUBS)
    mod.CLUBS[792] = 'ChipR'
    import re as _re
    def _norm_club(name):
        m = _re.match(r'^(\d+)i$', name or '')
        return (m.group(1) + 'I') if m else name
    mod.norm_club = _norm_club
    return mod.label_shots


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('round_dir')
    ap.add_argument('--out', default='shotmap_holes.json')
    a = ap.parse_args()

    base = Path(a.round_dir)
    shots = json.loads((base / 'shots_raw.json').read_text())
    pins = json.loads((base / 'pins.json').read_text())
    hj = json.loads((base / 'mygolf_holes.json').read_text())

    label_shots = load_label_shots()
    labeled = label_shots(shots, hj)

    out = []
    for hole in range(1, 19):
        pin = pins.get(str(hole)) or pins.get(hole)
        if pin is None:
            print(f'WARN hole {hole}: no pin', file=sys.stderr)
        hole_shots = []
        for s in labeled.get(hole, []):
            hole_shots.append({
                'start': s['start'],
                'end': s['end'],
                'dist': s['dist_yd'],
                'club': s['label'],
                'kind': s['kind'],
                'time': s['time'],
                'club_id': s['club'],
            })
        out.append({
            'real': hole,
            'par': hj['pars'][hole - 1],
            'score': hj['scores'][hole - 1],
            'putts': hj['putts'][hole - 1],
            'pin': pin,
            'shots': hole_shots,
        })
    (base / a.out).write_text(json.dumps(out, ensure_ascii=False, indent=1))
    total = sum(len(h['shots']) for h in out)
    print(f'{total} shots in {len(out)} holes -> {base / a.out}')
    return 0


if __name__ == '__main__':
    sys.exit(main())
