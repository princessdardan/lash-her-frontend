#!/bin/bash
set -Eeuo pipefail
umask 077

[[ $# -eq 2 ]] || { printf '%s\n' 'Usage: bash ops/platform/test-native-operator-owned.sh COURSE_CHECKOUT COMMUNITY_CHECKOUT' >&2; exit 2; }
frontend="$(cd -- "$(dirname -- "$0")/../.." && pwd -P)"
course="$(cd -- "$1" && pwd -P)"
community="$(cd -- "$2" && pwd -P)"
for path in "$frontend" "$course" "$community"; do
  git -C "$path" rev-parse --is-inside-work-tree >/dev/null
  test -d "$path/drizzle" && test -d "$path/node_modules"
done
node -e 'if (process.versions.node.split(".")[0] !== "24") process.exit(1)'
tmp="$(cd -- "${LASH_OWNED_OPERATOR_TMP:-/tmp}" && pwd -P)"
work="$(mktemp -d "$tmp/lash-native-operators.XXXXXXXX")"
container=
cleanup() {
  if [[ -n "$container" ]]; then docker rm --force "$container" >/dev/null; fi
  rm -rf -- "$work"
}
trap cleanup EXIT
mkdir -p "$work/input" "$work/course" "$work/community" "$work/result"
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj '/CN=postgres.fixture.internal' \
  -addext 'subjectAltName=DNS:postgres.fixture.internal' -keyout "$work/input/ssl.key" -out "$work/input/ssl.crt" >/dev/null 2>&1
for service in course community; do
  mkdir -p "$work/$service/dist-migration" "$work/$service/drizzle" "$work/$service/node_modules"
  cp "${!service}/package.json" "$work/$service/package.json"
  (cd "${!service}" && ./node_modules/.bin/tsc -p tsconfig.migration-build.json --outDir "$work/$service/dist-migration")
done

export LASH_NATIVE_LAB_DIR="$work/input"
LASH_OWNED_OPERATOR_MARKER="$(openssl rand -hex 16)"
export LASH_OWNED_OPERATOR_MARKER
export LASH_OWNED_FRONTEND_CHECKOUT="$frontend" LASH_OWNED_COURSE_CHECKOUT="$course" LASH_OWNED_COMMUNITY_CHECKOUT="$community"
node --input-type=module <<'JS'
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
const base = process.env.LASH_NATIVE_LAB_DIR;
const roots = { frontend: process.env.LASH_OWNED_FRONTEND_CHECKOUT, course: process.env.LASH_OWNED_COURSE_CHECKOUT,
  community: process.env.LASH_OWNED_COMMUNITY_CHECKOUT };
const names = ["frontend","course","community"];
const checkout = Object.fromEntries(names.map(name => [name, execFileSync("git", ["-C", roots[name], "rev-parse", "HEAD"]).toString().trim()]));
const sha = createHash("sha256").update(readFileSync(roots.frontend + "/ops/platform/frontend-migration.mjs")).digest("hex");
const fixture = { roots: { frontend: "/lash/frontend", course: "/lash/course", community: "/lash/community" },
  checkout, output: "/result/owned-operator-evidence", ca: "/fixture/ssl.crt", trigger: "community", marker: process.env.LASH_OWNED_OPERATOR_MARKER,
  frontendCli: "/fixture/frontend-migration.mjs" };
writeFileSync(base + "/spec.json", JSON.stringify(fixture));
writeFileSync(base + "/frontend-migration.mjs",
  `import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { frontendMigrationCli } from "/lash/frontend/ops/platform/frontend-migration.mjs";
if (process.env.DATABASE_TARGET !== "staging") throw new Error("Only the owned rehearsal is authorized");
await frontendMigrationCli(process.argv.slice(2), { assertSource(root, source) {
  if (source !== '${checkout.frontend}' || createHash("sha256").update(readFileSync(root + "/ops/platform/frontend-migration.mjs")).digest("hex") !== '${sha}')
    throw new Error("Reviewed owned rehearsal source differs");
}});`);
JS

pg=postgres@sha256:194e55feb2597b1465dbee81cc9fd8d204566cd2eb42c8d22fd6c931a38781b1
runner=node@sha256:6f7b03f7c2c8e2e784dcf9295400527b9b1270fd37b7e9a7285cf83b6951452d
docker image inspect "$pg" "$runner" >/dev/null
container="$(docker run -d --pull=never --platform linux/amd64 --network=none --add-host postgres.fixture.internal:127.0.0.1 --label lash-her.test=owned-native-operator \
  --tmpfs /var/lib/postgresql:rw,uid=999,gid=999 --mount "type=bind,src=$work/input,dst=/fixture,readonly" \
  -e POSTGRES_PASSWORD=owned-private-laboratory-no-provider --entrypoint /bin/bash "$pg" -ec '
    install -m 0600 -o postgres -g postgres /fixture/ssl.key /tmp/ssl.key
    install -m 0644 /fixture/ssl.crt /tmp/ssl.crt
    exec docker-entrypoint.sh postgres -c listen_addresses=127.0.0.1 -c ssl=on -c ssl_cert_file=/tmp/ssl.crt -c ssl_key_file=/tmp/ssl.key
  ')"
tries=0
until docker exec "$container" pg_isready -h 127.0.0.1 -U postgres >/dev/null 2>&1; do
  (( ++tries < 60 ))
  [[ "$(docker inspect -f '{{.State.Running}}' "$container")" == true ]]
  sleep 1
done
docker exec -i -u postgres "$container" psql -XAtq -v ON_ERROR_STOP=1 -d postgres <<'SQL'
CREATE ROLE fixture_migration LOGIN NOINHERIT PASSWORD 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
CREATE ROLE fixture_runtime LOGIN NOINHERIT;
SQL
for service in frontend course community; do
  for suffix in test native_ref; do
    db="lash_her_${service}_p1_${suffix}"
    docker exec -u postgres "$container" psql -XAtq -v ON_ERROR_STOP=1 -d postgres -c "CREATE DATABASE $db"
    docker exec -u postgres "$container" psql -XAtq -v ON_ERROR_STOP=1 -d "$db" -c "
      COMMENT ON DATABASE $db IS 'lash-owned-native:$LASH_OWNED_OPERATOR_MARKER';
      GRANT CONNECT,CREATE ON DATABASE $db TO fixture_migration;
      GRANT CONNECT ON DATABASE $db TO fixture_runtime;
      GRANT USAGE,CREATE ON SCHEMA public TO fixture_migration;
      GRANT USAGE ON SCHEMA public TO fixture_runtime;
      ALTER DEFAULT PRIVILEGES FOR ROLE fixture_migration IN SCHEMA public GRANT SELECT,INSERT,UPDATE,DELETE ON TABLES TO fixture_runtime;
      ALTER DEFAULT PRIVILEGES FOR ROLE fixture_migration IN SCHEMA public GRANT SELECT,USAGE ON SEQUENCES TO fixture_runtime;"
  done
done
docker run --rm --pull=never --platform linux/amd64 --network "container:$container" --cap-drop ALL --security-opt no-new-privileges \
  --read-only --tmpfs /tmp:rw,mode=1777 -e OWNED_NATIVE_OPERATOR_REHEARSAL=1 \
  --mount "type=bind,src=$work/input,dst=/fixture,readonly" \
  --mount "type=bind,src=$work/result,dst=/result" \
  --mount "type=bind,src=$frontend,dst=/lash/frontend,readonly" \
  --mount "type=bind,src=$work/course,dst=/lash/course,readonly" \
  --mount "type=bind,src=$work/community,dst=/lash/community,readonly" \
  --mount "type=bind,src=$course/drizzle,dst=/lash/course/drizzle,readonly" \
  --mount "type=bind,src=$community/drizzle,dst=/lash/community/drizzle,readonly" \
  --mount "type=bind,src=$course/node_modules,dst=/lash/course/node_modules,readonly" \
  --mount "type=bind,src=$community/node_modules,dst=/lash/community/node_modules,readonly" \
  "$runner" node /lash/frontend/ops/platform/test-native-operator-owned.mjs /fixture/spec.json

PYTHONDONTWRITEBYTECODE=1 python3 -B -I - "$frontend" "$work/result/owned-operator-evidence" "$LASH_OWNED_OPERATOR_MARKER" <<'PY'
import json
from pathlib import Path
import sys

frontend, evidence, machine = sys.argv[1:]
sys.path.insert(0, str(Path(frontend) / 'ops/platform/host'))
from successor_bundle_check import check, install_native, RUNTIME_FILES, SERVICES

root = Path(evidence)
bundle = root / 'checked-native-inputs'
binding = json.loads((bundle / 'binding.json').read_bytes())['binding']
fixture = root / 'read-only-fixture'
prior = root / 'p1-100-1'
prior.mkdir(mode=0o700)
for name in RUNTIME_FILES:
    current = fixture / name
    current.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    if not current.exists():
        current.write_bytes(b'owned synthetic runtime file\n')
    predecessor = prior / name
    predecessor.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    predecessor.write_bytes(current.read_bytes())
for name in ('binding.json', 'build.candidate.json', 'release.candidate.json', 'staging/phase3.json', 'staging/acceptance.json',
             'independent-recovery.json', 'rollback-compatibility.json', *(f'jobs/{service}.json' for service in SERVICES),
             *(f'schema/{service}.json' for service in SERVICES), *(f'staging/{service}/{file}' for service in SERVICES
                                                                  for file in ('database-receipt.json', 'job-outcome.json'))):
    path = prior / 'bundle' / name
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    path.write_bytes((bundle / name).read_bytes())
plan = check(binding, machine, fixture, native_bundle=bundle)
assert plan['pending'] == {'frontend': [], 'course': [], 'community': []}
prior_config = prior / 'configuration/course-api.env'
prior_body = prior_config.read_bytes()
prior_config.write_bytes(prior_body + b'changed\n')
try:
    install_native(binding, machine, fixture, bundle, plan['planSha256'])
except ValueError as error:
    assert str(error) == 'SUCCESSOR_NATIVE_PLAN_CHANGED'
else:
    raise AssertionError('Changed predecessor runtime was accepted')
assert not (fixture / 'bundle').exists()
prior_config.write_bytes(prior_body)
assert install_native(binding, machine, fixture, bundle, plan['planSha256']) == plan
assert check(binding, machine, fixture, native_bundle=fixture / 'bundle') == plan
terminal = bundle / 'staging/community/job-outcome.json'
terminal.write_bytes(terminal.read_bytes() + b' ')
try:
    check(binding, machine, fixture, native_bundle=bundle)
except ValueError as error:
    assert str(error) == 'SUCCESSOR_NATIVE_ORIGINAL_RECEIPTS_REQUIRED'
else:
    raise AssertionError('Changed native receipt was accepted')
print('Native successor verified original bytes, installed the checked input bundle in the fixture, and refused receipt and predecessor changes')
PY
