#!/usr/bin/env bash
set -euo pipefail
umask 077
export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin LC_ALL=C

readonly entry=/usr/local/sbin/tsp-deploy
readonly lib_dir=/usr/local/lib/team-synergy
readonly config_dir=/etc/team-synergy
readonly config_file=$config_dir/production-release.json

fail() { printf '%s\n' "$1" >&2; exit 1; }

usage() {
  printf '%s\n' \
    'Usage: install-production-release.sh --check CONFIG_JSON LEDGER_EXCEPTIONS_JSON' \
    '       install-production-release.sh --install CONFIG_JSON LEDGER_EXCEPTIONS_JSON EXPECTED_ENTRY_SHA256' \
    'Use absent as EXPECTED_ENTRY_SHA256 only for a new entry.'
}

case ${1:-} in
  --check) [[ $# == 3 ]] || { usage >&2; exit 2; } ;;
  --install) [[ $# == 4 ]] || { usage >&2; exit 2; } ;;
  --help|-h) usage; exit 0 ;;
  *) usage >&2; exit 2 ;;
esac
[[ $EUID == 0 ]] || fail 'Run the installer as root.'
readonly action=$1 next_config=$2 next_ledger=$3 expected=${4:-}
if [[ $action == --install && $expected != absent && ! $expected =~ ^[0-9a-f]{64}$ ]]; then
  fail 'Provide the expected current entry SHA-256 or the explicit value absent.'
fi

exists() { [[ -e $1 || -L $1 ]]; }

trusted_permissions() {
  local metadata owner mode
  metadata=$(stat -c '%u %a' -- "$1") || return 1
  read -r owner mode <<<"$metadata"
  [[ $owner == 0 ]] && (( (8#$mode & 8#022) == 0 ))
}

trusted_directory() {
  local directory=$1
  [[ -d $directory && $(realpath -e -- "$directory") == "$directory" ]] || return 1
  while [[ $directory != / ]]; do
    trusted_permissions "$directory" || return 1
    directory=$(dirname -- "$directory")
  done
  trusted_permissions /
}

trusted_file() {
  [[ -f $1 && ! -L $1 && $(realpath -e -- "$1") == "$1" ]] &&
    trusted_directory "$(dirname -- "$1")" && trusted_permissions "$1"
}

config_value() {
  local line
  while IFS= read -r line; do
    if [[ $line == "$1="* ]]; then
      printf '%s\n' "${line#*=}"
      return
    fi
  done <<<"$2"
  return 1
}

check_pending() {
  local marker
  for marker in "$1"/pending-*; do
    if exists "$marker"; then
      fail 'Resolve the pending production release before installing.'
    fi
  done
}

check_release_state() {
  local previous_config previous_release_directory
  check_pending "$release_directory"
  if exists "$config_file"; then
    previous_config=$(python3 -I "$loader" "$config_file")
    [[ $(config_value lock_file "$previous_config") == "$lock_file" ]] || fail 'Installation must use the existing production lock.'
    previous_release_directory=$(config_value release_directory "$previous_config")
    if [[ $previous_release_directory != "$release_directory" ]]; then
      trusted_directory "$previous_release_directory" || fail 'The previous production release directory is untrusted.'
      check_pending "$previous_release_directory"
    fi
  fi
}

file_hash() { sha256sum < "$1" | cut -d ' ' -f 1; }

source_dir=$(dirname -- "$(realpath -e -- "${BASH_SOURCE[0]}")")
readonly source_dir
readonly loader=$source_dir/production-release-config.py
readonly planner=$source_dir/plan-migrations.py
readonly -a sources=(
  "$loader" "$planner" "$source_dir/swr-migrations.sh" "$next_ledger" "$next_config" "$source_dir/deploy-production.sh"
)
readonly -a destinations=(
  "$lib_dir/production-release-config.py" "$lib_dir/plan-migrations.py" "$lib_dir/swr-migrations.sh"
  "$lib_dir/migration-ledger-exceptions.json" "$config_file" "$entry"
)
readonly -a modes=(0644 0644 0644 0600 0600 0755)
for file in "${sources[@]}"; do
  trusted_file "$file" || fail "Untrusted installer input: $file"
done
[[ $(stat -c %a -- "$next_ledger") == 600 ]] || fail 'Ledger exceptions input must have mode 0600.'

config=$(python3 -I "$loader" "$next_config")
lock_file=$(config_value lock_file "$config")
release_directory=$(config_value release_directory "$config")
trusted_file "$lock_file" || fail 'The configured production lock must be a trusted existing file.'
trusted_directory "$release_directory" || fail 'The configured release directory must be trusted and already exist.'

for directory in "$(dirname -- "$entry")" "$(dirname -- "$lib_dir")" "$(dirname -- "$config_dir")"; do
  trusted_directory "$directory" || fail "Untrusted installation directory: $directory"
done
for directory in "$lib_dir" "$config_dir"; do
  if exists "$directory"; then
    trusted_directory "$directory" || fail "Untrusted installation directory: $directory"
  fi
done
for file in "${destinations[@]}"; do
  if exists "$file"; then
    trusted_file "$file" || fail "Untrusted installation destination: $file"
    [[ ! $file -ef $lock_file ]] || fail 'The production lock cannot be an installation destination.'
  fi
done
if exists "$entry"; then
  [[ -x $entry ]] || fail 'The current production entry must be executable.'
fi

bash -n "$source_dir/deploy-production.sh"
bash -n "$source_dir/swr-migrations.sh"
python3 -I - "$planner" "$next_ledger" <<'PY'
import json
from pathlib import Path
import runpy
import sys

planner = runpy.run_path(sys.argv[1])
try:
    rows = json.loads(Path(sys.argv[2]).read_text(encoding="utf-8"), object_pairs_hook=planner["unique_fields"])
    if not isinstance(rows, list):
        raise ValueError("Expected an array")
    tags = set()
    for row in rows:
        if not isinstance(row, dict) or set(row) != {"tag", "hash", "ledgerHash", "when"}:
            raise ValueError("Invalid exception fields")
        tag, digest, ledger_digest, when = row["tag"], row["hash"], row["ledgerHash"], row["when"]
        if not isinstance(tag, str) or not planner["TAG"].fullmatch(tag) or tag in tags:
            raise ValueError("Invalid or duplicate migration tag")
        if not all(isinstance(value, str) and planner["HASH"].fullmatch(value) for value in (digest, ledger_digest)) or digest == ledger_digest:
            raise ValueError("Invalid migration hashes")
        if type(when) is not int or not 0 < when <= planner["MAX_SAFE_INTEGER"]:
            raise ValueError("Invalid migration timestamp")
        tags.add(tag)
except (OSError, ValueError) as error:
    raise SystemExit(f"Ledger exceptions rejected: {error}") from None
PY

if [[ $action == --check ]]; then
  check_release_state
  printf 'Production release installer checks passed.\n'
  exit 0
fi

exec 9<"$lock_file"
flock -n 9 || fail 'Another deployment holds the production lock.'
check_release_state
installed=absent
if exists "$entry"; then
  trusted_file "$entry" && [[ -x $entry ]] || fail 'The current production entry is untrusted.'
  installed=$(file_hash "$entry")
fi
[[ $installed == "$expected" ]] || fail 'Production entry differs from the expected SHA-256 or absence.'

if [[ ! -d $lib_dir ]]; then install -d -o root -g root -m 0755 -- "$lib_dir"; fi
if [[ ! -d $config_dir ]]; then install -d -o root -g root -m 0700 -- "$config_dir"; fi
backup_dir=$(mktemp -d -- "$(dirname -- "$entry")/.tsp-deploy-backup.XXXXXXXX")
staged=()
originals=()
published=0

cleanup() {
  local status=$? index destination temporary
  trap - EXIT
  if (( status != 0 && published > 0 )); then
    for (( index=published-1; index>=0; index-- )); do
      destination=${destinations[index]}
      if [[ -n ${originals[index]} ]]; then
        temporary=${staged[index]}
        cp --preserve=mode,ownership -- "${originals[index]}" "$temporary" && mv -fT -- "$temporary" "$destination" ||
          printf 'Restore %s using backup %s\n' "$destination" "${originals[index]}" >&2
      else
        rm -f -- "$destination" || printf 'Remove incomplete installation file %s\n' "$destination" >&2
      fi
    done
  fi
  for temporary in "${staged[@]}"; do rm -f -- "$temporary"; done
  if (( status != 0 )); then printf 'Installation failed. Backup directory: %s\n' "$backup_dir" >&2; fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

for index in "${!destinations[@]}"; do
  destination=${destinations[index]}
  originals[index]=''
  if exists "$destination"; then
    originals[index]=$backup_dir/$(basename -- "$destination")
    cp --preserve=mode,ownership -- "$destination" "${originals[index]}"
  fi
  staged[index]=$(mktemp -- "$(dirname -- "$destination")/.tsp-deploy-install.XXXXXXXX")
  install -o root -g root -m "${modes[index]}" -- "${sources[index]}" "${staged[index]}"
done

for index in "${!destinations[@]}"; do
  published=$((index + 1))
  mv -fT -- "${staged[index]}" "${destinations[index]}"
done
printf 'Production release entry installed. Backup directory: %s\n' "$backup_dir"
