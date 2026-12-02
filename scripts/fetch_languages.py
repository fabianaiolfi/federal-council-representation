#!/usr/bin/env python3
"""
Collect the languages of the people in "Weitere Politiker:innen" (members
of parliament and of the cantonal governments) from Wikidata.

    python3 scripts/fetch_languages.py

For each person with a Wikidata item (data/wikidata_parliament.json,
data/cantonal_governments.csv), ask for their native language (P103) and
the languages they speak (P1412), with German names (e.g. "Französisch"),
and save them as data/wikidata_languages.json. build_data.py then works
out each person's main language the same way as for the Federal
Councillors: the native language; else the only national language they
speak; else the canton's majority language. Hand-checked corrections
(data/language_corrections.csv) come first.

Run it after fetch_wikidata.py and fetch_cantonal_governments.py (they
find the Wikidata items). Only the Python standard library is used.
"""

from __future__ import annotations

import csv
import json
import urllib.parse
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PARLIAMENT_PATH = ROOT / "data" / "wikidata_parliament.json"
CANTONAL_PATH = ROOT / "data" / "cantonal_governments.csv"
OUT_PATH = ROOT / "data" / "wikidata_languages.json"

# Wikimedia asks scripts to identify themselves with a way to find out more.
USER_AGENT = (
    "federal-council-representation/1.0 "
    "(https://github.com/fabianaiolfi/federal-council-representation)"
)
WIKIDATA_SPARQL = "https://query.wikidata.org/sparql"
BATCH = 150  # items per query (keeps the URL short enough)


def items() -> list[str]:
    """The Wikidata items (Q…) of all members of parliament and governments."""
    qids = set()
    if PARLIAMENT_PATH.exists():
        for entry in json.loads(PARLIAMENT_PATH.read_text(encoding="utf-8")).values():
            if entry.get("wikidata"):
                qids.add(entry["wikidata"])
    if CANTONAL_PATH.exists():
        with CANTONAL_PATH.open(encoding="utf-8", newline="") as f:
            qids.update(row["wikidata"] for row in csv.DictReader(f) if row.get("wikidata"))
    return sorted(qids, key=lambda q: int(q[1:]))


def languages(qids: list[str]) -> dict:
    """{Q…: {"nativeLanguages": [...], "spokenLanguages": [...]}} (German names)"""
    values = " ".join(f"wd:{q}" for q in qids)
    query = f"""
        SELECT ?person
               (GROUP_CONCAT(DISTINCT ?nativeName; separator="|") AS ?native)
               (GROUP_CONCAT(DISTINCT ?spokenName; separator="|") AS ?spoken)
        WHERE {{
          VALUES ?person {{ {values} }}
          OPTIONAL {{ ?person wdt:P103 ?n . ?n rdfs:label ?nativeName . FILTER(LANG(?nativeName) = "de") }}
          OPTIONAL {{ ?person wdt:P1412 ?s . ?s rdfs:label ?spokenName . FILTER(LANG(?spokenName) = "de") }}
        }}
        GROUP BY ?person
    """
    url = WIKIDATA_SPARQL + "?" + urllib.parse.urlencode({"query": query, "format": "json"})
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    with urllib.request.urlopen(req, timeout=120) as r:
        rows = json.load(r)["results"]["bindings"]
    split = lambda row, key: sorted(filter(None, row.get(key, {}).get("value", "").split("|")))
    return {
        row["person"]["value"].rsplit("/", 1)[1]: {
            "nativeLanguages": split(row, "native"),
            "spokenLanguages": split(row, "spoken"),
        }
        for row in rows
    }


def main() -> None:
    qids = items()
    result = {}
    for i in range(0, len(qids), BATCH):
        result.update(languages(qids[i:i + BATCH]))
    result = {q: result[q] for q in qids if q in result}
    OUT_PATH.write_text(json.dumps(result, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
    known = sum(1 for v in result.values() if v["nativeLanguages"] or v["spokenLanguages"])
    print(f"Saved languages for {len(result)} people ({known} with at least one language) "
          f"to {OUT_PATH.relative_to(ROOT)}")


if __name__ == "__main__":
    main()
