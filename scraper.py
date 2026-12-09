"""Free Google Play keyword finder v2. Runs on GitHub Actions.

1. Discovers keywords itself from seeds.txt using Play autocomplete.
2. Scores demand and competition for each (estimates; Google publishes no Play volume).
3. Keeps only high-demand, low-competition keywords (thresholds below).
4. Tracks where your apps (my_apps.txt) rank for every keyword it checks.
Writes docs/results.json and docs/history.json.
"""
import datetime as dt
import json
import math
import os
import re
import statistics
import string
import time

import requests
from google_play_scraper import app, search

LANG = os.getenv("ASO_LANG", "en")
COUNTRY = os.getenv("ASO_COUNTRY", "us")
DEMAND_MIN = int(os.getenv("DEMAND_MIN", "40"))   # keep demand at or above this
COMP_MAX = int(os.getenv("COMP_MAX", "45"))       # keep competition at or below this
MAX_CANDIDATES = int(os.getenv("MAX_CANDIDATES", "60"))
TOP_N = 10
RANK_DEPTH = 30
NOW = dt.datetime.now(dt.timezone.utc)
CACHE = {}
STOP = {"game", "games", "app", "apps", "the", "for", "free", "best", "and", "of"}


def read_list(path):
    try:
        with open(path, encoding="utf-8") as f:
            return [l.strip() for l in f if l.strip() and not l.startswith("#")]
    except FileNotFoundError:
        return []


def clamp(x, lo=0.0, hi=1.0):
    return max(lo, min(hi, x))


def suggestions(query):
    """Play autocomplete first; falls back to Google web autocomplete."""
    sources = [
        ("https://market.android.com/suggest/SuggRequest",
         {"json": 1, "c": 3, "query": query, "hl": LANG, "gl": COUNTRY}),
        ("https://suggestqueries.google.com/complete/search",
         {"client": "firefox", "q": query, "hl": LANG, "gl": COUNTRY}),
    ]
    for url, params in sources:
        try:
            data = json.loads(requests.get(url, params=params, timeout=15).text)
            if data and isinstance(data[0], dict):
                out = [d["s"].lower() for d in data if "s" in d]
            elif len(data) > 1 and isinstance(data[1], list):
                out = [str(s).lower() for s in data[1]]
            else:
                out = []
            if out:
                return out
        except Exception:
            continue
    return []


def discover(seeds):
    """Find keyword ideas by typing each seed plus a-z into Play autocomplete."""
    found = {}
    for s in seeds:
        for q in [s] + [f"{s} {c}" for c in string.ascii_lowercase]:
            for i, sug in enumerate(suggestions(q)[:8]):
                if 2 <= len(sug.split()) <= 5 and len(sug) <= 40:
                    found[sug] = found.get(sug, 0) + (10 - i)
            time.sleep(0.35)
    return sorted(found, key=found.get, reverse=True)[:MAX_CANDIDATES]


def suggest_score(kw):
    n = len(kw)
    start = min(4, n)
    for L in sorted(set(list(range(start, n, 2)) + [n])):
        found = suggestions(kw[:L])
        time.sleep(0.4)
        if kw in found:
            pos = found.index(kw)
            shortness = 1 - (L - start) / max(1, n - start + 1)
            return round(100 * (0.6 * shortness + 0.4 * (1 - pos / 10))), L, pos
    return 0, None, None


def parse_released(text):
    try:
        return dt.datetime.strptime(text, "%b %d, %Y").replace(tzinfo=dt.timezone.utc)
    except Exception:
        return None


def get_app(app_id):
    if app_id in CACHE:
        return CACHE[app_id]
    try:
        a = app(app_id, lang=LANG, country=COUNTRY)
    except Exception:
        CACHE[app_id] = None
        return None
    time.sleep(0.5)
    upd = dt.datetime.fromtimestamp(a["updated"], dt.timezone.utc) if a.get("updated") else None
    rel = parse_released(a.get("released"))
    CACHE[app_id] = {
        "title": a.get("title", ""),
        "summary": a.get("summary") or "",
        "appId": app_id,
        "installs": a.get("realInstalls") or 0,
        "score": round(a.get("score") or 0, 1),
        "days_since_update": (NOW - upd).days if upd else None,
        "days_since_release": (NOW - rel).days if rel else None,
    }
    return CACHE[app_id]


def strength(a):
    size = clamp((math.log10(a["installs"] + 1) - 4) / 3)
    d = a["days_since_update"]
    fresh = 1.0 if d is not None and d <= 180 else 0.6
    q = 1.0 if a["score"] >= 4.3 else 0.8 if a["score"] >= 4.0 else 0.6
    return size * fresh * q


def tokens(kw):
    t = {w.rstrip("s") for w in re.findall(r"[a-z0-9]+", kw) if w not in STOP}
    return t or {w.rstrip("s") for w in re.findall(r"[a-z0-9]+", kw)}


def relevance(kw, a):
    toks = tokens(kw)
    text = (a["title"] + " " + a["summary"]).lower()
    return sum(t in text for t in toks) / max(1, len(toks))


def analyze(kw, my_ids):
    hits = search(kw, lang=LANG, country=COUNTRY, n_hits=RANK_DEPTH)
    ids = [h["appId"] for h in hits]
    my_ranks = {m: (ids.index(m) + 1 if m in ids else None) for m in my_ids}
    apps = [a for a in (get_app(i) for i in ids[:TOP_N]) if a]
    sug, prefix, pos = suggest_score(kw)

    st = [strength(a) for a in apps]
    top3 = statistics.mean(sorted(st, reverse=True)[:3]) if st else 0
    mean_all = statistics.mean(st) if st else 0
    words = kw.split()
    title_match = (sum(all(w in a["title"].lower() for w in words) for a in apps) / len(apps)) if apps else 0
    rel = statistics.mean(relevance(kw, a) for a in apps) if apps else 0
    competition = round(min(100, 100 * (0.5 * top3 + 0.35 * mean_all) + 15 * title_match))

    total = sum(a["installs"] for a in apps)
    market = round(100 * clamp((math.log10(total + 1) - 6) / 3))
    demand = round(0.6 * sug + 0.4 * market)

    upd = [a["days_since_update"] for a in apps if a["days_since_update"] is not None]
    scores = [a["score"] for a in apps if a["score"]]
    stale = bool(upd) and statistics.median(upd) > 365
    low_rated = bool(scores) and statistics.median(scores) < 4.0
    off_intent = bool(apps) and rel < 0.4
    newcomers = sum(1 for a in apps if a["days_since_release"] is not None
                    and a["days_since_release"] <= 365 and a["installs"] >= 100_000)
    hard = sum(1 for a in apps if a["installs"] >= 1_000_000 and a["score"] >= 4.3)
    opp = (1.6 * demand * (100 - competition) / 100
           + 8 * min(newcomers, 3) + 6 * stale + 6 * low_rated + 6 * off_intent)
    return {
        "keyword": kw,
        "opportunity": round(min(100, opp)),
        "demand": demand,
        "competition": competition,
        "qualified": demand >= DEMAND_MIN and competition <= COMP_MAX,
        "suggest": {"score": sug, "typed_letters": prefix, "position": pos},
        "market": market,
        "relevance": round(100 * rel),
        "hard_rivals": hard,
        "flags": {"stale": stale, "low_rated": low_rated, "off_intent": off_intent, "newcomers": newcomers},
        "my_ranks": my_ranks,
        "top": apps,
    }


def main():
    manual = [k.lower() for k in read_list("keywords.txt")]
    seeds = read_list("seeds.txt")
    my_ids = read_list("my_apps.txt")
    candidates = manual + [c for c in discover(seeds) if c not in manual]
    print("autocomplete sample for 'maze':", suggestions("maze")[:5])
    print("manual keywords:", len(manual), "| seeds:", len(seeds), "| candidates:", len(candidates))

    rows = []
    for kw in candidates:
        try:
            rows.append(analyze(kw, my_ids))
            print("ok", kw)
        except Exception as e:
            print("failed", kw, e)
    rows.sort(key=lambda r: (r["qualified"], r["opportunity"]), reverse=True)

    os.makedirs("docs", exist_ok=True)
    hist_path = "docs/history.json"
    try:
        with open(hist_path, encoding="utf-8") as f:
            hist = json.load(f)
    except Exception:
        hist = []
    today = NOW.date().isoformat()
    ranks = {r["keyword"]: r["my_ranks"] for r in rows
             if r["keyword"] in manual or any(v for v in r["my_ranks"].values())}
    hist = [h for h in hist if h["date"] != today] + [{"date": today, "ranks": ranks}]
    hist = hist[-60:]
    prev = hist[-2]["ranks"] if len(hist) > 1 else {}
    my_rows = [
        {"keyword": kw, "app": app_id, "rank": rk, "prev": prev.get(kw, {}).get(app_id)}
        for kw, per in ranks.items() for app_id, rk in per.items()
    ]

    with open(hist_path, "w", encoding="utf-8") as f:
        json.dump(hist, f)
    with open("docs/results.json", "w", encoding="utf-8") as f:
        json.dump({
            "updated": NOW.isoformat(), "country": COUNTRY,
            "thresholds": {"demand_min": DEMAND_MIN, "comp_max": COMP_MAX},
            "rows": rows, "my_ranks": my_rows,
        }, f, indent=1)


if __name__ == "__main__":
    main()
