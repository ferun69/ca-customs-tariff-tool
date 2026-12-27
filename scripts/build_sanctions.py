#!/usr/bin/env python3
"""Download official Canadian sanctions XML lists and build data/sanctions.sqlite.

Sources (free, no API key):
  - Global Affairs Canada consolidated SEMA / JVCFOA list
  - Public Safety Canada currently listed terrorist entities
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import sqlite3
import sys
import time
import unicodedata
import urllib.request
import xml.etree.ElementTree as ET
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
RAW_DIR = ROOT / "data" / "raw"
DB_PATH = ROOT / "data" / "sanctions.sqlite"

SEMA_URL = (
    "https://www.international.gc.ca/world-monde/assets/office_docs/"
    "international_relations-relations_internationales/sanctions/sema-lmes.xml"
)
PSC_URL = "https://www.publicsafety.gc.ca/cnt/_xml/lstd-ntts-eng.xml"
SEMA_PAGE = (
    "https://www.international.gc.ca/world-monde/international_relations-"
    "relations_internationales/sanctions/consolidated-consolide.aspx?lang=eng"
)
PSC_PAGE = (
    "https://www.publicsafety.gc.ca/cnt/ntnl-scrt/cntr-trrrsm/lstd-ntts/"
    "crrnt-lstd-ntts-en.aspx"
)

SEMA_FILE = RAW_DIR / "sema-lmes.xml"
PSC_FILE = RAW_DIR / "lstd-ntts-eng.xml"

ATOM_NS = {"a": "http://www.w3.org/2005/Atom"}
LANG_PREFIX = re.compile(
    r"^(?:russian|belarusian|belarussian|ukrainian|farsi|persian|arabic|"
    r"english|french|chinese|spanish)\s*:\s*",
    re.I,
)
PAREN_RE = re.compile(r"\(([^)]+)\)")
WS_RE = re.compile(r"\s+")
NON_ALNUM = re.compile(r"[^\w]+", re.UNICODE)

PSC_INDIVIDUALS = {
    "james mason",
    "gulbuddin hekmatyar",
}


def utc_now() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat()


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 16), b""):
            h.update(chunk)
    return h.hexdigest()


def download(url: str, dest: Path, force: bool) -> None:
    dest.parent.mkdir(parents=True, exist_ok=True)
    if dest.exists() and dest.stat().st_size > 0 and not force:
        print(f"Using cached {dest.name} ({dest.stat().st_size} bytes)")
        return
    print(f"Downloading {url}")
    req = urllib.request.Request(url, headers={"User-Agent": "ca-sanctions-screening/1.0"})
    with urllib.request.urlopen(req, timeout=120) as resp:
        data = resp.read()
        last_modified = resp.headers.get("Last-Modified")
    dest.write_bytes(data)
    meta = dest.with_suffix(dest.suffix + ".meta.json")
    meta.write_text(json.dumps({"url": url, "last_modified": last_modified, "bytes": len(data)}))
    print(f"Wrote {dest} ({len(data)} bytes)")


def text_of(el: ET.Element | None) -> str:
    if el is None or el.text is None:
        return ""
    return WS_RE.sub(" ", el.text).strip()


def child_text(rec: ET.Element, tag: str) -> str:
    return text_of(rec.find(tag))


def english_part(value: str) -> str:
    if not value:
        return ""
    if " / " in value:
        return value.split(" / ", 1)[0].strip()
    if "/" in value and not value.startswith("http"):
        left, right = value.split("/", 1)
        # bilingual "English/French" when both sides look like names
        if left.strip() and right.strip() and not left.strip()[-1:].isdigit():
            return left.strip()
    return value.strip()


def french_part(value: str) -> str:
    if " / " in value:
        return value.split(" / ", 1)[1].strip()
    if "/" in value:
        parts = value.split("/", 1)
        if len(parts) == 2 and parts[1].strip():
            return parts[1].strip()
    return ""


def slug(value: str) -> str:
    s = unicodedata.normalize("NFKD", value or "")
    s = "".join(ch for ch in s if not unicodedata.combining(ch))
    s = s.lower()
    s = NON_ALNUM.sub("-", s).strip("-")
    return s or "unknown"


def normalize_name(value: str) -> str:
    s = unicodedata.normalize("NFKD", value or "")
    s = "".join(ch for ch in s if not unicodedata.combining(ch))
    s = s.lower().replace("&", " and ").replace("_", " ")
    out = []
    for ch in s:
        out.append(ch if ch.isalnum() else " ")
    return WS_RE.sub(" ", "".join(out)).strip()


def tokens_of(normalized: str) -> str:
    return " ".join(t for t in normalized.split(" ") if t)


def unique_keep(items: list[str]) -> list[str]:
    seen: set[str] = set()
    out: list[str] = []
    for item in items:
        key = normalize_name(item)
        if not key or key in seen:
            continue
        seen.add(key)
        out.append(WS_RE.sub(" ", item).strip())
    return out


def split_aliases(raw: str) -> list[str]:
    if not raw:
        return []
    cleaned = WS_RE.sub(" ", raw).strip()
    if cleaned.lower() in {"n/a", "na", "none", "-"}:
        return []
    chunks: list[str] = []
    for semi in re.split(r"\s*;\s*", cleaned):
        for piece in re.split(r"\s+/\s+", semi):
            for bit in re.split(r"\s*,\s*", piece):
                bit = bit.strip().strip("\"'“”‘’")
                bit = LANG_PREFIX.sub("", bit).strip()
                bit = re.sub(r"^(?:and|et|or)\s+", "", bit, flags=re.I).strip()
                bit = re.sub(r"\s+(?:and|et)$", "", bit, flags=re.I).strip()
                if bit and bit.lower() not in {"n/a", "na", "none"}:
                    chunks.append(bit)
    # PSC summaries often use "A, B and C"
    extra: list[str] = []
    for chunk in list(chunks):
        if re.search(r"\s+and\s+", chunk, flags=re.I) and "," not in chunk:
            extra.extend(p.strip() for p in re.split(r"\s+and\s+", chunk, flags=re.I) if p.strip())
    chunks.extend(extra)
    return unique_keep(chunks)


def parenthetical_aliases(name: str) -> list[str]:
    aliases = [m.group(1).strip() for m in PAREN_RE.finditer(name or "") if m.group(1).strip()]
    stripped = PAREN_RE.sub(" ", name or "")
    stripped = WS_RE.sub(" ", stripped).strip(" -–,")
    out = aliases[:]
    if stripped and normalize_name(stripped) != normalize_name(name):
        out.append(stripped)
    return unique_keep(out)


def bilingual_names(name: str) -> list[str]:
    names = [name.strip()] if name and name.strip() else []
    en = english_part(name)
    fr = french_part(name)
    if en:
        names.append(en)
    if fr:
        names.append(fr)
    names.extend(parenthetical_aliases(name))
    if en:
        names.extend(parenthetical_aliases(en))
    return unique_keep(names)


def file_mtime_iso(path: Path) -> str:
    return datetime.fromtimestamp(path.stat().st_mtime, timezone.utc).replace(microsecond=0).isoformat()


def read_download_meta(path: Path) -> dict:
    meta_path = path.with_suffix(path.suffix + ".meta.json")
    if meta_path.exists():
        try:
            return json.loads(meta_path.read_text())
        except json.JSONDecodeError:
            return {}
    return {}


def parse_sema(path: Path) -> list[dict]:
    tree = ET.parse(path)
    root = tree.getroot()
    entries: list[dict] = []
    used_ids: set[str] = set()
    for idx, rec in enumerate(root.findall("record"), start=1):
        country_raw = child_text(rec, "Country-Pays")
        country = english_part(country_raw) or country_raw
        given = child_text(rec, "GivenName-Prenom")
        last = child_text(rec, "LastName-NomDeFamille")
        entity = child_text(rec, "EntityOrShip-EntiteOuNavire")
        aliases_raw = child_text(rec, "Aliases-Alias")
        dob = child_text(rec, "DateOfBirthOrShipBuildDate-DateDeNaissanceOuDateDeConstructionDuNavire")
        title = child_text(rec, "TitleOrShipType-TitreOuTypeDeNavire")
        imo = child_text(rec, "ShipIMONumber-NumeroOMIDuNavire")
        schedule = child_text(rec, "Schedule-Annexe")
        item = child_text(rec, "Item-NumeroDarticle")
        listed = child_text(rec, "DateOfListing-DateDinscription")

        if imo:
            entity_type = "vessel"
        elif entity:
            entity_type = "entity"
        else:
            entity_type = "individual"

        if entity_type == "individual":
            primary = " ".join(p for p in (given, last) if p).strip() or given or last
        else:
            primary = english_part(entity) or entity

        if not primary:
            primary = f"SEMA record {idx}"

        base_id = f"sema-{slug(country)}-{slug(schedule) if schedule else 'na'}-{slug(item) if item else str(idx)}"
        entry_id = base_id
        n = 2
        while entry_id in used_ids:
            entry_id = f"{base_id}-{n}"
            n += 1
        used_ids.add(entry_id)

        names: list[tuple[str, str]] = []
        for nme in bilingual_names(primary if entity_type != "individual" else primary):
            names.append((nme, "primary"))
        if entity_type == "individual":
            if given and last:
                names.append((f"{last} {given}", "primary"))
                names.append((f"{last}, {given}", "primary"))
                given_parts = given.split()
                if given_parts:
                    names.append((f"{given_parts[0]} {last}", "primary"))
                    names.append((f"{last} {given_parts[0]}", "primary"))
            if entity:
                for nme in bilingual_names(entity):
                    names.append((nme, "alias"))
        else:
            if entity:
                for nme in bilingual_names(entity):
                    kind = "primary" if normalize_name(nme) == normalize_name(primary) else "alias"
                    names.append((nme, kind))
        for alias in split_aliases(aliases_raw):
            names.append((alias, "alias"))
            names.extend((p, "alias") for p in parenthetical_aliases(alias))

        # de-duplicate names, preferring primary
        dedup: dict[str, tuple[str, str]] = {}
        for nme, kind in names:
            key = normalize_name(nme)
            if not key:
                continue
            prev = dedup.get(key)
            if prev is None or (prev[1] != "primary" and kind == "primary"):
                dedup[key] = (nme, kind)

        remarks_parts = []
        if title:
            remarks_parts.append(title)
        if imo:
            remarks_parts.append(f"IMO {imo}")
        if dob:
            remarks_parts.append(("Built " if entity_type == "vessel" else "DOB ") + dob)

        entries.append(
            {
                "entry_id": entry_id,
                "list_source": "sema",
                "list_source_name": "Global Affairs Canada — Consolidated Canadian Autonomous Sanctions List",
                "entity_type": entity_type,
                "primary_name": primary,
                "given_name": given or None,
                "last_name": last or None,
                "country": country or None,
                "country_raw": country_raw or None,
                "regime": country or None,
                "schedule": schedule or None,
                "item_number": item or None,
                "date_listed": listed or None,
                "date_of_birth": dob or None,
                "ship_imo": imo or None,
                "title_or_ship_type": title or None,
                "aliases_raw": aliases_raw or None,
                "remarks": "; ".join(remarks_parts) or None,
                "official_url": SEMA_PAGE,
                "last_reviewed": None,
                "names": list(dedup.values()),
            }
        )
    return entries


def parse_psc(path: Path) -> tuple[list[dict], str | None]:
    tree = ET.parse(path)
    root = tree.getroot()
    feed_updated = root.findtext("a:updated", default="", namespaces=ATOM_NS) or None
    entries: list[dict] = []
    used_ids: set[str] = set()
    for entry in root.findall("a:entry", ATOM_NS):
        title = (entry.findtext("a:title", default="", namespaces=ATOM_NS) or "").strip()
        raw_id = (entry.findtext("a:id", default="", namespaces=ATOM_NS) or "").strip()
        summary = (entry.findtext("a:summary", default="", namespaces=ATOM_NS) or "").strip()
        content = (entry.findtext("a:content", default="", namespaces=ATOM_NS) or "").strip()
        published = (entry.findtext("a:published", default="", namespaces=ATOM_NS) or "").strip()
        updated = (entry.findtext("a:updated", default="", namespaces=ATOM_NS) or "").strip()
        link_el = entry.find("a:link", ATOM_NS)
        href = link_el.get("href") if link_el is not None else PSC_PAGE

        entry_id = f"psc-{slug(raw_id) if raw_id else slug(title)}"
        base_id = entry_id
        n = 2
        while entry_id in used_ids:
            entry_id = f"{base_id}-{n}"
            n += 1
        used_ids.add(entry_id)

        entity_type = "individual" if normalize_name(title) in PSC_INDIVIDUALS else "entity"
        names: list[tuple[str, str]] = [(title, "primary")]
        for extra in parenthetical_aliases(title):
            names.append((extra, "alias"))
        for alias in split_aliases(summary):
            names.append((alias, "alias"))

        dedup: dict[str, tuple[str, str]] = {}
        for nme, kind in names:
            key = normalize_name(nme)
            if not key:
                continue
            prev = dedup.get(key)
            if prev is None or (prev[1] != "primary" and kind == "primary"):
                dedup[key] = (nme, kind)

        entries.append(
            {
                "entry_id": entry_id,
                "list_source": "psc",
                "list_source_name": "Public Safety Canada — Currently Listed Terrorist Entities",
                "entity_type": entity_type,
                "primary_name": title,
                "given_name": None,
                "last_name": None,
                "country": "Canada listed terrorist entity",
                "country_raw": None,
                "regime": "Listed Terrorist Entities",
                "schedule": "Criminal Code list of terrorist entities",
                "item_number": raw_id or None,
                "date_listed": published or None,
                "date_of_birth": None,
                "ship_imo": None,
                "title_or_ship_type": None,
                "aliases_raw": None if summary.lower() in {"", "n/a"} else summary,
                "remarks": content or None,
                "official_url": href or PSC_PAGE,
                "last_reviewed": None if updated.lower() in {"", "not yet reviewed"} else updated,
                "names": list(dedup.values()),
            }
        )
    return entries, feed_updated


def build_db(entries: list[dict], meta: dict) -> None:
    DB_PATH.parent.mkdir(parents=True, exist_ok=True)
    if DB_PATH.exists():
        DB_PATH.unlink()
    con = sqlite3.connect(DB_PATH)
    cur = con.cursor()
    cur.executescript(
        """
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = OFF;
        CREATE TABLE meta (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );
        CREATE TABLE entries (
          entry_id TEXT PRIMARY KEY,
          list_source TEXT NOT NULL,
          list_source_name TEXT NOT NULL,
          entity_type TEXT NOT NULL,
          primary_name TEXT NOT NULL,
          given_name TEXT,
          last_name TEXT,
          country TEXT,
          country_raw TEXT,
          regime TEXT,
          schedule TEXT,
          item_number TEXT,
          date_listed TEXT,
          date_of_birth TEXT,
          ship_imo TEXT,
          title_or_ship_type TEXT,
          aliases_raw TEXT,
          remarks TEXT,
          official_url TEXT,
          last_reviewed TEXT
        );
        CREATE TABLE names (
          id INTEGER PRIMARY KEY,
          entry_id TEXT NOT NULL,
          name TEXT NOT NULL,
          name_normalized TEXT NOT NULL,
          name_kind TEXT NOT NULL,
          tokens TEXT NOT NULL,
          FOREIGN KEY(entry_id) REFERENCES entries(entry_id)
        );
        CREATE VIRTUAL TABLE names_fts USING fts5(
          name,
          name_normalized,
          tokens,
          entry_id UNINDEXED,
          name_kind UNINDEXED
        );
        CREATE INDEX idx_entries_source ON entries(list_source);
        CREATE INDEX idx_entries_regime ON entries(regime);
        CREATE INDEX idx_entries_type ON entries(entity_type);
        CREATE INDEX idx_entries_country ON entries(country);
        CREATE INDEX idx_names_entry ON names(entry_id);
        CREATE INDEX idx_names_normalized ON names(name_normalized);
        CREATE INDEX idx_names_kind ON names(name_kind);
        """
    )
    for key, value in meta.items():
        cur.execute("INSERT INTO meta(key, value) VALUES (?, ?)", (key, json.dumps(value) if not isinstance(value, str) else value))

    name_rows = []
    fts_rows = []
    for e in entries:
        cur.execute(
            """
            INSERT INTO entries(
              entry_id, list_source, list_source_name, entity_type, primary_name,
              given_name, last_name, country, country_raw, regime, schedule, item_number,
              date_listed, date_of_birth, ship_imo, title_or_ship_type, aliases_raw,
              remarks, official_url, last_reviewed
            ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
            """,
            (
                e["entry_id"], e["list_source"], e["list_source_name"], e["entity_type"], e["primary_name"],
                e["given_name"], e["last_name"], e["country"], e["country_raw"], e["regime"], e["schedule"],
                e["item_number"], e["date_listed"], e["date_of_birth"], e["ship_imo"], e["title_or_ship_type"],
                e["aliases_raw"], e["remarks"], e["official_url"], e["last_reviewed"],
            ),
        )
        for name, kind in e["names"]:
            norm = normalize_name(name)
            tok = tokens_of(norm)
            name_rows.append((e["entry_id"], name, norm, kind, tok))
            fts_rows.append((name, norm, tok, e["entry_id"], kind))

    cur.executemany(
        "INSERT INTO names(entry_id, name, name_normalized, name_kind, tokens) VALUES (?,?,?,?,?)",
        name_rows,
    )
    cur.executemany(
        "INSERT INTO names_fts(name, name_normalized, tokens, entry_id, name_kind) VALUES (?,?,?,?,?)",
        fts_rows,
    )
    con.commit()
    cur.execute("PRAGMA wal_checkpoint(TRUNCATE)")
    con.close()
    print(f"Wrote {DB_PATH} with {len(entries)} entries and {len(name_rows)} names")


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--download", action="store_true", help="Force re-download of official XML files")
    args = parser.parse_args()

    t0 = time.time()
    RAW_DIR.mkdir(parents=True, exist_ok=True)
    download(SEMA_URL, SEMA_FILE, args.download)
    download(PSC_URL, PSC_FILE, args.download)

    sema = parse_sema(SEMA_FILE)
    psc, psc_updated = parse_psc(PSC_FILE)
    entries = sema + psc

    individuals = sum(1 for e in entries if e["entity_type"] == "individual")
    entities = sum(1 for e in entries if e["entity_type"] == "entity")
    vessels = sum(1 for e in entries if e["entity_type"] == "vessel")
    built_at = utc_now()
    meta = {
        "built_at": built_at,
        "builder": "scripts/build_data.py",
        "sema_url": SEMA_URL,
        "psc_url": PSC_URL,
        "sema_sha256": sha256_file(SEMA_FILE),
        "psc_sha256": sha256_file(PSC_FILE),
        "sema_bytes": str(SEMA_FILE.stat().st_size),
        "psc_bytes": str(PSC_FILE.stat().st_size),
        "sema_file_mtime": file_mtime_iso(SEMA_FILE),
        "psc_file_mtime": file_mtime_iso(PSC_FILE),
        "sema_last_modified": read_download_meta(SEMA_FILE).get("last_modified") or "",
        "psc_feed_updated": psc_updated or "",
        "sema_count": str(len(sema)),
        "psc_count": str(len(psc)),
        "total_count": str(len(entries)),
        "individual_count": str(individuals),
        "entity_count": str(entities),
        "vessel_count": str(vessels),
        "sema_page": SEMA_PAGE,
        "psc_page": PSC_PAGE,
    }
    build_db(entries, meta)
    elapsed = time.time() - t0
    print(
        f"Build complete in {elapsed:.2f}s: {len(entries)} entries "
        f"({len(sema)} SEMA, {len(psc)} PSC; {individuals} individuals, "
        f"{entities} entities, {vessels} vessels)"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
