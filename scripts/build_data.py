#!/usr/bin/env python3
"""
Build the local Canadian Customs Tariff index (SQLite + FTS5) from CBSA's official
Customs Tariff spreadsheet (chapters 01-99) plus CBSA's "List of countries and
applicable tariff treatments" and chapter-by-chapter table of contents.

Usage:
  python3 scripts/build_data.py                      # uses files in data/raw, writes data/tariff.sqlite
  python3 scripts/build_data.py --download           # re-download the official CBSA files first
  python3 scripts/build_data.py --year 2028 --download

Only dependency: openpyxl (pip install openpyxl). SQLite FTS5 ships with Python.
"""
import argparse, datetime, hashlib, json, os, re, sqlite3, sys, urllib.request
import html as htmlmod

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
RAW = os.path.join(ROOT, "data", "raw")
BASE = "https://www.cbsa-asfc.gc.ca/trade-commerce/tariff-tarif"

TREATMENTS = [
    # code, name, note
    ("MFN", "Most-Favoured-Nation Tariff", "Default rate for goods from countries entitled to MFN treatment."),
    ("GT", "General Tariff", "Applies to goods from countries not entitled to MFN treatment (e.g. Belarus, North Korea, Russia)."),
    ("AUT", "Australia Tariff", "Canada-Australia Trade Agreement (CANATA)."),
    ("NZT", "New Zealand Tariff", "Canada-New Zealand Trade Agreement (CANZ)."),
    ("CCCT", "Commonwealth Caribbean Countries Tariff", "CARIBCAN."),
    ("LDCT", "Least Developed Country Tariff", ""),
    ("GPT", "General Preferential Tariff", ""),
    ("UST", "United States Tariff", "CUSMA / USMCA / T-MEC - United States."),
    ("MXT", "Mexico Tariff", "CUSMA / USMCA / T-MEC - Mexico."),
    ("CIAT", "Canada-Israel Agreement Tariff", "CIFTA."),
    ("CT", "Chile Tariff", "CCFTA."),
    ("CRT", "Costa Rica Tariff", "CCRFTA."),
    ("IT", "Iceland Tariff", "Canada-EFTA FTA."),
    ("NT", "Norway Tariff", "Canada-EFTA FTA."),
    ("SLT", "Switzerland-Liechtenstein Tariff", "Canada-EFTA FTA."),
    ("PT", "Peru Tariff", "CPFTA."),
    ("COLT", "Colombia Tariff", "CCOFTA."),
    ("JT", "Jordan Tariff", "CJFTA."),
    ("PAT", "Panama Tariff", "CPAFTA."),
    ("HNT", "Honduras Tariff", "CHFTA."),
    ("KRT", "Korea Tariff", "CKFTA."),
    ("CEUT", "Canada-European Union Tariff", "CETA."),
    ("UAT", "Canada-Ukraine Free Trade Agreement", "CUFTA."),
    ("CPTPT", "Comprehensive and Progressive Trans-Pacific Partnership Tariff", "CPTPP."),
    ("UKT", "United Kingdom Tariff", "Canada-United Kingdom Trade Continuity Agreement (CUKTCA)."),
    ("CPUKT", "Comprehensive and Progressive United Kingdom Tariff", "CPTPP treatment for the United Kingdom, Channel Islands and Isle of Man (code 35, since Sep 1, 2026)."),
    ("IDT", "Indonesia Tariff", "Canada-Indonesia CEPA (code 36, since Dec 1, 2026)."),
]
TREATMENT_CODES = [t[0] for t in TREATMENTS]

UOM_NAMES = {
    "CTM": "Mass in carats", "DZN": "Number of dozen", "GRM": "Mass in grams",
    "GRO": "Gross (12 dozen)", "HLT": "Liquid volume in hectolitres", "KGM": "Mass in kilograms",
    "KNS": "Mass in kilograms of named substance", "KSD": "Mass in kilograms air dry",
    "LPA": "Liquid volume in litres of pure alcohol", "LTR": "Liquid volume in litres",
    "MIL": "Thousands", "MTK": "Area in square metres", "MTQ": "Volume in cubic metres",
    "MTR": "Metres", "MWH": "Electrical energy in megawatt-hours", "NAP": "Number of packages",
    "NMB": "Number", "PAR": "Number of pairs", "TMQ": "Volume in thousands of cubic metres",
    "TNE": "Mass in metric tonnes", "TSD": "Mass in metric tonnes air dry",
    "-": "No unit of measure required",
}

EXPECTED_HEADER = ['TARIFF', 'EFF_DATE_DESC', 'CHANGE_DESC', 'EFF_DATE_RATE', 'CHANGE_RATE', 'SUB_CHAP',
                   'DESC1', 'DESC2', 'DESC3', 'FOOTNOTE', 'UOM']


def fetch(url, dest):
    req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0 (ca-customs-tariff-tool data refresh)"})
    with urllib.request.urlopen(req, timeout=120) as r, open(dest, "wb") as f:
        f.write(r.read())
    print(f"downloaded {url} -> {dest} ({os.path.getsize(dest)} bytes)")


def digits(code):
    return re.sub(r"\D", "", str(code))


def iso(v):
    if v in (None, ""):
        return None
    if isinstance(v, (datetime.datetime, datetime.date)):
        return v.strftime("%Y-%m-%d")
    return str(v)


def clean(v):
    if v is None:
        return ""
    # "_x000D_" is an escaped carriage return left in a few CBSA cells
    return str(v).replace("_x000D_", " ").replace("\r\n", "\n").replace("\r", "\n").strip()


def kind_for(level):
    return {4: "heading", 5: "group", 6: "subheading", 7: "group", 8: "tariff_item",
            9: "statistical_group", 10: "classification"}[level]


def parse_countries(path):
    s = open(path, encoding="utf-8", errors="ignore").read()
    out = []
    for t in re.findall(r"<table.*?</table>", s, flags=re.S):
        for tr in re.findall(r"<tr[^>]*>(.*?)</tr>", t, flags=re.S):
            cells = [htmlmod.unescape(re.sub(r"<[^>]+>", "", c)).strip()
                     for c in re.findall(r"<t[dh][^>]*>(.*?)</t[dh]>", tr, flags=re.S)]
            if len(cells) < 6 or cells[0] == "Country Name":
                continue
            name, code, mfn, gpt, ldct, other = cells[:6]
            prefs = [x.strip() for x in other.split(",") if x.strip()]
            out.append({"name": name, "code": code.upper(), "mfn": mfn.lower() == "yes",
                        "gpt": gpt.lower() == "yes", "ldct": ldct.lower() == "yes", "other": prefs})
    return out


def parse_chapters(path):
    s = open(path, encoding="utf-8", errors="ignore").read()
    t = htmlmod.unescape(re.sub(r"<[^>]+>", "\n", s))
    lines = [l.strip() for l in t.split("\n") if l.strip()]
    ch, sec, cur = {}, {}, None
    for l in lines:
        m = re.match(r"^Section ([IVXL]+): (.*)$", l)
        if m:
            cur = "Section " + m.group(1) + ": " + m.group(2)
            continue
        m = re.match(r"^Chapter (\d+) - (.*)$", l)
        if m:
            c = m.group(1).zfill(2)
            title = m.group(2).strip()
            if title.startswith("("):
                title = title.strip("() ")
            ch[c] = title
            sec[c] = cur
    return ch, sec


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--year", type=int, default=2027)
    ap.add_argument("--download", action="store_true", help="download official CBSA source files first")
    ap.add_argument("--xlsx", default=None)
    ap.add_argument("--out", default=os.path.join(ROOT, "data", "tariff.sqlite"))
    a = ap.parse_args()
    y = a.year
    xlsx = a.xlsx or os.path.join(RAW, f"01-99-{y}-eng.xlsx")
    countries_html = os.path.join(RAW, f"countries-pays-{y}.html")
    chapters_html = os.path.join(RAW, f"chapters-{y}.html")
    # fall back to the un-suffixed copies saved during initial research
    if not os.path.exists(countries_html) and os.path.exists(os.path.join(RAW, "countries-pays.html")):
        countries_html = os.path.join(RAW, "countries-pays.html")
    if not os.path.exists(chapters_html) and os.path.exists(os.path.join(RAW, "chapters.html")):
        chapters_html = os.path.join(RAW, "chapters.html")
    if a.download:
        os.makedirs(RAW, exist_ok=True)
        fetch(f"{BASE}/{y}/01-99/01-99-{y}-eng.xlsx", xlsx)
        fetch(f"{BASE}/{y}/html/countries-pays-eng.html", countries_html)
        fetch(f"{BASE}/{y}/html/tblmod-eng.html", chapters_html)
    for p in (xlsx, countries_html, chapters_html):
        if not os.path.exists(p):
            sys.exit(f"missing source file: {p} (run with --download)")

    import openpyxl
    wb = openpyxl.load_workbook(xlsx, read_only=True)
    ws = wb[wb.sheetnames[0]]
    rows = list(ws.iter_rows(values_only=True))
    header = [clean(h) for h in rows[0]]
    if header[:len(EXPECTED_HEADER)] != EXPECTED_HEADER:
        sys.exit(f"unexpected header: {header}")
    rate_cols = header[header.index("UOM") + 1:]
    if rate_cols and rate_cols[-1] == "row_id":
        rate_cols = rate_cols[:-1]
    unknown = [c for c in rate_cols if c not in TREATMENT_CODES]
    if unknown:
        print(f"WARNING: new treatment columns not in TREATMENTS table: {unknown} (kept with code as name)")
    col = {h: i for i, h in enumerate(header)}
    data = rows[1:]

    chapters, sections = parse_chapters(chapters_html)
    countries = parse_countries(countries_html)

    tmp = a.out + ".tmp"
    if os.path.exists(tmp):
        os.remove(tmp)
    db = sqlite3.connect(tmp)
    db.executescript("""
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE treatments (code TEXT PRIMARY KEY, name TEXT, note TEXT, ord INTEGER);
    CREATE TABLE countries (code TEXT PRIMARY KEY, name TEXT, mfn INTEGER, gpt INTEGER, ldct INTEGER, other TEXT);
    CREATE TABLE chapters (chapter TEXT PRIMARY KEY, title TEXT, section TEXT);
    CREATE TABLE nodes (
      id INTEGER PRIMARY KEY, row_id INTEGER, code TEXT UNIQUE, digits TEXT, level INTEGER, kind TEXT,
      parent_id INTEGER, tariff_item_id INTEGER, chapter TEXT, subchapter TEXT,
      description TEXT, description_extra TEXT, breadcrumb TEXT, full_description TEXT,
      uom TEXT, eff_date_desc TEXT, change_desc INTEGER, eff_date_rate TEXT, change_rate INTEGER
    );
    CREATE TABLE rates (node_id INTEGER, treatment TEXT, rate TEXT, PRIMARY KEY (node_id, treatment));
    CREATE INDEX idx_nodes_digits ON nodes(digits);
    CREATE INDEX idx_nodes_parent ON nodes(parent_id);
    CREATE INDEX idx_nodes_item ON nodes(tariff_item_id);
    """)

    # Pass 1: hierarchy via stack. A row's ancestors are the nearest preceding rows with fewer
    # digits whose digits are a prefix of this row's digits (group rows like 0101.2 "Horses:" only
    # cover codes starting 01012).
    recs = []
    stack = []  # list of (digits, index)
    for i, r in enumerate(data):
        code = clean(r[col["TARIFF"]])
        if not code:
            continue
        d = digits(code)
        L = len(d)
        while stack and (len(stack[-1][0]) >= L or not d.startswith(stack[-1][0])):
            stack.pop()
        parents = [s[1] for s in stack]
        stack.append((d, len(recs)))
        desc_parts = [clean(r[col[c]]) for c in ("DESC1", "DESC2", "DESC3")]
        desc = "\n".join(p for p in desc_parts if p)
        recs.append({
            "row_id": int(r[col["row_id"]]) if "row_id" in col and r[col["row_id"]] not in (None, "") else i + 1,
            "code": code, "digits": d, "level": L, "kind": kind_for(L), "parents": parents,
            "chapter": d[:2],
            "description": desc,
            "uom": clean(r[col["UOM"]]) or None,
            "eff_date_desc": iso(r[col["EFF_DATE_DESC"]]), "change_desc": clean(r[col["CHANGE_DESC"]]),
            "eff_date_rate": iso(r[col["EFF_DATE_RATE"]]), "change_rate": clean(r[col["CHANGE_RATE"]]),
            "rates": {c: clean(r[col[c]]) for c in rate_cols},
            "subchap": clean(r[col["SUB_CHAP"]]) or None,
        })

    # subchapter labels apply from the heading they appear on until the next subchapter label
    cur_sub = None
    cur_chap = None
    for rec in recs:
        if rec["chapter"] != cur_chap:
            cur_chap, cur_sub = rec["chapter"], None
        if rec["subchap"]:
            cur_sub = rec["subchap"]
        rec["subchapter"] = cur_sub

    def norm_desc(s):
        return re.sub(r"\s*\n\s*", " ", s).strip()

    ids = {}
    for idx, rec in enumerate(recs):
        ids[idx] = idx + 1
    tariff_items_with_rates = 0
    for idx, rec in enumerate(recs):
        anc = [recs[p] for p in rec["parents"]]
        chap_title = chapters.get(rec["chapter"])
        crumb = ([f"Chapter {rec['chapter']} - {chap_title}"] if chap_title else [f"Chapter {rec['chapter']}"])
        if rec["subchapter"]:
            crumb.append(rec["subchapter"].capitalize() if rec["subchapter"].isupper() else rec["subchapter"])
        crumb += [norm_desc(p["description"]) for p in anc]
        rec["breadcrumb"] = " > ".join(crumb)
        chain = []
        prev = None
        for node in anc + [rec]:
            t = norm_desc(node["description"])
            # a "...00" statistical suffix that just repeats its tariff item adds nothing (CBSA's own
            # chapter tables drop it); a "...90" suffix "Other" under an "Other" item is kept
            # Also drop a repeated text from a higher level (e.g. 8712.00.00 repeats heading 87.12),
            # but never collapse repeated short "Other" rows, which CBSA shows at each level.
            if (prev is not None and t == norm_desc(prev["description"])
                    and ((node["level"] == 10 and node["code"].endswith(".00"))
                         or t.rstrip(":").strip().lower() not in ("other",))):
                prev = node
                continue
            chain.append(t)
            prev = node
        # chapter 99 items have no heading row; nothing else to add
        rec["full_description"] = " - ".join(c for c in chain if c)
        parent_id = ids[rec["parents"][-1]] if rec["parents"] else None
        if rec["level"] == 8:
            item_id = ids[idx]
        elif rec["level"] > 8:
            items = [p for p in rec["parents"] if recs[p]["level"] == 8]
            item_id = ids[items[-1]] if items else None
        else:
            item_id = None
        db.execute("""INSERT INTO nodes VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)""", (
            ids[idx], rec["row_id"], rec["code"], rec["digits"], rec["level"], rec["kind"], parent_id, item_id,
            rec["chapter"], rec["subchapter"], rec["description"], None, rec["breadcrumb"], rec["full_description"],
            rec["uom"], rec["eff_date_desc"], 1 if rec["change_desc"] == "1" else 0, rec["eff_date_rate"],
            1 if rec["change_rate"] == "1" else 0))
        if rec["level"] == 8:
            tariff_items_with_rates += 1
            for c in rate_cols:
                v = re.sub(r"\s+", " ", rec["rates"][c]).strip()
                # blank cell = CBSA publishes no rate for this treatment on this item (treatment not applicable)
                db.execute("INSERT INTO rates VALUES (?,?,?)", (ids[idx], c, v if v else None))
        elif any(rec["rates"].values()):
            print("WARNING: rates on non-8-digit row", rec["code"])

    db.execute("CREATE VIRTUAL TABLE nodes_fts USING fts5(description, breadcrumb, full_description, code, tokenize='porter unicode61 remove_diacritics 2')")
    db.execute("INSERT INTO nodes_fts(rowid, description, breadcrumb, full_description, code) SELECT id, description, breadcrumb, full_description, code FROM nodes")

    for i, (c, n, note) in enumerate(TREATMENTS):
        db.execute("INSERT INTO treatments VALUES (?,?,?,?)", (c, n, note, i))
    for c in rate_cols:
        if c not in TREATMENT_CODES:
            db.execute("INSERT INTO treatments VALUES (?,?,?,?)", (c, c, "", 99))
    for c in countries:
        db.execute("INSERT OR REPLACE INTO countries VALUES (?,?,?,?,?,?)",
                   (c["code"], c["name"], int(c["mfn"]), int(c["gpt"]), int(c["ldct"]), json.dumps(c["other"])))
    for c, t in chapters.items():
        db.execute("INSERT OR REPLACE INTO chapters VALUES (?,?,?)", (c, t, sections.get(c)))

    sha = hashlib.sha256(open(xlsx, "rb").read()).hexdigest()
    counts = {k: db.execute("SELECT COUNT(*) FROM nodes WHERE level=?", (lv,)).fetchone()[0]
              for k, lv in (("headings", 4), ("tariff_items_8digit", 8), ("classifications_10digit", 10))}
    meta = {
        "source_edition": f"CBSA {y} Customs Tariff",
        "source_file": os.path.basename(xlsx),
        "source_url": f"{BASE}/{y}/01-99/01-99-{y}-eng.xlsx",
        "source_sha256": sha,
        "source_xlsx_modified": iso(wb.properties.modified),
        "countries_source_url": f"{BASE}/{y}/html/countries-pays-eng.html",
        "built_at": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "rows": str(len(recs)),
        "treatment_columns": json.dumps(rate_cols),
        "counts": json.dumps(counts),
        "schema_version": "1",
    }
    for k, v in meta.items():
        db.execute("INSERT INTO meta VALUES (?,?)", (k, v))
    db.commit()
    db.execute("VACUUM")
    db.close()
    os.replace(tmp, a.out)
    print(json.dumps({"out": a.out, "rows": len(recs), **counts, "treatments": rate_cols,
                      "countries": len(countries), "chapters": len(chapters), "sha256": sha}, indent=1))


if __name__ == "__main__":
    main()
