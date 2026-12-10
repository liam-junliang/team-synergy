#!/usr/bin/env bash
# Loaded by the root-owned SWR release entry. All paths are inside its private release directory.

swr_extract_migrations() {
  local image=$1 directory=$2
  mkdir -- "$directory"
  timeout --kill-after=5s 45s docker run --rm --pull never --network none --read-only --cap-drop ALL \
    --entrypoint /bin/tar "$image" -C /app/dist/migrations -cf - . |
    python3 -I -c '
import pathlib, re, shutil, sys, tarfile
root = pathlib.Path(sys.argv[1])
total = 0
with tarfile.open(fileobj=sys.stdin.buffer, mode="r|") as archive:
    for member in archive:
        if member.name == "." and member.isdir():
            continue
        name = member.name.removeprefix("./").rstrip("/")
        if not re.fullmatch(r"[a-zA-Z0-9_][a-zA-Z0-9_.-]*(/[a-zA-Z0-9_][a-zA-Z0-9_.-]*)*", name):
            raise ValueError("Invalid packaged migration path")
        target = root / name
        if member.isdir():
            target.mkdir(exist_ok=True, parents=True)
            continue
        total += member.size
        if not member.isfile() or total > 64 * 1024 * 1024:
            raise ValueError("Invalid packaged migration archive")
        target.parent.mkdir(exist_ok=True, parents=True)
        with archive.extractfile(member) as source, target.open("xb") as destination:
            shutil.copyfileobj(source, destination)
while sys.stdin.buffer.read(65536):
    pass
' "$directory"
}

# The disposable instance and the business DB use the same application role.
swr_psql() {
  local target=$1 port=$2 password_file=$3
  shift 3
  timeout --kill-after=5s 100s docker exec -i "$target" sh -ec '
    port=$1 file=$2 user=$3 database=$4
    shift 4
    export PGPASSWORD="$(cat "$file")"
    export PGOPTIONS="-c default_transaction_read_only=on -c statement_timeout=45000 -c timezone=UTC -c DateStyle=ISO,MDY"
    exec psql -w -XqAt -v ON_ERROR_STOP=1 -h 127.0.0.1 -p "$port" -U "$user" -d "$database" "$@"
  ' sh "$port" "$password_file" "$database_user" "$database_name" "$@"
}

swr_capture_rows() {
  local directory=$1 phase=$2 target=$3 port=$4 password_file=$5
  swr_psql "$target" "$port" "$password_file" > "$directory/tables.$phase" <<'SQL'
SELECT json_build_object('table', relation.relname, 'columns',
  json_agg(json_build_array(attribute.attname, format_type(attribute.atttypid, attribute.atttypmod),
    attribute.attnotnull, attribute.attidentity, attribute.attgenerated) ORDER BY attribute.attnum))
FROM pg_class AS relation
JOIN pg_namespace AS namespace ON namespace.oid = relation.relnamespace
JOIN pg_attribute AS attribute ON attribute.attrelid = relation.oid AND attribute.attnum > 0 AND NOT attribute.attisdropped
WHERE namespace.nspname = 'public' AND relation.relkind IN ('r', 'p')
GROUP BY relation.relname
ORDER BY relation.relname;
SQL
  python3 -I - "$directory" "$phase" <<'PY'
import json, pathlib, sys
directory, phase = pathlib.Path(sys.argv[1]), sys.argv[2]
def inventory(name):
    rows = map(json.loads, (directory / name).read_text().splitlines())
    return {row["table"]: row["columns"] for row in rows}
original = inventory("tables.before")
current = inventory("tables." + phase)
if not original:
    sys.exit("No existing public tables found")
def identifier(value):
    return '"' + value.replace('"', '""') + '"'
def literal(value):
    return "'" + value.replace("'", "''") + "'"
statements = []
for table, columns in original.items():
    current_columns = {row[0]: row for row in current.get(table, [])}
    if any(current_columns.get(row[0]) != row for row in columns):
        sys.exit("Migration changed the identity, type or constraints of an existing column")
    fields = ", ".join(identifier(column[0]) for column in columns)
    if table == "code_understanding_runs":
        (directory / "large-copy.sql").write_text(
            f'COPY (SELECT {fields} FROM ONLY public.{identifier(table)} ORDER BY id) TO STDOUT (FORMAT binary);')
        continue
    statements.append(f"""
SELECT json_build_object('table', {literal(table)}, 'count', count(*), 'hash',
  encode(sha256(convert_to(COALESCE(string_agg(digest, '' ORDER BY digest), ''), 'UTF8')), 'hex'))
FROM (SELECT encode(sha256(convert_to(to_jsonb(full_row)::text, 'UTF8')), 'hex') digest
      FROM (SELECT {fields} FROM ONLY public.{identifier(table)}) AS full_row) AS rows;
""")
(directory / "capture.sql").write_text("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;\n" + "\n".join(statements) + "\nCOMMIT;\n")
PY
  swr_psql "$target" "$port" "$password_file" < "$directory/capture.sql" > "$directory/rows.$phase"
  if [[ -f $directory/large-copy.sql ]]; then
    local digest
    digest=$(swr_psql "$target" "$port" "$password_file" < "$directory/large-copy.sql" | sha256sum)
    printf 'code_understanding_runs %s\n' "${digest%% *}" >> "$directory/rows.$phase"
  fi
}

swr_run_business_checks() {
  local target=$1 port=$2 password_file=$3 tag check statement
  while IFS= read -r tag; do
    [[ $tag =~ ^[A-Za-z0-9][A-Za-z0-9_-]*$ ]]
    check="$release/candidate-migrations/meta/deployment-checks/$tag.sql"
    if [[ -f $check ]]; then
      statement=$(python3 -I -c '
import pathlib, re, sys
text = pathlib.Path(sys.argv[1]).read_text().strip()
text = re.sub(r"\A(?:--[^\n]*\n\s*)+", "", text).removesuffix(";").strip()
if ";" in text or not re.match(r"(?i)^(SELECT|WITH)\s", text):
    sys.exit("Expected one read-only SELECT deployment check")
print(text)
' "$check")
      swr_psql "$target" "$port" "$password_file" --command "BEGIN READ ONLY; $statement;
COMMIT;" </dev/null
    fi
  done < "$release/migration-tags.pending"
}

swr_rehearse_migrations() (
  set -euo pipefail
  local db_image rehearsal_db rehearsal_api rehearsal_migrator secret db_password_file=/run/secrets/isolated-password
  rehearsal_db="$project-swr-rehearse-db-${release##*-}"
  rehearsal_api="$project-swr-rehearse-api-${release##*-}"
  rehearsal_migrator="$project-swr-rehearse-migrate-${release##*-}"
  secret="$release/rehearsal-password"
  local checks="$release/rehearsal-checks"
  mkdir -- "$checks"
  cleanup() {
    local container
    for container in "$rehearsal_migrator" "$rehearsal_api" "$rehearsal_db"; do
      if [[ $(docker inspect --format '{{index .Config.Labels "com.team-synergy.rehearsal"}}' "$container" 2>/dev/null || true) == "${release##*/}" ]]; then
        docker logs "$container" >> "$release/rehearsal-containers.log" 2>&1 || true
        docker stop --timeout 10 "$container" >/dev/null || true
      fi
    done
    rm -f -- "$secret" "$release/rehearsal.dump"
  }
  trap cleanup EXIT

  timeout --kill-after=10s 180s docker exec "$db" sh -ec '
    test "$PGPORT" = "$1"
    export PGPASSWORD="$(cat "$2")"
    exec pg_dump -w -h 127.0.0.1 -p "$PGPORT" -U "$3" -d "$4" --format=custom
  ' sh "$database_port" "$business_password_inside_db" "$database_user" "$database_name" > "$release/rehearsal.dump"
  [[ -s $release/rehearsal.dump ]]
  db_image=$(image_of "$db")
  immutable_id "$db_image"
  openssl rand -hex 32 > "$secret"
  chown 999:1000 -- "$secret"
  chmod 0440 -- "$secret"
  local -a bind=(--mount "type=bind,src=$secret,dst=$db_password_file,readonly")
  local -a label=(--label "com.team-synergy.rehearsal=${release##*/}")
  docker run -d --rm --pull never --network none --memory 360m --cpus 0.7 \
    --name "$rehearsal_db" "${label[@]}" "${bind[@]}" --env "POSTGRES_PASSWORD_FILE=$db_password_file" \
    --env PGDATA=/var/lib/postgresql/data "$db_image" -c shared_buffers=32MB -c max_connections=14 >/dev/null
  local attempt
  for attempt in {1..45}; do
    if docker exec "$rehearsal_db" pg_isready -q -h 127.0.0.1 -p 5432 -U postgres -d postgres; then break; fi
    sleep 1
  done
  docker exec "$rehearsal_db" pg_isready -q -h 127.0.0.1 -p 5432 -U postgres -d postgres
  [[ $(docker inspect --format '{{.HostConfig.NetworkMode}} {{index .Config.Labels "com.team-synergy.rehearsal"}}' "$rehearsal_db") == "none ${release##*/}" ]]
  docker exec -i "$rehearsal_db" sh -ec '
    export PGPASSWORD="$(cat /run/secrets/isolated-password)"
    exec psql -w -Xq -v ON_ERROR_STOP=1 -h 127.0.0.1 -p 5432 -U postgres -d postgres \
      --set "db_user=$1" --set "db_name=$2"
  ' sh "$database_user" "$database_name" <<'SQL'
\set password `cat /run/secrets/isolated-password`
CREATE ROLE :"db_user" LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD :'password';
CREATE DATABASE :"db_name" OWNER :"db_user";
SQL
  timeout --kill-after=10s 180s docker exec -i "$rehearsal_db" sh -ec '
    export PGPASSWORD="$(cat /run/secrets/isolated-password)"
    exec pg_restore -w --no-owner --no-acl --exit-on-error -h 127.0.0.1 -p 5432 -U "$1" -d "$2"
  ' sh "$database_user" "$database_name" < "$release/rehearsal.dump"
  local ledger_sql='SELECT hash, created_at FROM drizzle.__drizzle_migrations ORDER BY created_at, id'
  swr_psql "$rehearsal_db" 5432 "$db_password_file" --command "$ledger_sql" </dev/null > "$release/rehearsal-ledger.before"
  cmp -s -- "$release/migration-ledger.before" "$release/rehearsal-ledger.before"
  swr_capture_rows "$checks" before "$rehearsal_db" 5432 "$db_password_file"
  local -a app_args=(--rm --pull never --read-only --network "container:$rehearsal_db"
    --user 1000:1000 --cap-drop ALL --security-opt no-new-privileges --tmpfs /tmp
    "${bind[@]}" --env TSP_DB_PORT=5432 --env "TSP_DB_NAME=$database_name" --env "TSP_DB_USER=$database_user"
    --env "TSP_DB_PASSWORD_FILE=$db_password_file")
  timeout --kill-after=10s 120s docker run "${app_args[@]}" "${label[@]}" --name "$rehearsal_migrator" \
    --memory 240m --entrypoint node \
    "$next_api" /app/container-entrypoint.mjs migrate
  swr_psql "$rehearsal_db" 5432 "$db_password_file" --command "$ledger_sql" </dev/null > "$release/rehearsal-ledger.after"
  cmp -s -- "$release/migration-ledger.expected" "$release/rehearsal-ledger.after"
  swr_capture_rows "$checks" after "$rehearsal_db" 5432 "$db_password_file"
  cmp -s -- "$checks/rows.before" "$checks/rows.after"
  swr_run_business_checks "$rehearsal_db" 5432 "$db_password_file"
  docker run -d "${app_args[@]}" "${label[@]}" --memory 180m --name "$rehearsal_api" \
    --env PORT=18081 --env TSP_WEB_ORIGIN=http://localhost:18088 --env TSP_MEMORY_ENABLED=0 \
    --env TSP_SYSTEM_AGENT_ENABLED=0 --env TSP_CODE_ANALYSIS_ENABLED=0 "$next_api" >/dev/null
  for attempt in {1..25}; do
    if docker exec "$rehearsal_api" node --input-type=module -e 'const r=await fetch("http://127.0.0.1:18081/ready"); if(!r.ok||(await r.json()).status!=="ready")process.exit(1);' >/dev/null 2>&1; then
      return 0
    fi
    sleep 1
  done
  return 1
)
