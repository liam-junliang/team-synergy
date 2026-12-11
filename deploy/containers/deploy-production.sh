#!/usr/bin/env bash
# Fixed production entry point. The portal, TLS termination and PostgreSQL have separate lifecycles.
set -euo pipefail
umask 077
export LC_ALL=C
export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
unset DOCKER_HOST DOCKER_CONTEXT DOCKER_CONFIG COMPOSE_FILE COMPOSE_PROJECT_NAME COMPOSE_ENV_FILES COMPOSE_PROFILES

readonly release_config_file=/etc/team-synergy/production-release.json
readonly release_config_loader=/usr/local/lib/team-synergy/production-release-config.py
readonly migration_planner=/usr/local/lib/team-synergy/plan-migrations.py
readonly ledger_exceptions=/usr/local/lib/team-synergy/migration-ledger-exceptions.json
readonly swr_migration_functions=/usr/local/lib/team-synergy/swr-migrations.sh

fail() { printf '%s\n' "$1" >&2; exit 1; }

trusted_path() {
  local current=$1 permission
  [[ $(realpath -e -- "$current") == "$current" ]] || return 1
  while [[ $current != / ]]; do
    [[ $(stat -c %u -- "$current") == 0 ]] || return 1
    permission=$(stat -c %a -- "$current")
    (( (8#$permission & 0022) == 0 )) || return 1
    current=$(dirname -- "$current")
  done
}
trusted_file() { [[ -f $1 ]] && trusted_path "$1"; }
private_dir() { [[ -d $1 && $(stat -c %a -- "$1") == 700 ]] && trusted_path "$1"; }

[[ $EUID == 0 ]] || fail 'Invalid Team Synergy production deployment request.'
trusted_file "$release_config_loader" || fail 'Production release configuration loader is untrusted.'
loaded_config=$(python3 -I "$release_config_loader" "$release_config_file") || fail 'Invalid private production release configuration.'
declare -A config=()
while IFS='=' read -r key value; do
  config["$key"]=$value
done <<< "$loaded_config"
unset key value

readonly root=${config[runtime_root]} project=${config[project]} lock_file=${config[lock_file]}
readonly api=${config[api_container]} web=${config[web_container]} db=${config[database_container]}
readonly db_volume=${config[database_volume]}
readonly base=${config[compose_file]} environment=${config[compose_env]} override=${config[compose_override]}
readonly releases=${config[release_directory]} backups=${config[backup_directory]}
readonly public_origin=${config[public_origin]} public_host=${config[public_host]} public_route_ip=${config[public_route_ip]}
readonly api_port=${config[api_port]} web_port=${config[web_port]} database_port=${config[database_port]}
readonly database_name=${config[database_name]} database_user=${config[database_user]}
readonly business_password=${config[database_password_file]} container_password=${config[api_password_mount]}
readonly business_password_inside_db=${config[database_password_mount]}
readonly cli_directory=${config[cli_distribution_directory]} cli_mount=${config[cli_distribution_mount]}
readonly ghcr=${config[ghcr_image_prefix]} swr=${config[swr_image_prefix]}
readonly swr_docker_config=${config[swr_docker_config]} repository=${config[github_repository]}
unset config

# Accept only the two forced-command protocols and immutable role-specific references.
readonly request_pattern='^[a-zA-Z0-9._:/@-]+( [a-zA-Z0-9._:/@-]+){3,4}$'
[[ ${SSH_ORIGINAL_COMMAND-} =~ $request_pattern ]] || fail 'Invalid Team Synergy production deployment request.'
IFS=' ' read -r -a request <<< "$SSH_ORIGINAL_COMMAND"
readonly action=${request[0]} revision=${request[1]} api_ref=${request[2]} web_ref=${request[3]}
[[ $revision =~ ^[a-f0-9]{40}$ ]] || fail 'Invalid Team Synergy production revision.'
image_reference() {
  local ref=$1 prefix=$2 role=$3 digest
  digest=${ref#"$prefix-$role@"}
  [[ $ref == "$prefix-$role@"* && $digest =~ ^sha256:[a-f0-9]{64}$ ]]
}
if [[ $# == 0 && $action == deploy && ${#request[@]} == 5 ]]; then
  readonly pg_ref=${request[4]} selected_prefix=$ghcr
  image_reference "$pg_ref" "$selected_prefix" postgres || fail 'Untrusted PostgreSQL image reference.'
elif [[ $# == 1 && $1 == codearts-swr && ( $action == check-swr || $action == deploy-swr ) && ${#request[@]} == 4 ]]; then
  readonly pg_ref=existing-business selected_prefix=$swr
else
  fail 'Invalid Team Synergy production deployment request.'
fi
image_reference "$api_ref" "$selected_prefix" api && image_reference "$web_ref" "$selected_prefix" web || \
  fail 'Untrusted application image reference.'

private_dir "$root" || fail 'Deployment root does not match the managed production host.'
for required_file in "$base" "$environment" "$override" "$lock_file"; do
  trusted_file "$required_file" || fail 'Untrusted deployment configuration or lock.'
done
exec 9<"$lock_file"
flock -n 9 || fail 'Another deployment holds the production lock.'
[[ $(python3 -I "$release_config_loader" "$release_config_file") == "$loaded_config" ]] || \
  fail 'Production release configuration changed while acquiring the lock.'
unset loaded_config
if [[ $action != deploy ]]; then
  private_dir "$swr_docker_config" && trusted_file "$swr_docker_config/config.json" && \
    [[ $(stat -c %a -- "$swr_docker_config/config.json") == 600 ]] || fail 'SWR pull credentials are not available in the trusted host configuration.'
  trusted_file "$migration_planner" && trusted_file "$swr_migration_functions" && trusted_file "$ledger_exceptions" || fail 'SWR migration support is missing or untrusted.'
  source "$swr_migration_functions"
fi
for directory in "$releases" "$backups"; do
  if [[ ! -e $directory && ! -L $directory ]]; then
    trusted_path "$(dirname -- "$directory")" || fail 'Untrusted parent of release or backup directory.'
    install -d -m 0700 -- "$directory"
  fi
  private_dir "$directory" || fail 'Untrusted private release or backup directory.'
done
stamp=$(date -u +%Y%m%dT%H%M%SZ)
release=$(mktemp -d -- "$releases/$stamp-$revision-XXXXXX")
readonly release
readonly log=$release/deployment.log
readonly backup=$backups/${release##*/}.dump
readonly pending_marker=$releases/pending-swr-$revision
readonly swr_preflight_receipt=$releases/swr-preflight-$revision
pending_release=
effective_backup=$backup

compose() {
  local selected_override=$1
  shift
  docker compose --project-name "$project" --env-file "$environment" -f "$base" -f "$selected_override" "$@"
}
image_of() { docker inspect --format '{{.Image}}' "$1"; }
immutable_id() { [[ $1 =~ ^sha256:[a-f0-9]{64}$ ]]; }
db_state() {
  docker inspect --format '{{.Id}} {{.State.StartedAt}} {{.State.Running}} {{.HostConfig.NetworkMode}}{{range .Mounts}}{{if eq .Destination "/var/lib/postgresql/data"}} {{.Type}} {{.Name}}{{end}}{{end}}' "$db"
}
assert_main() {
  local main
  main=$(curl --noproxy '*' --proto '=https' --connect-timeout 5 --max-time 18 --retry 1 \
    -fsS -H 'Accept: application/vnd.github+json' -H 'Cache-Control: no-cache' \
    "https://api.github.com/repos/$repository/git/ref/heads/main" | \
    python3 -c 'import json,sys; item=json.load(sys.stdin); assert item["ref"]=="refs/heads/main" and item["object"]["type"]=="commit"; print(item["object"]["sha"])')
  [[ $main == "$revision" ]] || fail 'Release revision is no longer the current main.'
}
assert_main_ci() {
  curl --noproxy '*' --proto '=https' --connect-timeout 5 --max-time 18 --retry 1 \
    -fsS -H 'Accept: application/vnd.github+json' -H 'Cache-Control: no-cache' \
    "https://api.github.com/repos/$repository/actions/workflows/ci.yml/runs?head_sha=$revision&branch=main&event=push&status=success&per_page=10" | \
    python3 -c '
import json, sys
revision, repository = sys.argv[1:]
runs = json.load(sys.stdin)["workflow_runs"]
if not any(run["head_sha"] == revision and run["conclusion"] == "success"
           and run["event"] == "push" and run["head_branch"] == "main"
           and (run["head_repository"] or {}).get("full_name") == repository
           for run in runs):
    sys.exit("Release revision has no successful GitHub CI run for the main push.")
    ' "$revision" "$repository"
}
assert_application_config() {
  local expected_api=$1 expected_web=$2 mode=${3:-running}
  docker inspect "$api" "$web" | python3 -I -c '
import json, sys
(expected_api, expected_web, project, password_source, password_mount, cli_source,
 mode, api_port, web_port, database_port, origin, cli_mount, database_name, database_user) = sys.argv[1:]
api, web = json.load(sys.stdin)
for container, expected in ((api, expected_api), (web, expected_web)):
    assert container["Image"] == expected
    assert container["State"]["Running"] == (mode == "running")
    if mode == "stopped":
        assert container["State"]["Status"] == "exited" and not container["State"]["OOMKilled"]
    assert container["Config"]["Labels"]["com.docker.compose.project"] == project
    assert container["HostConfig"]["NetworkMode"] == "host"
api_env = dict(entry.split("=", 1) for entry in api["Config"]["Env"])
web_env = dict(entry.split("=", 1) for entry in web["Config"]["Env"])
assert api_env["HOST"] == "127.0.0.1" and api_env["PORT"] == api_port
assert api_env["TSP_DB_PORT"] == database_port and api_env["TSP_AUTO_MIGRATE"] == "false"
assert api_env.get("TSP_DB_NAME", "team_synergy") == database_name
assert api_env.get("TSP_DB_USER", "tsp") == database_user
assert api_env["TSP_WEB_ORIGIN"] == origin
assert api_env["TSP_DB_PASSWORD_FILE"] == password_mount and api_env["TSP_CLI_DIST_DIR"] == cli_mount
assert web_env["TSP_WEB_PORT"] == web_port and web_env["TSP_API_PORT"] == api_port
mounts = {mount["Destination"]: mount for mount in api["Mounts"]}
for destination, source in ((password_mount, password_source), (cli_mount, cli_source)):
    mount = mounts[destination]
    assert mount["Type"] == "bind" and mount["Source"] == source and not mount["RW"]
    ' "$expected_api" "$expected_web" "$project" "$business_password" "$container_password" "$cli_directory" \
      "$mode" "$api_port" "$web_port" "$database_port" "$public_origin" "$cli_mount" "$database_name" "$database_user"
}
ready() {
  local http tls
  http=$(curl --noproxy '*' -fsS --connect-timeout 3 --max-time 8 -o /dev/null -w '%{http_code}' \
    "http://127.0.0.1:$web_port/api/ready") || return 1
  tls=$(curl --noproxy '*' -fsS --proto '=https' --connect-timeout 3 --max-time 8 -o /dev/null -w '%{http_code}' \
    --resolve "$public_host:443:$public_route_ip" "$public_origin/api/ready") || return 1
  [[ $http == 200 && $tls == 200 ]] || return 1
  [[ $(curl --noproxy '*' -fsS --proto '=https' --connect-timeout 3 --max-time 8 -o /dev/null -w '%{http_code}' \
    --resolve "$public_host:443:$public_route_ip" "$public_origin/") == 200 ]] || return 1
  [[ $(ss -H -ltn "sport = :$database_port" | awk '{print $4}') == "127.0.0.1:$database_port" ]]
}
pull_checked_id() {
  local ref=$1 id
  if [[ $action != deploy ]]; then
    timeout --kill-after=15s 240s docker --config "$swr_docker_config" pull --platform linux/amd64 "$ref" >>"$log" 2>&1 || return 1
  elif ! docker image inspect "$ref" >/dev/null 2>&1; then
    timeout --kill-after=15s 240s docker pull --platform linux/amd64 "$ref" >>"$log" 2>&1 || return 1
  fi
  id=$(docker image inspect --format '{{.Id}}' "$ref") || return 1
  immutable_id "$id" || return 1
  [[ $(docker image inspect --format '{{.Os}}/{{.Architecture}} {{index .Config.Labels "org.opencontainers.image.revision"}}' "$id") == "linux/amd64 $revision" ]] || return 1
  docker image inspect --format '{{range .RepoDigests}}{{println .}}{{end}}' "$id" | grep -Fx "$ref" >/dev/null || return 1
  if [[ $action != deploy ]]; then
    [[ $(docker image inspect --format '{{index .Config.Labels "org.opencontainers.image.source"}}' "$id") == "https://github.com/$repository" ]] || return 1
  fi
  printf '%s\n' "$id"
}
migration_fingerprint() {
  docker run --rm --pull never --read-only --network none --cap-drop ALL --entrypoint /bin/bash "$1" -c '
    set -euo pipefail
    cd /app/dist/migrations
    test -f meta/_journal.json
    find . -type f -print0 | LC_ALL=C sort -z | xargs -0 sha256sum | sha256sum | cut -d " " -f 1
  '
}

assert_no_live_run_leases() {
  local observation count checked_at extra
  observation=$(timeout --kill-after=5s 20s docker exec -i "$db" sh -ec '
    test "$PGPORT" = "$1"
    export PGPASSWORD="$(cat "$2")"
    export PGOPTIONS="-c default_transaction_read_only=on -c statement_timeout=10000 -c timezone=UTC"
    exec psql --no-psqlrc --no-password --tuples-only --no-align --quiet --set ON_ERROR_STOP=1 \
      -h 127.0.0.1 -p "$PGPORT" -U "$3" -d "$4" --set "at_epoch=$5"
  ' sh "$database_port" "$business_password_inside_db" "$database_user" "$database_name" "${1:-}" 2>>"$log" <<'SQL'
WITH cutoff AS (
  SELECT COALESCE(to_timestamp(NULLIF(:'at_epoch', '')::double precision), statement_timestamp()) AS at
)
SELECT count(*) || '|' || (SELECT extract(epoch FROM at) FROM cutoff) FROM run_leases AS lease
JOIN runs AS run ON run.id = lease.run_id
JOIN tasks AS task ON task.id = run.task_id
WHERE run.status = 'active'
  AND lease.epoch = run.execution_epoch
  AND lease.epoch = task.execution_epoch
  AND lease.revoked_at IS NULL
  AND lease.expires_at::timestamptz > (SELECT at FROM cutoff);
SQL
  ) || fail 'Cannot verify active Run leases. Keep the current release and inspect the read-only preflight.'
  IFS='|' read -r count checked_at extra <<< "$observation"
  [[ $count =~ ^[0-9]+$ && $checked_at =~ ^[0-9]+\.[0-9]+$ && -z $extra ]] || fail 'Run lease preflight returned an invalid result.'
  [[ $count == 0 ]] || fail "Deployment paused because $count Run(s) have live execution leases. Let them finish before rerunning this release."
  run_lease_cutoff=$checked_at
}

read_db_ledger() {
  timeout --kill-after=5s 20s docker exec "$db" sh -ec '
    test "$PGPORT" = "$1"
    export PGPASSWORD="$(cat "$2")"
    export PGOPTIONS="-c default_transaction_read_only=on -c statement_timeout=10000"
    exec psql --no-psqlrc --no-password --tuples-only --no-align --set ON_ERROR_STOP=1 \
      -h 127.0.0.1 -p "$PGPORT" -U "$3" -d "$4" \
      -c "SELECT hash, created_at FROM drizzle.__drizzle_migrations ORDER BY created_at, id"
  ' sh "$database_port" "$business_password_inside_db" "$database_user" "$database_name"
}

run_swr_migration() {
  # Keep the same database identity and bind as the live application. The base migrate
  # service still resolves its previous API image and its original secret location.
  [[ $(stat -c '%u:%g:%a' -- "$business_password") == 999:1000:440 &&
     -f $business_password && ! -L $business_password &&
     $(realpath -e -- "$business_password") == "$business_password" ]] && \
    trusted_path "$(dirname -- "$business_password")" || return 1
  timeout --kill-after=15s 150s docker run --rm --pull never --read-only --network host \
    --user 1000:1000 --cap-drop ALL --security-opt no-new-privileges --tmpfs /tmp \
    --name "$project-migrate-swr-${release##*-}" \
    --mount "type=bind,src=$business_password,dst=$container_password,readonly" \
    --env "TSP_DB_PORT=$database_port" --env "TSP_DB_NAME=$database_name" --env "TSP_DB_USER=$database_user" \
    --env "TSP_DB_PASSWORD_FILE=$container_password" \
    --entrypoint node "$next_api" /app/container-entrypoint.mjs migrate
}
render_images() {
  python3 - "$1" "$2" "$3" "$4" <<'PY'
import pathlib, re, sys
src, dst, api, web = sys.argv[1:]
lines = pathlib.Path(src).read_bytes().splitlines(keepends=True)
images = {b"api": api.encode(), b"web": web.encode()}
section = None
seen, replaced = set(), set()
result = []
for line in lines:
    if line.startswith(b"  ") and not line.startswith(b"   "):
        match = re.fullmatch(rb"  (api|web):\n", line)
        section = match[1] if match else None
        if section:
            assert section not in seen
            seen.add(section)
            result.extend((line, b"    image: " + images[section] + b"\n"))
            continue
    elif line and not line.startswith(b" "):
        section = None
    if section and line.startswith(b"    image:"):
        assert section not in replaced
        replaced.add(section)
        continue
    result.append(line)
assert seen == set(images)
pathlib.Path(dst).write_bytes(b"".join(result))
PY
}
assert_only_images_changed() {
  python3 - "$project" "$environment" "$base" "$1" "$2" "$3" "$4" <<'PY'
import json, subprocess, sys
project, environment, base, old, new, api, web = sys.argv[1:]
def config(override):
    command = ["docker", "compose", "--project-name", project, "--env-file", environment,
               "-f", base, "-f", override, "config", "--format", "json"]
    return json.loads(subprocess.check_output(command))
previous, candidate = config(old), config(new)
for service, image in (("api", api), ("web", web)):
    assert candidate["services"][service]["image"] == image
    previous["services"][service]["image"] = image
assert previous == candidate
PY
}
activate_override() {
  local temporary
  temporary=$(mktemp -- "$(dirname -- "$override")/.compose-override.ci.XXXXXX") || return 1
  if ! install -m 0600 -- "$1" "$temporary" || ! mv -f -- "$temporary" "$override"; then
    rm -f -- "$temporary"
    return 1
  fi
}

stage=preflight
restart_started=0
migration_mode=unchanged
database_schema=unchanged
finish() {
  local status=$? rollback=not-needed
  trap - EXIT
  if (( status != 0 )); then
    if [[ $database_schema != unchanged ]]; then
      rollback=blocked-after-migration-started
    elif (( restart_started != 0 )); then
      rollback=failed
      if activate_override "$release/rollback.yaml" && \
        compose "$override" up -d --no-deps --wait --wait-timeout 120 api web >>"$log" 2>&1 && \
        assert_application_config "$previous_api" "$previous_web" >>"$log" 2>&1 && \
        ready >>"$log" 2>&1 && [[ $(db_state) == "$database_before" ]]; then
        rollback=healthy
      fi
    fi
    printf '{"status":"failed","revision":"%s","stage":"%s","application_rollback":"%s","database_schema":"%s"}\n' \
      "$revision" "$stage" "$rollback" "$database_schema" | tee "$release/result.json" >&2
  fi
  exit "$status"
}
trap finish EXIT

assert_main
for marker in "$releases"/pending-*; do
  [[ -e $marker || -L $marker ]] || continue
  [[ $marker == "$pending_marker" ]] || fail 'An earlier pending migration must be resolved before another release.'
done
if [[ -e $pending_marker || -L $pending_marker ]]; then
  trusted_file "$pending_marker" && [[ $(stat -c %a -- "$pending_marker") == 600 ]] || fail 'Untrusted pending migration marker.'
  readonly pending_name=$(cat -- "$pending_marker")
  [[ $pending_name =~ ^[0-9]{8}T[0-9]{6}Z-$revision-[a-zA-Z0-9]{6}$ ]] || fail 'Invalid pending migration marker.'
  pending_release=$releases/$pending_name
  private_dir "$pending_release" || fail 'Untrusted pending migration evidence.'
  effective_backup=$backups/$pending_name.dump
  for required_file in "$pending_release/migration-ledger.before" "$pending_release/migration-ledger.expected" \
     "$pending_release/production-checks/rows.before" "$pending_release/production-checks/tables.before" \
     "$pending_release/migration-inputs" "$pending_release/migration-original-images" "$pending_release/previous.yaml" \
    "$effective_backup" "$effective_backup.sha256"; do
    trusted_file "$required_file" || fail 'Missing or untrusted migration and backup evidence.'
  done
  (cd "$backups" && sha256sum -c -- "${effective_backup##*/}.sha256") >>"$log" 2>&1 || fail 'Original database backup failed checksum verification.'
fi
if [[ $action != deploy ]]; then
  stage=github-ci
  assert_main_ci
fi
stage=preflight
database_before=$(db_state)
[[ $database_before =~ ^[a-f0-9]{64}\ [^[:space:]]+\ true\ host\ volume\ "$db_volume"$ ]] || fail 'Business PostgreSQL identity or persistent volume mismatch.'
previous_api=$(image_of "$api") previous_web=$(image_of "$web")
immutable_id "$previous_api" && immutable_id "$previous_web" || fail 'Current images cannot be pinned for rollback.'
api_container=$(docker inspect --format '{{.Id}}' "$api")
[[ $api_container =~ ^[a-f0-9]{64}$ ]] || fail 'Invalid active API container identity.'
if [[ -z $pending_release ]]; then
  assert_application_config "$previous_api" "$previous_web" >>"$log" 2>&1
  ready >>"$log" 2>&1
fi

stage=registry
next_api=$(pull_checked_id "$api_ref") || fail 'Approved API digest could not be pulled and verified.'
next_web=$(pull_checked_id "$web_ref") || fail 'Approved Web digest could not be pulled and verified.'
if [[ -n $pending_release ]]; then
  assert_main_ci >>"$log" 2>&1
  printf '%s\n' "$database_before" "$api_ref" "$web_ref" "$pg_ref" "$next_api" "$next_web" > "$release/migration-inputs.current"
  cmp -s "$pending_release/migration-inputs" "$release/migration-inputs.current" || fail 'Retry differs from the pending immutable release or database identity.'
  if [[ ! -e $pending_release/application-start-attempted ]]; then
    assert_application_config "$previous_api" "$previous_web" stopped >>"$log" 2>&1 || \
      fail 'The original API and Web are no longer both stopped. Inspect the pending release.'
    printf '%s\n' "$previous_api" "$previous_web" > "$release/migration-original-images.current"
    cmp -s "$pending_release/migration-original-images" "$release/migration-original-images.current" || \
      fail 'The original application images changed during the paused migration.'
    cmp -s "$pending_release/previous.yaml" "$override" || fail 'Compose configuration changed during the paused migration.'
  fi
fi
if [[ $next_api == "$previous_api" && $next_web == "$previous_web" ]]; then
  if [[ -n $pending_release ]]; then
    [[ -e $pending_release/application-start-attempted ]] || fail 'Unexpected application start during migration.'
    assert_application_config "$next_api" "$next_web" >>"$log" 2>&1
    ready >>"$log" 2>&1
    read_db_ledger > "$release/migration-ledger.after" 2>>"$log"
    cmp -s "$pending_release/migration-ledger.expected" "$release/migration-ledger.after" || fail 'Running release has an unexpected migration ledger.'
    if [[ $action != check-swr ]]; then rm -- "$pending_marker"; fi
  fi
  result_status=already-current
  if [[ $action == check-swr ]]; then result_status=preflight-ok; fi
  printf '{"status":"%s","revision":"%s","api":"%s","web":"%s"}\n' \
    "$result_status" "$revision" "$next_api" "$next_web" | tee "$release/result.json"
  exit 0
fi

if [[ -n $pending_release && -e $pending_release/application-start-attempted ]]; then
  fail 'Deployment failed after application activation began. Recover the same candidate manually using the private evidence.'
fi

stage=migration-gate
existing_migration=$(migration_fingerprint "$previous_api" 2>>"$log")
candidate_migration=$(migration_fingerprint "$next_api" 2>>"$log")
[[ $existing_migration =~ ^[a-f0-9]{64}$ && $candidate_migration =~ ^[a-f0-9]{64}$ ]] || fail 'Invalid migration fingerprint.'
if [[ $action == deploy ]]; then
  [[ $existing_migration == "$candidate_migration" && -z $pending_release ]] || \
    fail 'A changed migration ledger requires the rehearsed SWR release path.'
else
  swr_extract_migrations "$previous_api" "$release/previous-migrations" >>"$log" 2>&1
  swr_extract_migrations "$next_api" "$release/candidate-migrations" >>"$log" 2>&1
  read_db_ledger > "$release/migration-ledger.observed" 2>>"$log"
  python3 -I "$migration_planner" --ledger-exceptions "$ledger_exceptions" "$release/previous-migrations" "$release/candidate-migrations" \
    "$release/migration-ledger.observed" > "$release/migration-plan.json" 2>>"$log"
  python3 -I - "$release" <<'PYTHON'
import json, pathlib, sys
location = pathlib.Path(sys.argv[1])
plan = json.loads((location / "migration-plan.json").read_text())
def ledger(entries):
    return "".join(f"{entry.get('ledgerHash', entry['hash'])}|{entry['when']}\n" for entry in entries)
(location / "migration-ledger.before").write_text(ledger(plan["previous"]))
(location / "migration-ledger.expected").write_text(ledger(plan["candidate"]))
new = plan["candidate"][len(plan["previous"]):]
(location / "migration-tags.pending").write_text("".join(entry["tag"] + "\n" for entry in new))
PYTHON
  if [[ -s $release/migration-tags.pending ]]; then
    migration_mode=append
    if [[ -n $pending_release ]]; then
      cmp -s -- "$release/migration-ledger.before" "$pending_release/migration-ledger.before" &&
        cmp -s -- "$release/migration-ledger.expected" "$pending_release/migration-ledger.expected" || \
        fail 'Pending migration no longer has the expected source and target ledger.'
      if ! cmp -s -- "$release/migration-ledger.before" "$release/migration-ledger.observed" &&
         ! cmp -s -- "$release/migration-ledger.expected" "$release/migration-ledger.observed"; then
        fail 'Unexpected partial migration ledger. Preserve backup and investigate the pending release.'
      fi
    else
      cmp -s -- "$release/migration-ledger.before" "$release/migration-ledger.observed" || \
        fail 'Business database does not exactly match the running API migration ledger.'
    fi
    {
      printf '%s\n' "$revision" "$api_ref" "$web_ref" "$next_api" "$next_web" "$previous_api" "$previous_web" "$database_before"
      sha256sum -- "$release/migration-ledger.before" "$release/migration-ledger.expected" | cut -d ' ' -f 1
    } > "$release/swr-preflight.inputs"
    if [[ $action != check-swr || -n $pending_release ]]; then
      trusted_file "$swr_preflight_receipt" && cmp -s -- "$swr_preflight_receipt" "$release/swr-preflight.inputs" || \
        fail 'A successful SWR rehearsal is required for these exact images and database ledger.'
    fi
  else
    [[ -z $pending_release ]] || fail 'Pending release no longer contains the expected new migrations.'
    cmp -s -- "$release/migration-ledger.expected" "$release/migration-ledger.observed" || \
      fail 'Business database and candidate migration ledger differ.'
  fi
fi

stage=prepare
cp -- "$override" "$release/previous.yaml"
render_images "$release/previous.yaml" "$release/rollback.yaml" "$previous_api" "$previous_web" >>"$log" 2>&1
render_images "$release/previous.yaml" "$release/candidate.yaml" "$next_api" "$next_web" >>"$log" 2>&1
assert_only_images_changed "$release/previous.yaml" "$release/rollback.yaml" "$previous_api" "$previous_web" >>"$log" 2>&1
assert_only_images_changed "$release/previous.yaml" "$release/candidate.yaml" "$next_api" "$next_web" >>"$log" 2>&1
[[ $(db_state) == "$database_before" ]] || fail 'Business PostgreSQL changed during preflight.'
assert_main
if [[ $action == check-swr ]]; then
  if [[ $migration_mode == append && -z $pending_release ]]; then
    stage=migration-rehearsal
    swr_rehearse_migrations >>"$log" 2>&1
    [[ $(db_state) == "$database_before" ]] || fail 'Business PostgreSQL changed during the rehearsal.'
    read_db_ledger > "$release/migration-ledger.rechecked" 2>>"$log"
    cmp -s -- "$release/migration-ledger.before" "$release/migration-ledger.rechecked" || \
      fail 'Business database migration ledger changed during the rehearsal.'
    assert_main
    cp -- "$release/swr-preflight.inputs" "$release/swr-preflight.receipt"
    mv -T -- "$release/swr-preflight.receipt" "$swr_preflight_receipt"
  fi
  printf '{"status":"preflight-ok","revision":"%s","api":"%s","web":"%s","migration":"%s"}\n' \
    "$revision" "$next_api" "$next_web" "$migration_mode" | tee "$release/result.json"
  exit 0
fi

if [[ -z $pending_release ]]; then
  stage=run-lease-preflight
  assert_no_live_run_leases
  stage=drain
  restart_started=1
  compose "$override" stop --timeout 90 api web >>"$log" 2>&1
  [[ $(docker inspect --format '{{.State.Status}} {{.State.Running}} {{.State.ExitCode}} {{.State.OOMKilled}}' "$api_container") == 'exited false 0 false' ]] || \
    fail 'Previous API did not drain cleanly.'

  # If a lease was issued between preflight and shutdown, restore the old app before any schema change.
  stage=run-lease-recheck
  assert_no_live_run_leases "$run_lease_cutoff"
  stage=backup
  [[ $(db_state) == "$database_before" ]] || fail 'Business PostgreSQL changed before backup.'
  docker exec "$db" sh -ec '
    test "$PGPORT" = "$1"
    export PGPASSWORD="$(cat "$2")"
    exec pg_dump --no-password -h 127.0.0.1 -p "$PGPORT" -U "$3" -d "$4" --format=custom
  ' sh "$database_port" "$business_password_inside_db" "$database_user" "$database_name" > "$backup.partial" 2>>"$log"
  [[ -s $backup.partial ]] || fail 'Business database backup is empty.'
  docker exec -i "$db" pg_restore --list < "$backup.partial" > "$release/backup-list.txt" 2>>"$log"
  [[ -s $release/backup-list.txt ]] || fail 'Business database backup contents could not be verified.'
  mv -- "$backup.partial" "$backup"
  (cd "$backups" && sha256sum -- "${backup##*/}" > "${backup##*/}.sha256" && sha256sum -c -- "${backup##*/}.sha256") >>"$log" 2>&1
fi

stage=main-recheck
assert_main
if [[ $migration_mode == append ]]; then
  stage=migrate
  [[ $(db_state) == "$database_before" ]] || fail 'Business PostgreSQL changed before migration.'
  read_db_ledger > "$release/migration-ledger.pre-migrate" 2>>"$log"
  if [[ -n $pending_release ]]; then
    mkdir -- "$release/production-checks"
    cp -- "$pending_release/production-checks/rows.before" "$pending_release/production-checks/tables.before" "$release/production-checks/"
  else
    cmp -s -- "$release/migration-ledger.before" "$release/migration-ledger.pre-migrate" || \
      fail 'Business database migration ledger changed before the migration window.'
    mkdir -- "$release/production-checks"
    swr_capture_rows "$release/production-checks" before "$db" "$database_port" "$business_password_inside_db" >>"$log" 2>&1
    printf '%s\n' "$database_before" "$api_ref" "$web_ref" "$pg_ref" "$next_api" "$next_web" > "$release/migration-inputs"
    printf '%s\n' "$previous_api" "$previous_web" > "$release/migration-original-images"
    printf '%s\n' "${release##*/}" > "$release/pending.marker"
    mv -T -- "$release/pending.marker" "$pending_marker"
    database_schema=migration-started
    pending_release=$release
  fi
  database_schema=migration-started
  if cmp -s -- "$release/migration-ledger.expected" "$release/migration-ledger.pre-migrate"; then
    printf 'Retrying application activation after an already committed migration.\n' >>"$log"
  elif cmp -s -- "$release/migration-ledger.before" "$release/migration-ledger.pre-migrate"; then
    # A timed-out Docker client may leave its migrator alive. Do not start a second one.
    old_migrators=$(docker ps -a --format '{{.Names}}')
    if grep -Eq "^$project-migrate-(0071|memory|wiki-0076|swr)-" <<< "$old_migrators"; then
      fail 'A production migration container still exists. Inspect it before retrying.'
    fi
    run_swr_migration >>"$log" 2>&1 || fail 'Verified API migrator failed. Keep the private backup and rerun the same release after checking its migrator.'
  else
    fail 'Unexpected partial migration ledger. Keep the original backup and inspect before retrying.'
  fi
  read_db_ledger > "$release/migration-ledger.after" 2>>"$log"
  cmp -s -- "$release/migration-ledger.expected" "$release/migration-ledger.after" || \
    fail 'Business database did not append exactly the rehearsed migrations.'
  swr_capture_rows "$release/production-checks" after "$db" "$database_port" "$business_password_inside_db" >>"$log" 2>&1
  cmp -s -- "$release/production-checks/rows.before" "$release/production-checks/rows.after" || \
    fail 'Existing business rows changed during the migration.'
  swr_run_business_checks "$db" "$database_port" "$business_password_inside_db" >>"$log" 2>&1
  database_schema=extended
  touch -- "$pending_release/application-start-attempted"
fi
stage=start
activate_override "$release/candidate.yaml"
compose "$override" up -d --no-deps --wait --wait-timeout 120 api web >>"$log" 2>&1
stage=verify
assert_application_config "$next_api" "$next_web" >>"$log" 2>&1
ready >>"$log" 2>&1
[[ $(db_state) == "$database_before" ]] || fail 'Business PostgreSQL identity changed during the application deployment.'
printf 'revision=%s\napi_ref=%s\nweb_ref=%s\npostgres_ref=%s\napi_image=%s\nweb_image=%s\nmigration=%s\ndatabase_backup=%s\n' \
  "$revision" "$api_ref" "$web_ref" "$pg_ref" "$next_api" "$next_web" "$candidate_migration" "$effective_backup" > "$release/images.env"
if [[ -n $pending_release ]]; then
  rm -- "$pending_marker"
  rm -f -- "$swr_preflight_receipt"
fi
printf '{"status":"deployed","revision":"%s","api":"%s","web":"%s","migration":"%s"}\n' \
  "$revision" "$next_api" "$next_web" "$migration_mode" | tee "$release/result.json"
restart_started=0
