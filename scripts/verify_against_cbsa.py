#!/usr/bin/env python3
"""
Verify the built index against CBSA's raw sources:
  1. every description and every rate equals the official Excel cell (whitespace-normalised,
     '_x000D_' artefacts cleaned) - zero tolerance for changed values;
  2. MFN + preferential rates and units of measure equal CBSA's official chapter-by-chapter HTML tables;
  3. full hierarchical descriptions compared with the HTML tables (informational: the HTML sometimes
     repeats or drops repeated parent text, and a few HTML texts differ from the Excel).
Usage: python3 scripts/verify_against_cbsa.py [--html-dir data/raw/chapters]
Exit code 1 if any rate/description mismatch is found.
"""
import argparse, collections, glob, html, json, os, re, sqlite3, sys
import openpyxl

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
ap = argparse.ArgumentParser()
ap.add_argument("--xlsx", default=os.path.join(ROOT, "data/raw/01-99-2027-eng.xlsx"))
ap.add_argument("--db", default=os.path.join(ROOT, "data/tariff.sqlite"))
ap.add_argument("--html-dir", default=os.path.join(ROOT, "data/raw/chapters"))
a = ap.parse_args()

norm = lambda s: re.sub(r"\s+", " ", (s or "").replace("_x000D_", "")).strip()
loose = lambda s: re.sub(r"\s+", "", (s or "").replace("_x000D_", ""))  # ignore whitespace placement only
wb = openpyxl.load_workbook(a.xlsx, read_only=True)
rows = list(wb[wb.sheetnames[0]].iter_rows(values_only=True))
hdr = [str(h).strip() for h in rows[0]]
rows = rows[1:]
tcols = hdr[11:38]
db = sqlite3.connect(a.db)
stats = collections.Counter()
problems = []
html_blank = []

# HTML tables (optional)
H = {}
for f in sorted(glob.glob(os.path.join(a.html_dir, "ch*.html"))):
    s = open(f, encoding="utf-8", errors="ignore").read()
    for tr in re.findall(r"<tr[^>]*>(.*?)</tr>", s, flags=re.S):
        tds = re.findall(r"<td[^>]*>(.*?)</td>", tr, flags=re.S)
        if len(tds) < 6:
            continue
        cells = [html.unescape(re.sub(r"<br\s*/?>", "\n", t)) for t in tds]
        cells = [re.sub(r"<[^>]+>", "", c).strip() for c in cells]
        H[(cells[0], cells[1])] = cells

def hkey(code):
    d = re.sub(r"\D", "", code)
    if len(d) == 10:
        return (d[:4] + "." + d[4:6] + "." + d[6:8], d[8:10])
    if len(d) == 8:
        return (code, "") if (code, "") in H else (code, "00")
    return (code, "")

def parse_pref(txt):
    pref = {}
    for seg in txt.split("\n"):
        seg = seg.strip()
        if not seg:
            continue
        if ":" in seg:
            codes, rate = seg.split(":", 1)
            for c in codes.split(","):
                pref[c.strip()] = norm(rate)
        else:
            for m in re.finditer(r"([A-Z]+)\s+(.*?)(?:, (?=[A-Z]+ )|$)", seg):
                pref[m.group(1)] = norm(m.group(2))
    return pref

for r in rows:
    code = str(r[0]).strip()
    n = db.execute("SELECT id, description, full_description, uom, level, tariff_item_id FROM nodes WHERE code=?", (code,)).fetchone()
    if not n:
        stats["missing_in_index"] += 1; problems.append(("missing", code)); continue
    nid, desc, full, uom, level, item = n
    stats["rows_checked"] += 1
    raw = "\n".join(norm(str(x)) for x in (r[6], r[7], r[8]) if x not in (None, ""))
    if loose(raw) != loose(desc):
        stats["description_mismatch"] += 1; problems.append(("desc", code))
    if level == 8:
        rates = dict(db.execute("SELECT treatment, rate FROM rates WHERE node_id=?", (nid,)).fetchall())
        for j, c in enumerate(tcols):
            v = r[11 + j]
            v = None if v in (None, "") else norm(str(v))
            stats["excel_rate_cells_checked"] += 1
            if rates.get(c) != v:
                stats["excel_rate_mismatch"] += 1; problems.append(("excel_rate", code, c, v, rates.get(c)))
    if H:
        k = hkey(code)
        if k in H:
            h = H[k]
            stats["html_rows_compared"] += 1
            rates = dict(db.execute("SELECT treatment, rate FROM rates WHERE node_id=?", (item if level > 8 else nid,)).fetchall())
            if level >= 8:
                if norm(h[4]) != norm(rates.get("MFN")):
                    if not norm(h[4]):
                        # CBSA's HTML table leaves the MFN cell empty for a few items; the Excel value is kept
                        stats["html_mfn_blank_in_html_only"] += 1; html_blank.append((code, rates.get("MFN")))
                    else:
                        stats["html_mfn_mismatch"] += 1; problems.append(("html_mfn", code, h[4], rates.get("MFN")))
                pref = parse_pref(h[5])
                for c in tcols:
                    if c in ("MFN", "GT"):
                        continue
                    if (pref.get(c) or None) != (norm(rates.get(c)) or None):
                        stats["html_pref_mismatch"] += 1; problems.append(("html_pref", code, c, pref.get(c), rates.get(c)))
                if level == 10 and (h[3] or None) != (uom or None):
                    stats["html_uom_mismatch"] += 1; problems.append(("html_uom", code, h[3], uom))
            if norm(h[2]) == norm(full):
                stats["html_full_description_identical"] += 1
            else:
                stats["html_full_description_differs"] += 1

print(json.dumps(dict(sorted(stats.items())), indent=1))
for p in problems[:40]:
    print(p)
if html_blank:
    print("note: HTML MFN cell empty (Excel value used):", sorted(set(html_blank)))
bad = sum(stats[k] for k in stats if k.endswith("mismatch")) + stats["missing_in_index"]
print("RESULT:", "PASS - no mismatches" if bad == 0 else f"FAIL - {bad} mismatches")
sys.exit(0 if bad == 0 else 1)
