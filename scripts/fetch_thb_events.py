#!/usr/bin/env python3
"""Fetch Taiwan provincial-highway (省道, 公路局) live road events from TDX and write a compact JSON
for the RoadSight app. One token + one data call per run (TDX free tier: ~3 points/month)."""
import gzip, json, os, sys, urllib.parse, urllib.request
from datetime import datetime, timezone

TOKEN_URL = "https://tdx.transportdata.tw/auth/realms/TDXConnect/protocol/openid-connect/token"
EVENTS_URL = "https://tdx.transportdata.tw/api/basic/v1/Traffic/RoadEvent/LiveEvent/Highway?$format=JSON"
OUT = sys.argv[1] if len(sys.argv) > 1 else "public/thb_events.json"


def http(url, data=None, headers=None):
    req = urllib.request.Request(url, data=data, headers=headers or {})
    req.add_header("Accept-Encoding", "gzip")
    with urllib.request.urlopen(req, timeout=40) as r:
        body = r.read()
        if r.headers.get("Content-Encoding") == "gzip":
            body = gzip.decompress(body)
        return body


def token():
    form = urllib.parse.urlencode({
        "grant_type": "client_credentials",
        "client_id": os.environ["TDX_CLIENT_ID"],
        "client_secret": os.environ["TDX_CLIENT_SECRET"],
    }).encode()
    body = http(TOKEN_URL, form, {"Content-Type": "application/x-www-form-urlencoded"})
    return json.loads(body)["access_token"]


def point(wkt):
    try:
        inner = wkt[wkt.index("(") + 1: wkt.rindex(")")]
        lon, lat = inner.replace(",", " ").split()[:2]
        return float(lon), float(lat)
    except Exception:
        return None


def main():
    raw = json.loads(http(EVENTS_URL, headers={"Authorization": "Bearer " + token()}))
    out = []
    for e in raw.get("LiveEvents", []):
        p = point(e.get("Positions") or "")
        if not p:
            continue
        loc = (e.get("Location") or {}).get("FreeExpressHighway") or {}
        imp = e.get("Impact") or {}
        lanes = imp.get("BlockedLanes")
        out.append({
            "id": e.get("EventID"),
            "title": e.get("EventTitle") or "",
            "desc": (e.get("Description") or "").strip(),
            "type": e.get("EventType") or 0,
            "lon": round(p[0], 6),
            "lat": round(p[1], 6),
            "road": loc.get("Road") or "",
            "dir": loc.get("Direction") or "",
            "skm": loc.get("StartKM") or "",
            "ekm": loc.get("EndKM") or "",
            "lanes": str(lanes) if lanes not in (None, "", "-1") else "",
            "impact": imp.get("Description") or "",
            "effective": e.get("EffectiveTime") or "",
            "updated": e.get("LastUpdateTime") or "",
        })
    doc = {
        "generated": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "sourceUpdated": raw.get("UpdateTime"),
        "attribution": "資料來源：交通部運輸資料流通服務平臺(TDX)",
        "events": out,
    }
    os.makedirs(os.path.dirname(OUT) or ".", exist_ok=True)
    with open(OUT, "w", encoding="utf-8") as f:
        json.dump(doc, f, ensure_ascii=False, separators=(",", ":"))
    print(f"wrote {len(out)} events to {OUT}")


if __name__ == "__main__":
    main()
