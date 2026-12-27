#!/usr/bin/env python3
"""
Build the local US HTS index (SQLite + FTS5) from the official USITC
Harmonized Tariff Schedule JSON (CSV fallback).

Usage:
  python3 scripts/build_data.py                 # use files already in data/raw
  python3 scripts/build_data.py --download      # discover latest revision, download, rebuild

USITC occasionally returns HTTP 403 to naive clients, and the revision number
changes over time. Downloads use a browser-like User-Agent, retries with
exponential backoff, archive/JSON discovery, CSV fallback, and the HTS
export API when those succeed.
"""
from __future__ import annotations

import argparse
import csv
import datetime as dt
import gzip
import hashlib
import io
import json
import os
import re
import sqlite3
import ssl
import sys
import time
import urllib.error
import urllib.request
from typing import Any

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
RAW = os.path.join(ROOT, "data", "raw")
DB_PATH = os.path.join(ROOT, "data", "hts.sqlite")

KNOWN_JSON = "https://www.usitc.gov/sites/default/files/tata/hts/hts_2026_revision_24_json.json"
KNOWN_CSV = "https://www.usitc.gov/sites/default/files/tata/hts/hts_2026_revision_24_csv.csv"
ARCHIVE_URL = "https://www.usitc.gov/harmonized_tariff_information/hts/archive/list"
HTS_HOME = "https://www.usitc.gov/harmonized_tariff_information"
REST_BASE = "https://hts.usitc.gov/reststop"

UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)

PROGRAMS = [
    # spi, name, countries (ISO-2), notes
    ("A", "Generalized System of Preferences (GSP)", [],
     "GSP expired on December 31, 2020 and remains unrenewed; Column 1 General rates apply until Congress renews it."),
    ("A+", "GSP least-developed beneficiary developing countries", [],
     "Subset of GSP for least-developed beneficiaries. GSP is currently expired."),
    ("A*", "GSP with country exclusions on this line", [],
     "Certain GSP countries are excluded for the annotated subheading. GSP is currently expired."),
    ("AU", "United States-Australia Free Trade Agreement", ["AU"], ""),
    ("B", "Automotive Products Trade Act (APTA)", ["CA"], "Limited automotive articles from Canada."),
    ("BH", "United States-Bahrain Free Trade Agreement", ["BH"], ""),
    ("C", "Agreement on Trade in Civil Aircraft", [],
     "Product-based duty-free treatment for civil aircraft articles; not a country FTA."),
    ("CA", "Legacy NAFTA / Canada special rate (chapter 99)", ["CA"],
     "Appears mainly in Chapter 99. Current USMCA claims use SPI S or S+."),
    ("CL", "United States-Chile Free Trade Agreement", ["CL"], ""),
    ("CO", "United States-Colombia Trade Promotion Agreement", ["CO"], ""),
    ("D", "African Growth and Opportunity Act (AGOA)", [], ""),
    ("E", "Caribbean Basin Initiative (CBI / CBERA)", [], ""),
    ("E*", "CBI with country exclusions on this line", [], ""),
    ("IL", "United States-Israel Free Trade Agreement", ["IL"], ""),
    ("J", "Andean Trade Preference Act", ["BO", "CO", "EC", "PE"],
     "Most ATPA/ATPDEA authorities have lapsed; confirm current CBP guidance."),
    ("J*", "Andean Trade Preference with exclusions", ["BO", "EC"], ""),
    ("JO", "United States-Jordan Free Trade Agreement", ["JO"], ""),
    ("JP", "United States-Japan Trade Agreement", ["JP"], ""),
    ("K", "Agreement on Trade in Pharmaceutical Products", [],
     "Product-based duty-free treatment for listed pharmaceuticals; not a country FTA."),
    ("KR", "United States-Korea Free Trade Agreement (KORUS)", ["KR"], ""),
    ("L", "Uruguay Round concessions on intermediate chemicals for dyes", [],
     "Product-based concession; not a country FTA."),
    ("MA", "United States-Morocco Free Trade Agreement", ["MA"], ""),
    ("MX", "Legacy NAFTA / Mexico special rate (chapter 99)", ["MX"],
     "Appears mainly in Chapter 99. Current USMCA claims use SPI S or S+."),
    ("NP", "Nepal Preference Program", ["NP"], ""),
    ("OM", "United States-Oman Free Trade Agreement", ["OM"], ""),
    ("P", "Dominican Republic-Central America FTA (CAFTA-DR)", ["CR", "DO", "SV", "GT", "HN", "NI"], ""),
    ("P+", "CAFTA-DR tariff preference level / special textile treatment", ["CR", "DO", "SV", "GT", "HN", "NI"], ""),
    ("PA", "United States-Panama Trade Promotion Agreement", ["PA"], ""),
    ("PE", "United States-Peru Trade Promotion Agreement", ["PE"], ""),
    ("R", "Caribbean Basin Trade Partnership Act (CBTPA)", [], ""),
    ("S", "United States-Mexico-Canada Agreement (USMCA)", ["CA", "MX"],
     "SPI S is used for the vast majority of USMCA claims. Originating goods are also exempt from MPF."),
    ("S+", "USMCA agricultural TRQ / textile TPL treatment", ["CA", "MX"],
     "Used when the HTS provides different USMCA treatment by country, often via Chapter 98/99 references."),
    ("SG", "United States-Singapore Free Trade Agreement", ["SG"], ""),
]

# AGOA beneficiaries commonly designated; confirm current proclamations.
AGOA = [
    "AO", "BJ", "BW", "CV", "TD", "KM", "CG", "CD", "CI", "DJ", "SZ", "GA", "GM", "GH",
    "GN", "GW", "KE", "LS", "LR", "MG", "MW", "MU", "MZ", "NA", "NG", "ST", "SN", "SL",
    "ZA", "TZ", "TG", "ZM",
]
CBI = [
    "AG", "AW", "BS", "BB", "BZ", "VG", "CW", "DM", "GD", "GY", "HT", "JM", "MS", "KN",
    "LC", "VC", "TT",
]
CBTPA = ["BB", "BZ", "GY", "HT", "JM", "KN", "LC", "TT"]
GSP_LDC = [
    "AF", "AO", "BJ", "BT", "BF", "MM", "BI", "KH", "CF", "TD", "KM", "CD", "DJ", "ET",
    "GM", "GN", "GW", "HT", "KI", "LS", "LR", "MG", "MW", "ML", "MR", "MZ", "NP", "NE",
    "YE", "RW", "WS", "ST", "SN", "SL", "SB", "SO", "SS", "TZ", "TL", "TG", "TV", "UG",
    "VU", "ZM",
]
GSP = sorted(set(GSP_LDC + [
    "AL", "DZ", "AR", "AM", "AZ", "BZ", "BA", "BR", "CM", "CV", "CG", "DM", "EC", "EG",
    "SZ", "FJ", "GA", "GE", "GH", "GD", "GY", "ID", "IQ", "JM", "JO", "KZ", "KE", "XK",
    "KG", "LB", "MV", "MU", "MD", "MN", "ME", "NA", "NG", "MK", "PK", "PG", "PY", "PH",
    "LC", "VC", "RS", "ZA", "LK", "SR", "TH", "TO", "TN", "UA", "UZ", "ZW",
]))

COLUMN2 = {"CU", "KP", "RU", "BY"}

COUNTRY_NAMES = {
    "AF": "Afghanistan", "AL": "Albania", "DZ": "Algeria", "AO": "Angola", "AG": "Antigua and Barbuda",
    "AR": "Argentina", "AM": "Armenia", "AW": "Aruba", "AU": "Australia", "AT": "Austria",
    "AZ": "Azerbaijan", "BS": "Bahamas", "BH": "Bahrain", "BD": "Bangladesh", "BB": "Barbados",
    "BY": "Belarus", "BE": "Belgium", "BZ": "Belize", "BJ": "Benin", "BT": "Bhutan",
    "BO": "Bolivia", "BA": "Bosnia and Herzegovina", "BW": "Botswana", "BR": "Brazil",
    "VG": "British Virgin Islands", "BN": "Brunei", "BG": "Bulgaria", "BF": "Burkina Faso",
    "BI": "Burundi", "KH": "Cambodia", "CM": "Cameroon", "CA": "Canada", "CV": "Cabo Verde",
    "CF": "Central African Republic", "TD": "Chad", "CL": "Chile", "CN": "China",
    "CO": "Colombia", "KM": "Comoros", "CG": "Congo", "CD": "Congo (Kinshasa)", "CR": "Costa Rica",
    "CI": "Cote d'Ivoire", "HR": "Croatia", "CU": "Cuba", "CW": "Curacao", "CY": "Cyprus",
    "CZ": "Czechia", "DK": "Denmark", "DJ": "Djibouti", "DM": "Dominica", "DO": "Dominican Republic",
    "EC": "Ecuador", "EG": "Egypt", "SV": "El Salvador", "GQ": "Equatorial Guinea", "ER": "Eritrea",
    "EE": "Estonia", "SZ": "Eswatini", "ET": "Ethiopia", "FJ": "Fiji", "FI": "Finland",
    "FR": "France", "GA": "Gabon", "GM": "Gambia", "GE": "Georgia", "DE": "Germany", "GH": "Ghana",
    "GR": "Greece", "GD": "Grenada", "GT": "Guatemala", "GN": "Guinea", "GW": "Guinea-Bissau",
    "GY": "Guyana", "HT": "Haiti", "HN": "Honduras", "HK": "Hong Kong", "HU": "Hungary",
    "IS": "Iceland", "IN": "India", "ID": "Indonesia", "IR": "Iran", "IQ": "Iraq", "IE": "Ireland",
    "IL": "Israel", "IT": "Italy", "JM": "Jamaica", "JP": "Japan", "JO": "Jordan",
    "KZ": "Kazakhstan", "KE": "Kenya", "KI": "Kiribati", "KP": "North Korea", "KR": "South Korea",
    "XK": "Kosovo", "KW": "Kuwait", "KG": "Kyrgyzstan", "LA": "Laos", "LV": "Latvia",
    "LB": "Lebanon", "LS": "Lesotho", "LR": "Liberia", "LY": "Libya", "LT": "Lithuania",
    "LU": "Luxembourg", "MO": "Macao", "MG": "Madagascar", "MW": "Malawi", "MY": "Malaysia",
    "MV": "Maldives", "ML": "Mali", "MT": "Malta", "MR": "Mauritania", "MU": "Mauritius",
    "MX": "Mexico", "MD": "Moldova", "MN": "Mongolia", "ME": "Montenegro", "MS": "Montserrat",
    "MA": "Morocco", "MZ": "Mozambique", "MM": "Burma", "NA": "Namibia", "NP": "Nepal",
    "NL": "Netherlands", "NZ": "New Zealand", "NI": "Nicaragua", "NE": "Niger", "NG": "Nigeria",
    "MK": "North Macedonia", "NO": "Norway", "OM": "Oman", "PK": "Pakistan", "PA": "Panama",
    "PG": "Papua New Guinea", "PY": "Paraguay", "PE": "Peru", "PH": "Philippines", "PL": "Poland",
    "PT": "Portugal", "QA": "Qatar", "RO": "Romania", "RU": "Russia", "RW": "Rwanda",
    "KN": "Saint Kitts and Nevis", "LC": "Saint Lucia", "VC": "Saint Vincent and the Grenadines",
    "WS": "Samoa", "ST": "Sao Tome and Principe", "SA": "Saudi Arabia", "SN": "Senegal",
    "RS": "Serbia", "SL": "Sierra Leone", "SG": "Singapore", "SK": "Slovakia", "SI": "Slovenia",
    "SB": "Solomon Islands", "SO": "Somalia", "ZA": "South Africa", "SS": "South Sudan",
    "ES": "Spain", "LK": "Sri Lanka", "SD": "Sudan", "SR": "Suriname", "SE": "Sweden",
    "CH": "Switzerland", "SY": "Syria", "TW": "Taiwan", "TJ": "Tajikistan", "TZ": "Tanzania",
    "TH": "Thailand", "TL": "Timor-Leste", "TG": "Togo", "TO": "Tonga", "TT": "Trinidad and Tobago",
    "TN": "Tunisia", "TR": "Turkey", "TM": "Turkmenistan", "TV": "Tuvalu", "UG": "Uganda",
    "UA": "Ukraine", "AE": "United Arab Emirates", "GB": "United Kingdom", "US": "United States",
    "UY": "Uruguay", "UZ": "Uzbekistan", "VU": "Vanuatu", "VE": "Venezuela", "VN": "Vietnam",
    "YE": "Yemen", "ZM": "Zambia", "ZW": "Zimbabwe",
}


def log(msg: str) -> None:
    print(msg, flush=True)


def browser_headers(url: str) -> dict[str, str]:
    headers = {
        "User-Agent": UA,
        "Accept": "application/json,text/csv,text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "en-US,en;q=0.9",
        "Cache-Control": "no-cache",
        "Upgrade-Insecure-Requests": "1",
    }
    # reststop rejects requests that send an Origin header (CORS).
    if "hts.usitc.gov" in url:
        headers["Referer"] = "https://hts.usitc.gov/"
    else:
        headers["Referer"] = HTS_HOME
        headers["Sec-Fetch-Dest"] = "document"
        headers["Sec-Fetch-Mode"] = "navigate"
        headers["Sec-Fetch-Site"] = "same-origin"
    return headers


def fetch_bytes(url: str, timeout: int = 180, retries: int = 6) -> bytes:
    last_err: Exception | None = None
    ctx = ssl.create_default_context()
    for attempt in range(1, retries + 1):
        req = urllib.request.Request(url, headers=browser_headers(url))
        try:
            with urllib.request.urlopen(req, timeout=timeout, context=ctx) as resp:
                data = resp.read()
                encoding = (resp.headers.get("Content-Encoding") or "").lower()
                if encoding == "gzip" or data[:2] == b"\x1f\x8b":
                    try:
                        data = gzip.decompress(data)
                    except OSError:
                        pass
                if resp.status != 200:
                    raise RuntimeError(f"HTTP {resp.status} for {url}")
                if data[:15].lstrip().lower().startswith(b"<html") or b"Access Denied" in data[:400]:
                    raise RuntimeError(f"USITC returned an HTML denial page for {url}")
                log(f"downloaded {url} ({len(data)} bytes) on attempt {attempt}")
                return data
        except Exception as e:  # noqa: BLE001
            last_err = e
            wait = min(32, 2 ** attempt)
            log(f"download failed ({attempt}/{retries}) {url}: {e}; retrying in {wait}s")
            time.sleep(wait)
    raise RuntimeError(f"Failed to download {url}: {last_err}")


def fetch_text(url: str) -> str:
    return fetch_bytes(url).decode("utf-8", errors="replace")


def discover_latest() -> dict[str, str]:
    """Return {label, json_url, csv_url, year, revision}."""
    discovered: dict[str, str] = {
        "label": "2026 HTS Revision 24",
        "json_url": KNOWN_JSON,
        "csv_url": KNOWN_CSV,
        "year": "2026",
        "revision": "24",
    }
    html = ""
    try:
        html = fetch_text(ARCHIVE_URL)
    except Exception as e:  # noqa: BLE001
        log(f"archive discovery failed: {e}")
        try:
            html = fetch_text(HTS_HOME)
        except Exception as e2:  # noqa: BLE001
            log(f"HTS home discovery failed: {e2}")
            return discovered

    json_hrefs = re.findall(r'href="([^"]+_json\.json)"', html, flags=re.I)
    csv_hrefs = re.findall(r'href="([^"]+_csv\.csv)"', html, flags=re.I)
    labels = re.findall(r'(20\d{2})\s+HTS\s+(Basic Edition|Revision\s+(\d+))', html, flags=re.I)

    def abs_url(href: str) -> str:
        if href.startswith("http"):
            return href
        if href.startswith("/"):
            return "https://www.usitc.gov" + href
        return "https://www.usitc.gov/" + href.lstrip("./")

    best = None  # (year, rev_num, label, json, csv)
    for year, kind, rev in labels:
        year_i = int(year)
        rev_i = int(rev) if rev else 0
        label = f"{year} HTS {kind.strip()}"
        json_url = None
        csv_url = None
        token = f"hts_{year}_revision_{rev_i}" if rev else f"hts_{year}_basic"
        for href in json_hrefs:
            if token.replace("_basic", "") in href.lower() or (not rev and "basic" in href.lower() and year in href):
                json_url = abs_url(href)
                break
        if not json_url:
            if rev:
                json_url = f"https://www.usitc.gov/sites/default/files/tata/hts/hts_{year}_revision_{rev_i}_json.json"
            else:
                json_url = f"https://www.usitc.gov/sites/default/files/tata/hts/hts_{year}_basic_edition_json.json"
        for href in csv_hrefs:
            if token.replace("_basic", "") in href.lower() or (not rev and "basic" in href.lower() and year in href):
                csv_url = abs_url(href)
                break
        if not csv_url:
            csv_url = json_url.replace("_json.json", "_csv.csv")
        cand = (year_i, rev_i, label, json_url, csv_url)
        if best is None or cand[:2] > best[:2]:
            best = cand

    # Also consider explicit JSON filenames even if labels failed.
    for href in json_hrefs:
        m = re.search(r'hts_(20\d{2})_revision_(\d+)_json\.json', href, flags=re.I)
        if not m:
            continue
        year_i, rev_i = int(m.group(1)), int(m.group(2))
        cand = (year_i, rev_i, f"{year_i} HTS Revision {rev_i}", abs_url(href),
                abs_url(href).replace("_json.json", "_csv.csv"))
        if best is None or cand[:2] > best[:2]:
            best = cand

    if best:
        discovered = {
            "label": best[2],
            "json_url": best[3],
            "csv_url": best[4],
            "year": str(best[0]),
            "revision": str(best[1]),
        }
        log(f"discovered latest HTS: {discovered['label']} -> {discovered['json_url']}")
    return discovered


def try_rest_export() -> bytes | None:
    url = f"{REST_BASE}/exportList?from=0101&to=9999&format=JSON&styles=false"
    try:
        data = fetch_bytes(url, retries=3)
        parsed = json.loads(data)
        if isinstance(parsed, list) and len(parsed) > 1000:
            log(f"reststop exportList returned {len(parsed)} rows")
            return data
    except Exception as e:  # noqa: BLE001
        log(f"reststop exportList unavailable: {e}")
    return None


def digits_of(htsno: str) -> str:
    return re.sub(r"\D", "", htsno or "")


def format_hts(digits: str) -> str:
    if not digits:
        return ""
    if len(digits) <= 4:
        return digits
    out = digits[:4] + "." + digits[4:6]
    if len(digits) > 6:
        out += "." + digits[6:8]
    if len(digits) > 8:
        out += "." + digits[8:10]
    return out


def clean_text(s: Any) -> str:
    if s is None:
        return ""
    t = str(s).replace("\xa0", " ")
    t = re.sub(r"<[^>]+>", "", t)
    t = re.sub(r"\s+", " ", t).strip()
    return t


def parse_special_programs(special: str) -> list[dict[str, str]]:
    """Parse HTS Special-column text into [{spi, rate}]."""
    text = clean_text(special)
    if not text:
        return []
    results: list[dict[str, str]] = []
    # Capture rate text immediately before a parenthetical SPI list.
    pattern = re.compile(
        r'(?P<rate>(?:Free|No change\.?|See [^()]+?|The [^()]+?|A duty [^()]+?|'
        r'[^()]+?))\s*\((?P<spis>[A-Z0-9+*,.\s]+)\)',
        flags=re.I,
    )
    consumed = []
    for m in pattern.finditer(text):
        rate = clean_text(m.group("rate")).rstrip(" ;,")
        # Drop leading conjunctions leftover from previous clause.
        rate = re.sub(r'^(and|or)\s+', '', rate, flags=re.I)
        spis = []
        for tok in re.split(r"[,\s]+", m.group("spis")):
            tok = tok.strip().rstrip(".")
            if re.fullmatch(r"[A-Z][A-Z0-9+*]*", tok):
                spis.append(tok)
        if not spis:
            continue
        for spi in spis:
            results.append({"spi": spi, "rate": rate or text})
        consumed.append(m.span())
    if not results and text:
        results.append({"spi": "", "rate": text})
    return results


def csv_to_rows(raw: bytes) -> list[dict[str, Any]]:
    text = raw.decode("utf-8-sig", errors="replace")
    reader = csv.DictReader(io.StringIO(text))
    if not reader.fieldnames:
        raise RuntimeError("CSV has no header")
    fields = {re.sub(r"[^a-z0-9]+", "", (h or "").lower()): h for h in reader.fieldnames}

    def col(*names: str) -> str | None:
        for n in names:
            key = re.sub(r"[^a-z0-9]+", "", n.lower())
            if key in fields:
                return fields[key]
        return None

    c_hts = col("HTS Number", "HTSNumber", "htsno")
    c_indent = col("Indent", "indent")
    c_desc = col("Description", "description")
    c_unit = col("Unit of Quantity", "Unit of Quantity", "units")
    c_gen = col("General Rate of Duty", "General", "general")
    c_spec = col("Special Rate of Duty", "Special", "special")
    c_other = col("Column 2 Rate of Duty", "Column 2", "other")
    c_quota = col("Quota Quantity", "quotaQuantity")
    c_add = col("Additional Duties", "additionalDuties")
    rows = []
    for rec in reader:
        units_raw = rec.get(c_unit, "") if c_unit else ""
        units = [u.strip() for u in re.split(r"[;]", units_raw) if u.strip()] if units_raw else []
        rows.append({
            "htsno": (rec.get(c_hts) or "").strip() if c_hts else "",
            "indent": (rec.get(c_indent) or "0").strip() if c_indent else "0",
            "description": rec.get(c_desc) or "" if c_desc else "",
            "units": units,
            "general": rec.get(c_gen) or "" if c_gen else "",
            "special": rec.get(c_spec) or "" if c_spec else "",
            "other": rec.get(c_other) or "" if c_other else "",
            "footnotes": [],
            "quotaQuantity": rec.get(c_quota) or "" if c_quota else "",
            "additionalDuties": rec.get(c_add) or "" if c_add else "",
        })
    return rows


def load_source_rows(download: bool) -> tuple[list[dict[str, Any]], dict[str, str]]:
    os.makedirs(RAW, exist_ok=True)
    json_path = os.path.join(RAW, "hts.json")
    csv_path = os.path.join(RAW, "hts.csv")
    meta_path = os.path.join(RAW, "source.json")
    source_meta = {
        "label": "2026 HTS Revision 24",
        "json_url": KNOWN_JSON,
        "csv_url": KNOWN_CSV,
        "year": "2026",
        "revision": "24",
        "format": "json",
    }

    if download or not (os.path.exists(json_path) or os.path.exists(csv_path)):
        discovered = discover_latest()
        source_meta.update(discovered)
        data = None
        used_url = None
        fmt = "json"
        for url in [discovered["json_url"], KNOWN_JSON]:
            try:
                data = fetch_bytes(url)
                used_url = url
                fmt = "json"
                break
            except Exception as e:  # noqa: BLE001
                log(f"JSON download failed for {url}: {e}")
        if data is None:
            rest = try_rest_export()
            if rest:
                data = rest
                used_url = f"{REST_BASE}/exportList?from=0101&to=9999&format=JSON&styles=false"
                fmt = "json"
        if data is None:
            for url in [discovered["csv_url"], KNOWN_CSV]:
                try:
                    data = fetch_bytes(url)
                    used_url = url
                    fmt = "csv"
                    break
                except Exception as e:  # noqa: BLE001
                    log(f"CSV download failed for {url}: {e}")
        if data is None:
            raise SystemExit("Unable to download USITC HTS JSON or CSV after retries and fallbacks.")
        if fmt == "json":
            with open(json_path, "wb") as f:
                f.write(data)
        else:
            with open(csv_path, "wb") as f:
                f.write(data)
        source_meta["format"] = fmt
        source_meta["url"] = used_url or discovered["json_url"]
        source_meta["sha256"] = hashlib.sha256(data).hexdigest()
        with open(meta_path, "w") as f:
            json.dump(source_meta, f, indent=2)
    else:
        if os.path.exists(meta_path):
            with open(meta_path) as f:
                source_meta.update(json.load(f))

    if os.path.exists(json_path) and source_meta.get("format", "json") == "json":
        with open(json_path, "rb") as f:
            raw = f.read()
        rows = json.loads(raw)
        source_meta.setdefault("url", source_meta.get("json_url", KNOWN_JSON))
        source_meta["sha256"] = hashlib.sha256(raw).hexdigest()
        source_meta["format"] = "json"
    elif os.path.exists(csv_path):
        with open(csv_path, "rb") as f:
            raw = f.read()
        rows = csv_to_rows(raw)
        source_meta.setdefault("url", source_meta.get("csv_url", KNOWN_CSV))
        source_meta["sha256"] = hashlib.sha256(raw).hexdigest()
        source_meta["format"] = "csv"
    else:
        raise SystemExit("No HTS JSON or CSV found in data/raw. Run with --download.")

    if not isinstance(rows, list) or len(rows) < 1000:
        raise SystemExit(f"Unexpected HTS payload: {type(rows)} length {getattr(rows, '__len__', lambda: '?')()}")
    # Inspect schema of the first coded row.
    sample = next((r for r in rows if isinstance(r, dict)), None)
    if not sample or "description" not in sample:
        raise SystemExit(f"HTS JSON schema missing description field: {sample}")
    log(f"loaded {len(rows)} HTS rows; sample keys={sorted(sample.keys())}")
    return rows, source_meta


def inherit_rates(built: list[dict[str, Any]]) -> None:
    by_id = {r["id"]: r for r in built}
    for row in built:
        src = row
        seen = set()
        while src and not (src["general"] or src["special"] or src["other"]):
            if src["id"] in seen:
                break
            seen.add(src["id"])
            pid = src["parent_id"]
            src = by_id.get(pid) if pid else None
        row["rate_source_id"] = src["id"] if src else row["id"]
        if src and src["id"] != row["id"]:
            if not row["general"]:
                row["general_inherited"] = src["general"]
            if not row["special"]:
                row["special_inherited"] = src["special"]
            if not row["other"]:
                row["other_inherited"] = src["other"]
        row["general_effective"] = row["general"] or row.get("general_inherited") or ""
        row["special_effective"] = row["special"] or row.get("special_inherited") or ""
        row["other_effective"] = row["other"] or row.get("other_inherited") or ""


def build_hierarchy(rows: list[dict[str, Any]]) -> list[dict[str, Any]]:
    built: list[dict[str, Any]] = []
    stack: list[dict[str, Any]] = []
    for i, raw in enumerate(rows, start=1):
        indent = int(str(raw.get("indent") or "0") or 0)
        htsno = clean_text(raw.get("htsno"))
        digits = digits_of(htsno)
        desc = clean_text(raw.get("description"))
        while stack and stack[-1]["indent"] >= indent:
            stack.pop()
        parent = stack[-1] if stack else None
        parts = [p["description"] for p in stack if p["description"]]
        if desc:
            parts.append(desc)
        full = " - ".join(parts)
        chapter = digits[:2] if len(digits) >= 2 else (parent["chapter"] if parent else "")
        units = raw.get("units") or []
        if isinstance(units, str):
            units = [units] if units else []
        footnotes = raw.get("footnotes") or []
        rec = {
            "id": i,
            "htsno": htsno,
            "digits": digits,
            "formatted": format_hts(digits) if digits else "",
            "indent": indent,
            "description": desc,
            "full_description": full,
            "parent_id": parent["id"] if parent else None,
            "chapter": chapter,
            "general": clean_text(raw.get("general")),
            "special": clean_text(raw.get("special")),
            "other": clean_text(raw.get("other")),
            "units": units,
            "footnotes": footnotes,
            "quota_quantity": clean_text(raw.get("quotaQuantity")),
            "additional_duties": clean_text(raw.get("additionalDuties") or raw.get("addiitionalDuties")),
            "digit_len": len(digits),
            "is_10_digit": 1 if len(digits) == 10 else 0,
        }
        built.append(rec)
        stack.append(rec)
    inherit_rates(built)
    # Inherit units from descendants when a parent has none.
    children: dict[int, list[dict[str, Any]]] = {}
    for r in built:
        if r["parent_id"]:
            children.setdefault(r["parent_id"], []).append(r)

    def collect_units(node: dict[str, Any]) -> list[str]:
        if node["units"]:
            return list(node["units"])
        found: list[str] = []
        for ch in children.get(node["id"], []):
            for u in collect_units(ch):
                if u not in found:
                    found.append(u)
        node["units_effective"] = found
        return found

    for r in built:
        if r["parent_id"] is None:
            collect_units(r)
    for r in built:
        r.setdefault("units_effective", list(r["units"]))
    return built


def program_countries(spi: str) -> list[str]:
    if spi in ("A", "A*"):
        return GSP
    if spi == "A+":
        return GSP_LDC
    if spi == "D":
        return AGOA
    if spi in ("E", "E*"):
        return CBI
    if spi == "R":
        return CBTPA
    for code, _name, countries, _note in PROGRAMS:
        if code == spi:
            return list(countries)
    return []


def write_db(built: list[dict[str, Any]], source_meta: dict[str, str]) -> None:
    if os.path.exists(DB_PATH):
        os.remove(DB_PATH)
    con = sqlite3.connect(DB_PATH)
    cur = con.cursor()
    cur.executescript(
        """
        PRAGMA journal_mode = OFF;
        PRAGMA synchronous = OFF;
        CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
        CREATE TABLE hts_rows (
          id INTEGER PRIMARY KEY,
          htsno TEXT,
          digits TEXT,
          formatted TEXT,
          indent INTEGER,
          description TEXT,
          full_description TEXT,
          parent_id INTEGER,
          chapter TEXT,
          general TEXT,
          special TEXT,
          other TEXT,
          general_effective TEXT,
          special_effective TEXT,
          other_effective TEXT,
          units_json TEXT,
          units_effective_json TEXT,
          footnotes_json TEXT,
          quota_quantity TEXT,
          additional_duties TEXT,
          rate_source_id INTEGER,
          digit_len INTEGER,
          is_10_digit INTEGER
        );
        CREATE INDEX idx_hts_digits ON hts_rows(digits);
        CREATE INDEX idx_hts_chapter ON hts_rows(chapter);
        CREATE INDEX idx_hts_parent ON hts_rows(parent_id);
        CREATE INDEX idx_hts_len ON hts_rows(digit_len);
        CREATE TABLE special_rates (
          row_id INTEGER,
          spi TEXT,
          rate TEXT
        );
        CREATE INDEX idx_special_row ON special_rates(row_id);
        CREATE TABLE programs (
          spi TEXT PRIMARY KEY,
          name TEXT,
          countries_json TEXT,
          note TEXT
        );
        CREATE TABLE countries (
          code TEXT PRIMARY KEY,
          name TEXT,
          column2 INTEGER,
          programs_json TEXT
        );
        """
    )
    cur.execute(
        """CREATE VIRTUAL TABLE hts_fts USING fts5(
             htsno, digits, description, full_description,
             content='hts_rows', content_rowid='id'
           )"""
    )

    for r in built:
        cur.execute(
            """INSERT INTO hts_rows VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",
            (
                r["id"], r["htsno"], r["digits"], r["formatted"], r["indent"], r["description"],
                r["full_description"], r["parent_id"], r["chapter"], r["general"], r["special"],
                r["other"], r["general_effective"], r["special_effective"], r["other_effective"],
                json.dumps(r["units"]), json.dumps(r.get("units_effective") or r["units"]),
                json.dumps(r["footnotes"]), r["quota_quantity"], r["additional_duties"],
                r["rate_source_id"], r["digit_len"], r["is_10_digit"],
            ),
        )
        cur.execute(
            "INSERT INTO hts_fts(rowid, htsno, digits, description, full_description) VALUES (?,?,?,?,?)",
            (r["id"], r["htsno"], r["digits"], r["description"], r["full_description"]),
        )
        parsed = parse_special_programs(r["special_effective"])
        for p in parsed:
            if p["spi"]:
                cur.execute("INSERT INTO special_rates(row_id, spi, rate) VALUES (?,?,?)",
                            (r["id"], p["spi"], p["rate"]))

    for spi, name, _countries, note in PROGRAMS:
        cur.execute(
            "INSERT INTO programs(spi, name, countries_json, note) VALUES (?,?,?,?)",
            (spi, name, json.dumps(program_countries(spi)), note),
        )

    country_programs: dict[str, list[str]] = {code: [] for code in COUNTRY_NAMES}
    for spi, _name, _c, _n in PROGRAMS:
        for iso in program_countries(spi):
            country_programs.setdefault(iso, [])
            if spi not in country_programs[iso]:
                country_programs[iso].append(spi)
            if iso not in COUNTRY_NAMES:
                COUNTRY_NAMES[iso] = iso
    for code, name in sorted(COUNTRY_NAMES.items()):
        cur.execute(
            "INSERT INTO countries(code, name, column2, programs_json) VALUES (?,?,?,?)",
            (code, name, 1 if code in COLUMN2 else 0, json.dumps(country_programs.get(code, []))),
        )

    n_rows = len(built)
    n_coded = sum(1 for r in built if r["digits"])
    n_10 = sum(1 for r in built if r["is_10_digit"])
    n_8 = sum(1 for r in built if r["digit_len"] == 8)
    meta = {
        "source_edition": source_meta.get("label", "USITC HTS"),
        "source_url": source_meta.get("url", KNOWN_JSON),
        "source_sha256": source_meta.get("sha256", ""),
        "source_format": source_meta.get("format", "json"),
        "hts_year": source_meta.get("year", ""),
        "hts_revision": source_meta.get("revision", ""),
        "row_count": str(n_rows),
        "coded_row_count": str(n_coded),
        "eight_digit_count": str(n_8),
        "ten_digit_count": str(n_10),
        "built_at": dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "attribution": "United States International Trade Commission, Harmonized Tariff Schedule of the United States",
    }
    for k, v in meta.items():
        cur.execute("INSERT INTO meta(key, value) VALUES (?,?)", (k, v))
    con.commit()
    con.close()
    log(f"wrote {DB_PATH}: rows={n_rows} coded={n_coded} 8-digit={n_8} 10-digit={n_10} edition={meta['source_edition']}")


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--download", action="store_true")
    args = parser.parse_args()
    rows, source_meta = load_source_rows(download=args.download)
    built = build_hierarchy(rows)
    write_db(built, source_meta)


if __name__ == "__main__":
    main()
