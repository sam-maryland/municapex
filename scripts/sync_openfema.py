#!/usr/bin/env python3
"""Refresh data/obligations.json for the MuniCapex ledger from OpenFEMA's public API.

Zero dependencies (Python 3 standard library only). Mirrors the original ingest
pipeline and writes the exact compact schema that app.js decodes:

  top level : v, last_sync, dicts, applicants, disasters, rows
  dicts     : names, addrs, titles, scopes, cats, trades, counties, misc
  rows      : [uid, disaster, pw, applicant_id, scope_i, cat_i, trade_i,
               size_i, status_i, county_i, state, project_amount,
               federal_share_obligated, mitigation_amount, declaration_date,
               first_obligation_date, last_obligation_date, incident_i, hash8]
  applicants: "<disaster>|<applicant_id>" -> [name_i, a1_i, a2_i, city_i, zip_i]
  disasters : "<disaster>" -> [dr_string, title_i, decl_date, begin, end,
               designated_areas, hmgp|null]
  hmgp      : [program_i, app_period_i, pop_status_i, lock_in_ceiling,
               funds_target, funds_obligation, funds_remaining]

Projects: OpenFEMA v2 PublicAssistanceFundedProjectsDetails, Permanent Work
categories C-G, projectAmount >= 100000, lastObligationDate >= 2025-01-01,
ordered by lastObligationDate desc with gmProjectId desc as a tiebreaker.

Window: every matching record whose lastObligationDate is on or after the
oldest lastObligationDate already in the ledger (so records already published
are never dropped just because newer ones arrived). With no existing ledger,
the 3,000 most recent records are taken instead.

OpenFEMA paging with $skip is not stable when many rows share the same
lastObligationDate and only that field is used for $orderby: pages overlap and
some rows are skipped. The gmProjectId tiebreaker makes the ordering total, and
rows are de-duplicated by project uid as a further guard.

Safety: retries transient HTTP errors with backoff, validates the rebuilt
payload, and refuses to overwrite the live file if the record count falls
below a floor or drops sharply versus the current ledger.

Exit codes: 0 = success (written or unchanged), 1 = failure / refused.
"""

import json
import os
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

BASE_URL = "https://www.fema.gov/api/open"
HEADERS = {
    "User-Agent": "MuniCapex-DataEngine/1.0 (+https://municapex.com)",
    "Accept": "application/json",
}

ROOT = Path(__file__).resolve().parent.parent
DATA_PATH = ROOT / "data" / "obligations.json"
INDEX_PATH = ROOT / "index.html"

TARGET_COUNT = 3000
MIN_DATE = "2025-01-01"
MIN_AMOUNT = 100000
MIN_RECORDS_FLOOR = 1000
MAX_DROP_FRACTION = 0.20  # refuse if count falls more than 20% vs current ledger

WATER_RE = re.compile(
    r"\b(water|wastewater|sewer|sewage|pump|lift\s*station|culvert|dam|levee|"
    r"drainage|stormwater|well|treatment|hydrant|water\s*main|force\s*main|"
    r"reservoir|sanitary|wwtp|wtp|manhole|basin|canal|ditch|erosion|retention|tank)\b",
    re.IGNORECASE,
)
ELECTRIC_RE = re.compile(
    r"\b(electr|power|substation|distribution|transmission|generator|grid|"
    r"transformer|pole|feeder|switchgear|mutual\s*aid|outage|circuit|meter|"
    r"lighting|conductor|overhead|underground\s*cable|line\s*repair|energy|co-op|coop|ecu)\b",
    re.IGNORECASE,
)


def log(msg):
    print(msg, flush=True)


def classify_trade(damage_cat, title):
    cat = (damage_cat or "").strip().upper()
    t = (title or "").strip()
    if cat == "C":
        return "Roads & Bridges"
    if cat == "D":
        return "Water, Sewer & Dams"
    if cat == "E":
        return "Public Buildings & Facilities"
    if cat == "G":
        return "Parks, Coastal & Other"
    if cat == "F":
        if WATER_RE.search(t):
            return "Water, Sewer & Dams"
        if ELECTRIC_RE.search(t):
            return "Electrical & Grid"
        return "Gas, Telecom & Other Utilities"
    return "Other Infrastructure"


def fetch_json(path, params, retries=5):
    url = BASE_URL + path + "?" + urllib.parse.urlencode(params)
    last_err = None
    for attempt in range(retries):
        try:
            req = urllib.request.Request(url, headers=HEADERS)
            with urllib.request.urlopen(req, timeout=60) as resp:
                return json.loads(resp.read().decode("utf-8"))
        except urllib.error.HTTPError as exc:
            last_err = exc
            if exc.code < 500 and exc.code != 429:
                break  # client error: retrying will not help
        except Exception as exc:  # network errors, timeouts, bad JSON
            last_err = exc
        wait = min(60, 2 ** attempt * 2)
        log("  retry %d/%d for %s after error: %s (sleep %ss)" % (attempt + 1, retries, path, last_err, wait))
        time.sleep(wait)
    raise RuntimeError("OpenFEMA request failed for %s: %s" % (path, last_err))


def project_uid(p):
    gm = p.get("gmProjectId")
    return "%d-%d-%s-%s" % (
        int(p["disasterNumber"]), int(p["pwNumber"]),
        str(p.get("applicantId") or "").strip(), gm if gm is not None else 0,
    )


def window_start(previous):
    """Oldest lastObligationDate in the current ledger, or None if there is none."""
    try:
        dates = [str(r[16])[:10] for r in previous["rows"] if r[16]]
        dates = [d for d in dates if re.match(r"^\d{4}-\d{2}-\d{2}$", d)]
        return max(MIN_DATE, min(dates)) if dates else None
    except Exception:
        return None


def fetch_projects(since=None):
    """Fetch matching projects. With 'since', fetch every record obligated on/after
    that date; otherwise fetch the TARGET_COUNT most recent records."""
    start = since or MIN_DATE
    odata = (
        "lastObligationDate ge '%s' and projectAmount ge %d "
        "and (damageCategoryCode eq 'C' or damageCategoryCode eq 'D' "
        "or damageCategoryCode eq 'E' or damageCategoryCode eq 'F' or damageCategoryCode eq 'G')"
        % (start, MIN_AMOUNT)
    )
    results = []
    seen = set()
    skip = 0
    while since or len(results) < TARGET_COUNT:
        take = 1000 if since else min(1000, TARGET_COUNT - len(results))
        data = fetch_json(
            "/v2/PublicAssistanceFundedProjectsDetails",
            {
                "$filter": odata,
                "$orderby": "lastObligationDate desc,gmProjectId desc",
                "$top": str(take),
                "$skip": str(skip),
            },
        )
        rows = data.get("PublicAssistanceFundedProjectsDetails", [])
        if not rows:
            break
        for row in rows:
            uid = project_uid(row)
            if uid not in seen:
                seen.add(uid)
                results.append(row)
        if len(rows) < take:
            break
        skip += len(rows)
        if skip > 100000:
            raise RuntimeError("OpenFEMA paging did not terminate")
    return results


def _batched(items, size):
    for i in range(0, len(items), size):
        yield items[i : i + size]


def fetch_applicants(disaster_numbers):
    out = {}
    for batch in _batched(disaster_numbers, 12):
        expr = " or ".join("disasterNumber eq %d" % d for d in batch)
        skip = 0
        while True:
            data = fetch_json(
                "/v1/PublicAssistanceApplicants",
                {"$filter": expr, "$top": "1000", "$skip": str(skip)},
            )
            rows = data.get("PublicAssistanceApplicants", [])
            if not rows:
                break
            for a in rows:
                dn = int(a["disasterNumber"])
                aid = str(a.get("applicantId") or "").strip()
                name = str(a.get("applicantName") or "").strip()
                if not aid or not name:
                    continue
                out["%d|%s" % (dn, aid)] = {
                    "name": name,
                    "a1": a.get("addressLine1") or "",
                    "a2": a.get("addressLine2") or "",
                    "city": a.get("city") or "",
                    "zip": a.get("zipCode") or "",
                }
            if len(rows) < 1000:
                break
            skip += 1000
    return out


def fetch_disasters(disaster_numbers):
    grouped = {}
    for batch in _batched(disaster_numbers, 15):
        expr = " or ".join("disasterNumber eq %d" % d for d in batch)
        skip = 0
        while True:
            data = fetch_json(
                "/v2/DisasterDeclarationsSummaries",
                {"$filter": expr, "$top": "1000", "$skip": str(skip)},
            )
            rows = data.get("DisasterDeclarationsSummaries", [])
            if not rows:
                break
            for r in rows:
                dn = int(r["disasterNumber"])
                if dn not in grouped:
                    grouped[dn] = {
                        "dr": r.get("femaDeclarationString") or "DR-%d" % dn,
                        "title": r.get("declarationTitle") or "",
                        "decl": (r.get("declarationDate") or "")[:10],
                        "begin": (r.get("incidentBeginDate") or "")[:10],
                        "end": (r.get("incidentEndDate") or "")[:10],
                        "areas": 1,
                    }
                else:
                    grouped[dn]["areas"] += 1
            if len(rows) < 1000:
                break
            skip += 1000
    return grouped


def fetch_hmgp(disaster_numbers):
    grouped = {}
    for batch in _batched(disaster_numbers, 20):
        expr = " or ".join("disasterNumber eq %d" % d for d in batch)
        skip = 0
        while True:
            data = fetch_json(
                "/v3/HazardMitigationGrantProgramDisasterSummaries",
                {"$filter": expr, "$top": "1000", "$skip": str(skip)},
            )
            rows = data.get("HazardMitigationGrantProgramDisasterSummaries", [])
            for r in rows:
                dn = int(r["disasterNumber"])
                target = float(r.get("totalProjectFundsTarget") or 0.0)
                if dn not in grouped or target > grouped[dn]["target"]:
                    grouped[dn] = {
                        "program": r.get("programName") or "Hazard Mitigation Grant Program",
                        "app_status": r.get("applicationPeriodStatus") or "Unknown",
                        "pop_status": r.get("hmgpPopStatus") or "Unknown",
                        "ceiling": float(r.get("lockInCeilingProject") or 0.0),
                        "target": target,
                        "obligation": float(r.get("totalProjectFundsObligation") or 0.0),
                        "remaining": float(r.get("totalProjectFundsObligationRemaining") or 0.0),
                    }
            if len(rows) < 1000:
                break
            skip += 1000
    return grouped


def num(v):
    """Keep whole numbers as ints so the file stays compact, like the original export."""
    f = float(v or 0.0)
    return int(f) if f.is_integer() else f


class Dicts:
    KEYS = ["names", "addrs", "titles", "scopes", "cats", "trades", "counties", "misc"]

    def __init__(self):
        self.lists = {k: [] for k in self.KEYS}
        self.index = {k: {} for k in self.KEYS}

    def idx(self, key, value):
        value = "" if value is None else str(value)
        table = self.index[key]
        if value not in table:
            table[value] = len(self.lists[key])
            self.lists[key].append(value)
        return table[value]


def build_payload(projects, applicants, disasters, hmgp, previous):
    X = Dicts()
    records = []
    seen = set()
    for p in projects:
        dn = int(p["disasterNumber"])
        pw = int(p["pwNumber"])
        app_id = str(p.get("applicantId") or "").strip()
        uid = project_uid(p)
        title = str(p.get("applicationTitle") or "Untitled Project").strip()
        cat = str(p.get("damageCategoryCode") or "").strip().upper()
        cat_desc = str(p.get("damageCategoryDescrip") or "").strip()
        proj_amt = float(p.get("projectAmount") or 0.0)
        last_ob = str(p.get("lastObligationDate") or "")[:10]
        if not last_ob or proj_amt <= 0:
            continue
        if uid in seen:
            continue
        seen.add(uid)
        records.append({
            "uid": uid, "dn": dn, "pw": pw, "app_id": app_id, "title": title,
            "cat": cat + "|" + cat_desc,
            "trade": classify_trade(cat, title),
            "size": p.get("projectSize") or "",
            "status": p.get("projectStatus") or "",
            "county": p.get("county") or "",
            "state": str(p.get("stateAbbreviation") or "").strip().upper(),
            "amt": proj_amt,
            "fed": float(p.get("federalShareObligated") or 0.0),
            "mit": float(p.get("mitigationAmount") or 0.0),
            "decl": str(p.get("declarationDate") or "")[:10],
            "first": str(p.get("firstObligationDate") or "")[:10],
            "last": last_ob,
            "incident": p.get("incidentType") or "",
            "hash8": str(p.get("hash") or "")[:8],
        })

    records.sort(key=lambda r: r["last"], reverse=True)

    out_applicants = {}
    out_disasters = {}
    rows = []
    prev_apps = (previous or {}).get("applicants", {})
    prev_dicts = (previous or {}).get("dicts", {})
    prev_dis = (previous or {}).get("disasters", {})

    def prev_applicant(key):
        a = prev_apps.get(key)
        if not a or not prev_dicts:
            return None
        try:
            return {
                "name": prev_dicts["names"][a[0]],
                "a1": prev_dicts["addrs"][a[1]],
                "a2": prev_dicts["addrs"][a[2]],
                "city": prev_dicts["addrs"][a[3]],
                "zip": prev_dicts["addrs"][a[4]],
            }
        except (IndexError, KeyError):
            return None

    missing_applicants = 0
    for r in records:
        key = "%d|%s" % (r["dn"], r["app_id"])
        if key not in out_applicants:
            a = applicants.get(key) or prev_applicant(key)
            if a is None:
                missing_applicants += 1
            else:
                out_applicants[key] = [
                    X.idx("names", a["name"]),
                    X.idx("addrs", a["a1"]),
                    X.idx("addrs", a["a2"]),
                    X.idx("addrs", a["city"]),
                    X.idx("addrs", a["zip"]),
                ]
        dkey = str(r["dn"])
        if dkey not in out_disasters:
            d = disasters.get(r["dn"])
            if d is not None:
                h = hmgp.get(r["dn"])
                hv = None
                if h is not None:
                    hv = [
                        X.idx("misc", h["program"]),
                        X.idx("misc", h["app_status"]),
                        X.idx("misc", h["pop_status"]),
                        num(h["ceiling"]), num(h["target"]),
                        num(h["obligation"]), num(h["remaining"]),
                    ]
                out_disasters[dkey] = [
                    d["dr"], X.idx("titles", d["title"]), d["decl"], d["begin"], d["end"], d["areas"], hv,
                ]
            elif dkey in prev_dis:
                out_disasters[dkey] = carry_disaster(prev_dis[dkey], prev_dicts, X)

        rows.append([
            r["uid"], r["dn"], r["pw"], r["app_id"],
            X.idx("scopes", r["title"]),
            X.idx("cats", r["cat"]),
            X.idx("trades", r["trade"]),
            X.idx("misc", r["size"]),
            X.idx("misc", r["status"]),
            X.idx("counties", r["county"]),
            r["state"],
            num(r["amt"]), num(r["fed"]), num(r["mit"]),
            r["decl"], r["first"], r["last"],
            X.idx("misc", r["incident"]),
            r["hash8"],
        ])

    return records, out_applicants, out_disasters, rows, X, missing_applicants


def carry_disaster(prev_entry, prev_dicts, X):
    """Re-index a disaster entry from the previous file into the new dictionaries."""
    e = list(prev_entry)
    h = e[6]
    hv = None
    if h:
        hv = [X.idx("misc", prev_dicts["misc"][i]) for i in h[:3]] + list(h[3:])
    return [e[0], X.idx("titles", prev_dicts["titles"][e[1]]), e[2], e[3], e[4], e[5], hv]


def validate(payload):
    problems = []
    for k in ["v", "last_sync", "dicts", "applicants", "disasters", "rows"]:
        if k not in payload:
            problems.append("missing top-level key %s" % k)
    D = payload.get("dicts", {})
    for k in Dicts.KEYS:
        if not isinstance(D.get(k), list):
            problems.append("dicts.%s missing" % k)
    if problems:
        return problems
    lim = {k: len(D[k]) for k in Dicts.KEYS}
    for i, r in enumerate(payload["rows"]):
        if len(r) != 19:
            problems.append("row %d has %d fields" % (i, len(r)))
            break
        checks = [(4, "scopes"), (5, "cats"), (6, "trades"), (7, "misc"), (8, "misc"), (9, "counties"), (17, "misc")]
        for pos, dk in checks:
            if not isinstance(r[pos], int) or r[pos] < 0 or r[pos] >= lim[dk]:
                problems.append("row %d field %d out of range for dicts.%s" % (i, pos, dk))
                break
        if not re.match(r"^\d{4}-\d{2}-\d{2}$", str(r[16])):
            problems.append("row %d bad last_obligation_date" % i)
            break
    for k, a in payload["applicants"].items():
        if len(a) != 5 or a[0] >= lim["names"] or any(x >= lim["addrs"] for x in a[1:]):
            problems.append("applicant %s has bad indexes" % k)
            break
    for k, d in payload["disasters"].items():
        if len(d) != 7 or d[1] >= lim["titles"]:
            problems.append("disaster %s malformed" % k)
            break
        if d[6] is not None and (len(d[6]) != 7 or any(x >= lim["misc"] for x in d[6][:3])):
            problems.append("disaster %s hmgp malformed" % k)
            break
    uids = [r[0] for r in payload["rows"]]
    if len(uids) != len(set(uids)):
        problems.append("duplicate project uids")
    return problems


def content_signature(payload):
    """Decoded content, independent of dictionary ordering, for change detection."""
    D = payload["dicts"]
    rows = []
    for r in payload["rows"]:
        rows.append((
            r[0], r[1], r[2], r[3], D["scopes"][r[4]], D["cats"][r[5]], D["trades"][r[6]],
            D["misc"][r[7]], D["misc"][r[8]], D["counties"][r[9]], r[10], float(r[11]),
            float(r[12]), float(r[13]), r[14], r[15], r[16], D["misc"][r[17]], r[18],
        ))
    apps = {}
    for k, a in payload["applicants"].items():
        apps[k] = (D["names"][a[0]],) + tuple(D["addrs"][i] for i in a[1:])
    dis = {}
    for k, d in payload["disasters"].items():
        h = d[6]
        hv = None
        if h:
            hv = tuple(D["misc"][i] for i in h[:3]) + tuple(float(x) for x in h[3:])
        dis[k] = (d[0], D["titles"][d[1]], d[2], d[3], d[4], d[5], hv)
    return sorted(rows), apps, dis


def compact_money(n):
    v = float(n or 0)
    if v >= 1e9:
        return "$%.2fB" % (v / 1e9)
    if v >= 1e6:
        return "$%.*fM" % (0 if v >= 1e8 else 1, v / 1e6)
    if v >= 1e3:
        return "$%dK" % round(v / 1e3)
    return "$%s" % format(round(v), ",")


def update_index_fallbacks(payload):
    """Refresh the static no-JS fallback values in index.html (app.js overwrites them on load)."""
    if not INDEX_PATH.exists():
        return False
    html = INDEX_PATH.read_text(encoding="utf-8")
    rows = payload["rows"]
    total = sum(float(r[11]) for r in rows)
    fed = sum(float(r[12]) for r in rows)
    entities = len({r[3] for r in rows if r[3]})
    states = len({r[10] for r in rows if r[10]})
    synced = payload["last_sync"]["synced_at"][:10]
    repl = [
        (r'(<span class="sync-stamp" id="header-sync"[^>]*>SYNC(?:&nbsp;|\s))\d{4}-\d{2}-\d{2}', r"\g<1>" + synced),
        (r'(<div class="sheet-total" id="stat-total-capital">)[^<]*', r"\g<1>" + compact_money(total)),
        (r'(<dd id="stat-count">)[^<]*', r"\g<1>" + format(len(rows), ",")),
        (r'(<dd id="stat-entities">)[^<]*', r"\g<1>" + format(entities, ",")),
        (r'(<dd id="stat-states">)[^<]*', r"\g<1>" + str(states)),
        (r'(<dd id="stat-fed">)[^<]*', r"\g<1>" + compact_money(fed)),
        (r'(<td colspan="6" class="table-empty">Loading )[\d,]+( Permanent Work obligations)', r"\g<1>" + format(len(rows), ",") + r"\g<2>"),
    ]
    new = html
    for pat, rep in repl:
        new = re.sub(pat, rep, new, count=1)
    if new != html:
        INDEX_PATH.write_text(new, encoding="utf-8")
        return True
    return False


def main():
    previous = None
    if DATA_PATH.exists():
        try:
            previous = json.loads(DATA_PATH.read_text(encoding="utf-8"))
        except Exception as exc:
            log("warning: could not read existing %s: %s" % (DATA_PATH, exc))

    since = window_start(previous)
    log("Fetching OpenFEMA Public Assistance projects%s..." % (" obligated since %s" % since if since else ""))
    projects = fetch_projects(since)
    log("  fetched %d project rows" % len(projects))
    if not projects:
        log("ERROR: OpenFEMA returned no projects; leaving ledger untouched.")
        return 1

    dns = sorted({int(p["disasterNumber"]) for p in projects})
    log("Fetching applicants for %d disasters..." % len(dns))
    applicants = fetch_applicants(dns)
    log("  %d applicant records" % len(applicants))
    log("Fetching disaster declarations...")
    disasters = fetch_disasters(dns)
    log("  %d disasters" % len(disasters))
    log("Fetching HMGP summaries...")
    hmgp = fetch_hmgp(dns)
    log("  %d HMGP summaries" % len(hmgp))

    records, out_apps, out_dis, rows, X, missing_apps = build_payload(
        projects, applicants, disasters, hmgp, previous
    )

    prev_rows = {r[0]: r for r in (previous or {}).get("rows", [])}
    inserted = sum(1 for r in rows if r[0] not in prev_rows)
    updated = sum(1 for r in rows if r[0] in prev_rows and prev_rows[r[0]][18] != r[18])

    payload = {
        "v": 1,
        "last_sync": {
            "synced_at": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
            "inserted_count": inserted,
            "updated_count": updated,
            "total_projects": len(rows),
        },
        "dicts": X.lists,
        "applicants": out_apps,
        "disasters": out_dis,
        "rows": rows,
    }

    problems = validate(payload)
    if problems:
        log("ERROR: rebuilt payload failed validation: %s" % "; ".join(problems))
        return 1

    count = len(rows)
    prev_count = len(prev_rows)
    if count < MIN_RECORDS_FLOOR:
        log("ERROR: only %d records (< floor %d); refusing to overwrite ledger." % (count, MIN_RECORDS_FLOOR))
        return 1
    if prev_count and count < prev_count * (1 - MAX_DROP_FRACTION):
        log("ERROR: record count dropped from %d to %d (> %d%%); refusing to overwrite ledger."
            % (prev_count, count, int(MAX_DROP_FRACTION * 100)))
        return 1
    joined = sum(1 for r in rows if "%d|%s" % (r[1], r[3]) in out_apps)
    if joined < count * 0.9:
        log("ERROR: only %d/%d records joined to an applicant; refusing to overwrite ledger." % (joined, count))
        return 1

    total = sum(float(r[11]) for r in rows)
    latest = max(r[16] for r in rows)
    log("Records: %d | total project capital: $%s | latest obligation: %s | applicants joined: %d | missing applicants: %d"
        % (count, format(round(total), ","), latest, joined, missing_apps))

    if previous is not None:
        try:
            if content_signature(previous) == content_signature(payload):
                log("No changes versus current ledger; leaving data/obligations.json unchanged.")
                if update_index_fallbacks(previous):
                    log("Refreshed static fallbacks in index.html.")
                return 0
        except Exception as exc:
            log("warning: could not compare with existing ledger (%s); rewriting." % exc)

    log("Changes: %d new, %d updated (by FEMA record hash), previous count %d." % (inserted, updated, prev_count))
    DATA_PATH.parent.mkdir(parents=True, exist_ok=True)
    tmp = DATA_PATH.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(payload, separators=(",", ":"), ensure_ascii=False), encoding="utf-8")
    os.replace(tmp, DATA_PATH)
    log("Wrote %s (%d bytes)." % (DATA_PATH.relative_to(ROOT), DATA_PATH.stat().st_size))
    if update_index_fallbacks(payload):
        log("Refreshed static fallbacks in index.html.")
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as exc:
        log("ERROR: %s" % exc)
        sys.exit(1)
