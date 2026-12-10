#!/usr/bin/env python3
"""Compare packaged Drizzle migrations with the ordered PostgreSQL ledger."""

import argparse
import hashlib
import json
from pathlib import Path
import re
import stat
import sys


TAG = re.compile(r"[A-Za-z0-9][A-Za-z0-9_-]*")
HASH = re.compile(r"[0-9a-f]{64}")
LEDGER_ROW = re.compile(r"([0-9a-f]{64})\|([1-9][0-9]*)")
MAX_SAFE_INTEGER = (1 << 53) - 1


def check_type(path, mode_check, description):
    if not mode_check(path.lstat().st_mode):
        raise ValueError(f"Expected a real {description} at {path}")


def unique_fields(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError(f"Duplicate JSON key {key!r}")
        result[key] = value
    return result


def read_package(directory):
    directory = Path(directory).absolute()
    if directory != directory.resolve(strict=True):
        raise ValueError(f"Migration directory contains a symlink or relative traversal at {directory}")
    check_type(directory, stat.S_ISDIR, "migration directory")
    meta = directory / "meta"
    check_type(meta, stat.S_ISDIR, "journal directory")
    journal_file = meta / "_journal.json"
    check_type(journal_file, stat.S_ISREG, "journal file")
    journal = json.loads(journal_file.read_text(encoding="utf-8"), object_pairs_hook=unique_fields)
    if not isinstance(journal, dict) or journal.get("dialect") != "postgresql":
        raise ValueError(f"Invalid PostgreSQL journal at {journal_file}")
    if not isinstance(journal.get("version"), str) or not journal["version"]:
        raise ValueError(f"Missing journal version at {journal_file}")
    entries = journal.get("entries")
    if not isinstance(entries, list) or not entries:
        raise ValueError(f"Migration journal has no entries at {journal_file}")

    ledger = []
    tags = set()
    prior_when = 0
    for index, entry in enumerate(entries):
        if not isinstance(entry, dict):
            raise ValueError(f"Invalid journal entry at index {index} in {journal_file}")
        tag, when, idx = entry.get("tag"), entry.get("when"), entry.get("idx")
        if not isinstance(tag, str) or not TAG.fullmatch(tag) or tag in tags:
            raise ValueError(f"Invalid or duplicate migration tag at index {index} in {journal_file}")
        if type(idx) is not int or idx != index:
            raise ValueError(f"Invalid journal index for {tag} in {journal_file}")
        if type(when) is not int or not prior_when < when <= MAX_SAFE_INTEGER:
            raise ValueError(f"Invalid or unordered migration timestamp for {tag} in {journal_file}")
        if not isinstance(entry.get("version"), str) or not entry["version"] or type(entry.get("breakpoints")) is not bool:
            raise ValueError(f"Invalid journal metadata for {tag} in {journal_file}")
        sql_file = directory / f"{tag}.sql"
        check_type(sql_file, stat.S_ISREG, "migration SQL file")
        source = sql_file.read_bytes()
        source.decode("utf-8")
        ledger.append({"tag": tag, "hash": hashlib.sha256(source).hexdigest(), "when": when})
        tags.add(tag)
        prior_when = when

    sql_names = set()
    for child in directory.iterdir():
        if child.is_symlink():
            raise ValueError(f"Migration package contains a symlink at {child}")
        if child.suffix == ".sql":
            sql_names.add(child.name)
    if sql_names != {f"{tag}.sql" for tag in tags}:
        raise ValueError(f"Packaged SQL files do not match the migration journal at {directory}")
    checks = meta / "deployment-checks"
    if checks.exists() or checks.is_symlink():
        check_type(checks, stat.S_ISDIR, "deployment check directory")
        for check in checks.iterdir():
            check_type(check, stat.S_ISREG, "deployment check SQL file")
            if check.suffix != ".sql" or check.stem not in tags:
                raise ValueError(f"Deployment check has no matching migration at {check}")
    return journal, ledger


def read_database_ledger(file):
    check_type(file, stat.S_ISREG, "database ledger file")
    lines = file.read_text(encoding="ascii").removesuffix("\n").split("\n")
    rows = []
    for index, line in enumerate(lines, 1):
        match = LEDGER_ROW.fullmatch(line)
        if not match:
            raise ValueError(f"Invalid database ledger row {index}")
        rows.append((match[1], int(match[2])))
    return rows


def apply_ledger_exceptions(file, previous, candidate):
    check_type(file, stat.S_ISREG, "ledger exception file")
    mappings = json.loads(file.read_text(encoding="utf-8"), object_pairs_hook=unique_fields)
    if not isinstance(mappings, list):
        raise ValueError("Ledger exceptions must be an array")
    indices = {entry["tag"]: index for index, entry in enumerate(previous)}
    seen = set()
    for row in mappings:
        if not isinstance(row, dict) or row.keys() != {"tag", "hash", "ledgerHash", "when"}:
            raise ValueError("Invalid ledger exception fields")
        tag, digest, attested, when = row["tag"], row["hash"], row["ledgerHash"], row["when"]
        if not isinstance(tag, str) or tag in seen or tag not in indices:
            raise ValueError("Ledger exception must name a unique migration in the running history")
        index = indices[tag]
        entry = previous[index]
        if (
            digest != entry["hash"] or type(when) is not int or when != entry["when"]
            or not isinstance(attested, str) or not HASH.fullmatch(attested) or digest == attested
        ):
            raise ValueError(f"Ledger exception does not match the packaged migration {tag}")
        entry["ledgerHash"] = attested
        candidate[index]["ledgerHash"] = attested
        seen.add(tag)


def plan(previous_path, candidate_path, database_path, ledger_exceptions=None):
    previous_journal, previous = read_package(previous_path)
    candidate_journal, candidate = read_package(candidate_path)
    previous_count = len(previous)
    candidate_entries = candidate_journal["entries"]
    candidate_prefix = dict(candidate_journal, entries=candidate_entries[:previous_count])
    if (
        json.dumps(previous_journal, sort_keys=True, allow_nan=False)
        != json.dumps(candidate_prefix, sort_keys=True, allow_nan=False)
        or previous != candidate[:previous_count]
    ):
        raise ValueError("Candidate changed or removed the running migration history")
    if ledger_exceptions is not None:
        apply_ledger_exceptions(Path(ledger_exceptions), previous, candidate)

    applied = read_database_ledger(Path(database_path))
    applied_count = len(applied)
    if applied_count < previous_count:
        raise ValueError("Database ledger is behind the running migration history")
    if applied_count > len(candidate):
        raise ValueError("Database ledger is ahead of the candidate migration history")
    for index, ((digest, when), entry) in enumerate(zip(applied, candidate), 1):
        if (digest, when) != (entry.get("ledgerHash", entry["hash"]), entry["when"]):
            raise ValueError(f"Database ledger row {index} disagrees with migration {entry['tag']}")
    return {
        "previous": previous,
        "candidate": candidate,
        "appliedCount": applied_count,
        "pending": candidate[applied_count:],
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("previous_dir", help="migration directory from the running API image")
    parser.add_argument("candidate_dir", help="migration directory from the candidate API image")
    parser.add_argument("database_ledger", help="ordered hash|created_at rows from PostgreSQL")
    parser.add_argument("--ledger-exceptions", help="locally trusted historical ledger hashes")
    args = parser.parse_args()
    try:
        result = plan(args.previous_dir, args.candidate_dir, args.database_ledger, args.ledger_exceptions)
    except (OSError, RuntimeError, ValueError) as error:
        print(f"Migration preflight failed. {error}", file=sys.stderr)
        return 1
    print(json.dumps(result, separators=(",", ":")))
    return 0


if __name__ == "__main__":
    sys.exit(main())
