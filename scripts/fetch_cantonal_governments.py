#!/usr/bin/env python3
"""
Collect the members of the 26 cantonal governments from Wikipedia, for
"Passende Politiker:innen".

    python3 scripts/fetch_cantonal_governments.py   # then: python3 scripts/build_data.py

Steps:
1. Read the German Wikipedia list "Liste der amtierenden Mitglieder der
   Schweizer Kantonsregierungen": canton, name, party, and the link to each
   person's article.
2. Apply the corrections below where the list is out of date (CORRECTIONS).
3. Follow each person's article to its Wikidata item: gender (P21), birth
   date (P569, the most precise one) and photo (P18). Where Wikidata has no
   gender or birth date, the first sentences of the article are read
   ("(* 12. März 1965 in …) ist ein Schweizer Politiker"). People without a
   German article are taken from the French article where one was checked
   by hand (OTHER_ARTICLES).
4. Write data/cantonal_governments.csv (one row per member; empty gender
   or birth date: not enough information, build_data.py leaves them out
   unless data/cantonal_governments_manual.csv completes them),
   download the photos to site/img/cantonal/ and their credits to
   data/wikidata_cantonal.json.

Prints who is incomplete, and where Wikidata and the article disagree.
Only the Python standard library is used.
"""

from __future__ import annotations

import csv
import json
import re
import time
import urllib.parse
from pathlib import Path

from fetch_wikidata import IMG_DIR, commons_info, get, slug  # same folder

ROOT = Path(__file__).resolve().parent.parent
LIST_TITLE = "Liste der amtierenden Mitglieder der Schweizer Kantonsregierungen"
OUT_CSV = ROOT / "data" / "cantonal_governments.csv"
OUT_CREDITS = ROOT / "data" / "wikidata_cantonal.json"
DE_API = "https://de.wikipedia.org/w/api.php"
WIKIDATA_API = "https://www.wikidata.org/w/api.php"

# Where the list is out of date: (canton, name in the list) -> the member
# now in office. Source: the newcomer's article.
CORRECTIONS = {
    # The list itself says "veraltet: Roger Nordmann im Kanton Waadt". He was
    # elected on 29 March 2026 to replace Rebecca Ruiz (SP) and took office
    # at the end of May 2026 (de/fr Wikipedia: Roger Nordmann).
    ("VD", "Rebecca Ruiz"): {"name": "Roger Nordmann", "article": "Roger Nordmann (Politiker)", "party": "SP"},
}

# Members without a German article, found in another Wikipedia; each
# checked by hand: the article names the cantonal government.
OTHER_ARTICLES = {
    ("FR", "Philippe Demierre"): ("fr", "Philippe Demierre"),
    ("FR", "Didier Castella"): ("fr", "Didier Castella"),
    ("FR", "Romain Collaud"): ("fr", "Romain Collaud"),
    ("SZ", "Herbert Huwiler"): ("fr", "Herbert Huwiler"),
    ("SZ", "Sandro Patierno"): ("fr", "Sandro Patierno"),
    ("UR", "Christian Arnold"): ("fr", "Christian Arnold"),
    # fr: "Ruedi Eberle" (AI) exists but gives no birth date
    ("AI", "Ruedi Eberle"): ("fr", "Ruedi Eberle"),
}

GENDERS = {"Q6581072": "female", "Q6581097": "male"}
MONTHS_DE = ["Januar", "Februar", "März", "April", "Mai", "Juni", "Juli", "August",
             "September", "Oktober", "November", "Dezember"]
MONTHS_FR = ["janvier", "février", "mars", "avril", "mai", "juin", "juillet", "août",
             "septembre", "octobre", "novembre", "décembre"]


def api(url: str, params: dict) -> dict:
    return json.loads(get(url, {**params, "format": "json"}))


# --- 1. The list --------------------------------------------------------------------

def read_list() -> tuple[list[dict], dict]:
    """Members from the list's table, and the revision read (for the Quellen page)."""
    d = api(DE_API, {"action": "query", "titles": LIST_TITLE, "prop": "revisions",
                     "rvprop": "content|ids|timestamp", "rvslots": "main"})
    page = next(iter(d["query"]["pages"].values()))
    rev = page["revisions"][0]
    text = rev["slots"]["main"]["*"]
    table = text[:text.index("\n|}")]
    canton, members = None, []
    for line in table.split("\n"):
        m = re.match(r'\|- id="(\w\w)"', line)
        if m:
            canton = m.group(1)
        # {{PersonZelle|First|Last}} or {{PersonZelle|First|Last|k=Politiker}}
        # (article "First Last (Politiker)") or {{PersonZelle|First|Last|Article}}
        pm = re.search(r"\{\{PersonZelle\|([^}]*)\}\}\s*\|\|\s*([^|]*)\|\|\s*([^|\n]*)", line)
        if not pm:
            continue
        params = pm.group(1).split("|")
        name = f"{params[0]} {params[1]}"
        article = name
        for extra in params[2:]:
            article = f"{name} ({extra[2:]})" if extra.startswith("k=") else extra
        member = {"canton": canton, "name": name, "article": article, "party": pm.group(3).strip()}
        member.update(CORRECTIONS.get((canton, name), {}))
        members.append(member)
    source = {"title": LIST_TITLE, "revision": rev["revid"], "date": rev["timestamp"][:10],
              "url": f"https://de.wikipedia.org/w/index.php?title={urllib.parse.quote(LIST_TITLE)}&oldid={rev['revid']}"}
    return members, source


# --- 2. Articles and Wikidata ---------------------------------------------------------

def wikidata_items(lang: str, titles: list[str]) -> dict[str, tuple[str, str]]:
    """Article title -> (title after redirects, Wikidata item), for the articles that exist."""
    found = {}
    for i in range(0, len(titles), 50):
        d = api(f"https://{lang}.wikipedia.org/w/api.php", {
            "action": "query", "titles": "|".join(titles[i:i + 50]), "redirects": 1,
            "prop": "pageprops", "ppprop": "wikibase_item"})
        q = d["query"]
        back = {n["to"]: n["from"] for n in q.get("normalized", [])}
        for r in q.get("redirects", []):
            back[r["to"]] = back.get(r["from"], r["from"])
        for page in q["pages"].values():
            item = page.get("pageprops", {}).get("wikibase_item")
            if "missing" not in page and item:
                found[back.get(page["title"], page["title"])] = (page["title"], item)
        time.sleep(0.5)
    return found


def intros(lang: str, titles: list[str]) -> dict[str, str]:
    """The first sentences of each article (plain text)."""
    texts = {}
    for i in range(0, len(titles), 20):
        d = api(f"https://{lang}.wikipedia.org/w/api.php", {
            "action": "query", "titles": "|".join(titles[i:i + 20]), "prop": "extracts",
            "exintro": 1, "explaintext": 1, "exchars": 700})
        for page in d["query"]["pages"].values():
            texts[page["title"]] = re.sub(r"\s+", " ", page.get("extract", ""))
        time.sleep(0.5)
    return texts


def claims(items: list[str]) -> dict[str, dict]:
    """Wikidata: gender, birth date (the most precise; "YYYY" if only the year), photo."""
    out = {}
    for i in range(0, len(items), 50):
        d = api(WIKIDATA_API, {"action": "wbgetentities", "ids": "|".join(items[i:i + 50]), "props": "claims"})
        for item, entity in d["entities"].items():
            c = entity.get("claims", {})
            values = lambda p: [x["mainsnak"].get("datavalue", {}).get("value") for x in c.get(p, [])]
            births = sorted((v for v in values("P569") if v), key=lambda v: -v["precision"])
            birth = None
            if births:
                t, precision = births[0]["time"], births[0]["precision"]
                birth = t[1:11] if precision >= 11 else t[1:5] if precision == 9 else None
            out[item] = {
                "gender": next((GENDERS[v["id"]] for v in values("P21") if v and v["id"] in GENDERS), None),
                "birth": birth,
                "image": next((v for v in values("P18") if v), None),
            }
        time.sleep(0.5)
    return out


def text_birth(text: str) -> str | None:
    """Birth date in an article's first sentences: '(* 12. März 1965' / 'né le 1er septembre 1968'."""
    m = re.search(r"\*\s*(\d{1,2})\.\s*([A-Za-zä]+)\s+(\d{4})", text)
    if m and m.group(2) in MONTHS_DE:
        return f"{m.group(3)}-{MONTHS_DE.index(m.group(2)) + 1:02d}-{int(m.group(1)):02d}"
    m = re.search(r"née? le (\d{1,2})(?:er)? ([a-zéû]+) (\d{4})", text)
    if m and m.group(2) in MONTHS_FR:
        return f"{m.group(3)}-{MONTHS_FR.index(m.group(2)) + 1:02d}-{int(m.group(1)):02d}"
    m = re.search(r"\*\s*(\d{4})\b", text)
    return m.group(1) if m else None


def text_gender(text: str) -> str | None:
    """'Politikerin' / 'Politiker', 'née le' / 'né le'."""
    if re.search(r"\bPolitikerin\b|\bnée le\b", text):
        return "female"
    if re.search(r"\bPolitiker\b|\bné le\b", text):
        return "male"
    return None


# --- main -----------------------------------------------------------------------------

def main() -> None:
    members, source = read_list()
    print(f"{len(members)} members in the list (revision {source['revision']}, {source['date']})")

    de = wikidata_items("de", [m["article"] for m in members])
    for m in members:
        if m["article"] in de:
            m["lang"], (m["article"], m["wikidata"]) = "de", de[m["article"]]
        elif (m["canton"], m["name"]) in OTHER_ARTICLES:
            lang, title = OTHER_ARTICLES[(m["canton"], m["name"])]
            found = wikidata_items(lang, [title]).get(title)
            if found:
                m["lang"], (m["article"], m["wikidata"]) = lang, found
    for m in members:
        if "wikidata" not in m:
            m.update(lang=None, article=None, wikidata=None)

    data = claims(sorted({m["wikidata"] for m in members if m["wikidata"]}))
    texts = {lang: intros(lang, [m["article"] for m in members if m["lang"] == lang]) for lang in ("de", "fr")}
    disagree = []
    for m in members:
        wd = data.get(m["wikidata"], {})
        text = texts.get(m["lang"], {}).get(m["article"], "") if m["lang"] else ""
        tb, tg = text_birth(text), text_gender(text)
        m["gender"] = wd.get("gender") or tg
        m["birth"] = wd.get("birth") or tb
        # A full date in the article where Wikidata only has the year
        if m["birth"] and len(m["birth"]) == 4 and tb and len(tb) == 10 and tb.startswith(m["birth"]):
            m["birth"] = tb
        if wd.get("birth") and tb and len(tb) == 10 and len(wd["birth"]) == 10 and tb != wd["birth"]:
            disagree.append(f"{m['name']} ({m['canton']}): birth date Wikidata {wd['birth']}, article {tb}")
        if wd.get("gender") and tg and tg != wd["gender"]:
            disagree.append(f"{m['name']} ({m['canton']}): gender Wikidata {wd['gender']}, article {tg}")
        m["image"] = wd.get("image")

    # Photos and their credits
    files = sorted({m["image"] for m in members if m["image"]})
    info = commons_info(files)
    out_dir = IMG_DIR / "cantonal"
    out_dir.mkdir(parents=True, exist_ok=True)
    credits = {}
    for m in members:
        meta = info.get(m["image"]) if m["image"] else None
        if not meta:
            continue
        ext = Path(urllib.parse.urlparse(meta["thumb"]).path).suffix.lower() or ".jpg"
        path = out_dir / f"{slug(m['name'])}{ext}"
        if not path.exists():  # rerunning only downloads what is new
            path.write_bytes(get(meta["thumb"]))
            time.sleep(0.5)
        credits[m["wikidata"]] = {"image": f"img/cantonal/{path.name}", "file": m["image"],
                                  **{k: meta[k] for k in ("source", "author", "license", "licenseUrl")}}

    with OUT_CSV.open("w", encoding="utf-8", newline="") as f:
        w = csv.writer(f)
        w.writerow(["canton", "name", "party", "gender", "birth_date", "article", "wikidata"])
        for m in members:
            article = f"{m['lang']}:{m['article']}" if m["article"] else ""
            w.writerow([m["canton"], m["name"], m["party"], m["gender"] or "", m["birth"] or "", article, m["wikidata"] or ""])
    OUT_CREDITS.write_text(json.dumps({"source": source, "portraits": credits}, ensure_ascii=False, indent=2) + "\n",
                           encoding="utf-8")

    complete = [m for m in members if m["gender"] and m["birth"]]
    # Completed by hand (build_data.py merges the file): not reported as missing
    manual_path = ROOT / "data" / "cantonal_governments_manual.csv"
    by_hand = set()
    if manual_path.exists():
        with manual_path.open(encoding="utf-8", newline="") as f:
            by_hand = {(r["canton"], r["name"]) for r in csv.DictReader(f)}
    print(f"Complete (gender and birth date): {len(complete)} of {len(members)}; "
          f"photos: {len(credits)}; written {OUT_CSV.relative_to(ROOT)}")
    if by_hand:
        print(f"  {len(by_hand)} completed by hand in {manual_path.relative_to(ROOT)}")
    for m in members:
        if (m["canton"], m["name"]) in by_hand:
            continue
        if not m["article"]:
            print(f"  no Wikipedia article: {m['name']} ({m['canton']})")
        elif not (m["gender"] and m["birth"]):
            missing = " and ".join(x for x, v in (("gender", m["gender"]), ("birth date", m["birth"])) if not v)
            print(f"  no {missing}: {m['name']} ({m['canton']}, {m['lang']}:{m['article']})")
    for m in complete:
        if len(m["birth"]) == 4:
            print(f"  birth year only: {m['name']} ({m['canton']}) {m['birth']}")
    for line in disagree:
        print(f"  disagree: {line}")
    print("Now run: python3 scripts/build_data.py")


if __name__ == "__main__":
    main()
