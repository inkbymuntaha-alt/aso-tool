"""Free Google Play keyword opportunity finder. Runs on GitHub Actions.

Reads keywords.txt, looks at Play autocomplete + the top 10 apps for each
keyword, and writes docs/results.json for the dashboard.
All numbers are ESTIMATES. Google does not publish Play search volume.
"""
import datetime as dt
import json
import math
import os
import statistics
import time

import requests
from google_play_scraper import app, search

LANG = os.getenv("ASO_LANG", "en")
COUNTRY = os.getenv("ASO_COUNTRY", "us")
TOP_N = 10
NOW = dt.datetime.now(dt.timezone.utc)


def clamp(x, lo=0.0, hi=1.0):
    return max(lo, min(hi, x))


def suggestions(query):
    """Play Store autocomplete. Returns [] if the endpoint fails."""
    try:
        r = requests.get(
            "https://market.android.com/suggest/SuggRequest",
            params={"json": 1, "c": 3, "query": query, "hl": LANG, "gl": COUNTRY},
            timeout=15,
        )
        return [d["s"].lower() for d in json.loads(r.text) if "s" in d]
    except Exception:
        return []


def suggest_score(kw):
    """0-100. Higher when the phrase shows up after fewer typed letters
    and nearer the top of the suggestion list."""
    n = len(kw)
    start = min(4, n)
    lengths = sorted(set(list(range(start, n, 2)) + [n]))
    for L in lengths:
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


def top_apps(kw):
    out = []
    for hit in search(kw, lang=LANG, country=COUNTRY, n_hits=TOP_N)[:TOP_N]:
        try:
            a = app(hit["appId"], lang=LANG, country=COUNTRY)
        except Exception:
            continue
        time.sleep(0.5)
        updated = dt.datetime.fromtimestamp(a["updated"], dt.timezone.utc) if a.get("updated") else None
        released = parse_released(a.get("released"))
        out.append({
            "title": a.get("title", ""),
            "appId": a["appId"],
            "installs": a.get("realInstalls") or 0,
            "score": round(a.get("score") or 0, 1),
            "days_since_update": (NOW - updated).days if updated else None,
            "days_since_release": (NOW - released).days if released else None,
        })
    return out


def strength(a):
    size = clamp((math.log10(a["installs"] + 1) - 4) / 3)
    d = a["days_since_update"]
    fresh = 1.0 if d is not None and d <= 180 else 0.6
    q = 1.0 if a["score"] >= 4.3 else 0.8 if a["score"] >= 4.0 else 0.6
    return size * fresh * q


def analyze(kw):
    apps = top_apps(kw)
    sug, prefix, pos = suggest_score(kw)
    words = kw.split()
    title_match = (sum(all(w in a["title"].lower() for w in words) for a in apps) / len(apps)) if apps else 0
    mean_strength = statistics.mean(strength(a) for a in apps) if apps else 0
    competition = round(min(100, 85 * mean_strength + 15 * title_match))
    total = sum(a["installs"] for a in apps)
    market = round(100 * clamp((math.log10(total + 1) - 6) / 3))
    demand = round(0.5 * sug + 0.5 * market)

    upd = [a["days_since_update"] for a in apps if a["days_since_update"] is not None]
    scores = [a["score"] for a in apps if a["score"]]
    stale = bool(upd) and statistics.median(upd) > 365
    low_rated = bool(scores) and statistics.median(scores) < 4.0
    off_intent = bool(apps) and title_match < 0.3
    newcomers = sum(
        1 for a in apps
        if a["days_since_release"] is not None and a["days_since_release"] <= 365 and a["installs"] >= 100_000
    )
    opp = 1.6 * demand * (100 - competition) / 100 + 8 * min(newcomers, 3) + 6 * stale + 6 * low_rated + 4 * off_intent
    return {
        "keyword": kw,
        "opportunity": round(min(100, opp)),
        "demand": demand,
        "competition": competition,
        "suggest": {"score": sug, "typed_letters": prefix, "position": pos},
        "market": market,
        "flags": {"stale": stale, "low_rated": low_rated, "off_intent": off_intent, "newcomers": newcomers},
        "top": apps,
    }


def main():
    with open("keywords.txt", encoding="utf-8") as f:
        kws = [l.strip().lower() for l in f if l.strip() and not l.startswith("#")]
    rows = []
    for kw in kws:
        try:
            rows.append(analyze(kw))
            print("ok", kw)
        except Exception as e:
            print("failed", kw, e)
    rows.sort(key=lambda r: r["opportunity"], reverse=True)
    os.makedirs("docs", exist_ok=True)
    with open("docs/results.json", "w", encoding="utf-8") as f:
        json.dump({"updated": NOW.isoformat(), "country": COUNTRY, "rows": rows}, f, indent=1)


if __name__ == "__main__":
    main()
