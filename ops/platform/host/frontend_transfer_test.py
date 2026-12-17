"""Run using Python 3 from the repo root. Disposable network-disabled PostgreSQL 18."""

import argparse
import concurrent.futures
import subprocess
import sys
import time
import uuid
from pathlib import Path
from unittest.mock import patch

from frontend_transfer import Arbiter, Transfer, routed_lane

IMAGE = "postgres@sha256:194e55feb2597b1465dbee81cc9fd8d204566cd2eb42c8d22fd6c931a38781b1"
NAME = "frontend-transfer-" + uuid.uuid4().hex[:12]
OWNER = "transfer_owner"
TARGET = "6" * 64
ARGS = ["docker", "exec", "-i", NAME, "psql", "-XAtq", "-h", "/work", "-U", "postgres", "-d", "postgres"]
LEDGER = Path("ops/platform/frontend-admission.sql").read_text()
BINDINGS = [(str(i) * 64, str(i) * 40) for i in range(1, 4)]


def query(sql, error=None):
    result = subprocess.run(
        ARGS + ["-v", "ON_ERROR_STOP=1"], text=True, check=False, input=sql, capture_output=True, timeout=20
    )
    if error:
        assert result.returncode and error in result.stderr, result.stderr[:300]
    elif result.returncode:
        raise RuntimeError(result.stderr[:500])
    return result.stdout.strip()


def runtime(identity, *, work="new-work", delay=0, gap=0, key=None, uncertain=False, abort=False):
    p, s = identity
    op = str(uuid.uuid4())
    key = key or op
    sql = f"""SET SESSION AUTHORIZATION transfer_runtime;
SET application_name='lash-her-frontend-writer-admission';
SET lock_timeout='1s'; SET statement_timeout='10s';
SELECT epoch FROM frontend_admission.current_policy('staging','{TARGET}','{p}','{s}') \\gset
SELECT pg_sleep({gap});
CALL frontend_admission.begin_operation('{op}','{work}','staging','{TARGET}',:epoch,'{p}','{s}');
SELECT pg_sleep({delay});
INSERT INTO public.effects VALUES ('{key}') ON CONFLICT DO NOTHING;
"""
    if not abort:
        sql += (
            f"CALL frontend_admission.finish_operation('{op}','{'uncertain' if uncertain else 'completed'}');"
        )
    return sql


def verify(rows=BINDINGS, target=TARGET):
    global TARGET
    TARGET = target
    assert "18" == query("select current_setting('server_version_num')::int/10000;")
    query(f"""CREATE ROLE transfer_runtime LOGIN NOINHERIT;
CREATE ROLE {OWNER} NOLOGIN NOINHERIT;
CREATE TABLE public.effects(k text PRIMARY KEY);
GRANT INSERT ON public.effects TO transfer_runtime;
GRANT CREATE ON DATABASE postgres TO {OWNER};
SET ROLE {OWNER};
{LEDGER}
GRANT USAGE ON SCHEMA frontend_admission TO transfer_runtime;
GRANT EXECUTE ON ALL ROUTINES IN SCHEMA frontend_admission TO transfer_runtime;
INSERT INTO frontend_admission.control(environment,target_sha256,epoch,new_work,recovery)
 VALUES('staging','{TARGET}',9,true,true);
INSERT INTO frontend_admission.producers VALUES ('{rows[0][0]}','{rows[0][1]}','transfer_runtime'::regrole,true);
""")
    oid = int(query("select 'transfer_runtime'::regrole::oid;"))
    snapshot = "select string_agg(proname||':'||md5(prosrc)||':'||proacl::text,',' order by proname) from pg_proc where pronamespace='frontend_admission'::regnamespace;"
    original = query(snapshot)
    # A Docker stderr packet arriving after the response marker could lose
    # the exception or cause the next transaction to consume its diagnostics.
    op = Arbiter(None, ARGS)
    try:
        for _ in range(100):
            lines = op.query("DO $$ BEGIN RAISE EXCEPTION 'transfer busy'; END; $$;")
            assert lines and "ERROR:" in lines[0] and "transfer busy" in lines[0]
            assert op.query("SELECT 1;") == ["1"]
        with patch("select.select", return_value=([], [], [])):
            try:
                op.query("SELECT 2;")
            except TimeoutError:
                pass
            else:
                raise AssertionError("lost reply did not time out")
        try:
            op.query("SELECT 3;")
        except ValueError:
            pass
        else:
            raise AssertionError("operator reused an ambiguous session")
    finally:
        op.close()
    print("PASS ordered diagnostics under repeated contention", flush=True)

    def plan(a, b):
        return Transfer(
            tuple(a),
            tuple(b),
            TARGET,
            oid,
            int(query("select epoch from frontend_admission.control;")),
            OWNER,
            LEDGER,
            "staging",
        )

    for a, b in [(rows[0], rows[1]), (rows[1], rows[2]), (rows[2], rows[1])]:
        tx = plan(a, b)
        op = Arbiter(tx, ARGS)
        try:
            query(tx.install(), "operator lock required")
            op.acquire()
            assert query("SELECT pg_try_advisory_lock(6000087::bigint)") == "f"
            assert not op.query(tx.install(next(r for r in rows if r not in [a, b])))
            op.verify(True)
            assert op.state() == (1, tx.epoch, 0, 0)
            query(tx.select(2), "operator lock required")
            query(f"UPDATE frontend_admission.control SET epoch={tx.epoch + 2}")
            assert any("producer binding changed" in line for line in op.query(tx.select(2)))
            query(f"UPDATE frontend_admission.control SET epoch={tx.epoch}")
            assert op.state() == (1, tx.epoch, 0, 0)
            query(runtime((a[0], b[1])), "FRONTEND_ADMISSION_REFUSED")
            query(
                runtime(b).replace(
                    "SET lock_timeout", "SET default_transaction_read_only=on; SET lock_timeout"
                ),
                "FRONTEND_ADMISSION_REFUSED",
            )
            query(
                "set session authorization transfer_runtime;update frontend_admission.producers set enabled=true;",
                "permission denied",
            )
            with concurrent.futures.ThreadPoolExecutor(max_workers=14) as pool:
                # Pin the old writer before CALL. No operation yet exists.
                first = pool.submit(query, runtime(a, gap=1, delay=0.45, key="purchase"))
                until = time.monotonic() + 3
                while (
                    query(
                        "select count(*) from pg_locks where classid=6000087 and objid=0 and mode='ShareLock';"
                    )
                    == "0"
                ):
                    assert time.monotonic() < until
                assert op.state()[2] == 0 and not op.step(2)
                incoming = pool.submit(query, runtime(b, work="recovery", key="purchase"))
                # The parent can still start nested recovery while a replacement is waiting.
                nested = pool.submit(query, runtime(a, work="recovery"))
                nested.result(timeout=3)
                assert not incoming.done()
                first.result(timeout=4)
                until = time.monotonic() + 5
                while not incoming.done():
                    op.step()
                    assert time.monotonic() < until
                    time.sleep(0.012)
                incoming.result()
                assert op.state()[:3] == (2, tx.epoch + 2, 0)
                late = [
                    pool.submit(query, runtime(r, delay=0.03, work=k))
                    for _ in range(2)
                    for r in (a, b)
                    for k in ("new-work", "recovery")
                ]
                until = time.monotonic() + 8
                while not all(job.done() for job in late):
                    op.step(2)
                    assert time.monotonic() < until
                    time.sleep(0.01)
                for job in late:
                    job.result()
            # Discard a committed selection response. Reconnect and observe it
            # without reissuing either the transition or an application CALL.
            lane, epoch, _, _ = op.state()
            assert not op.query(tx.select(3 - lane))
            op.close()
            op = Arbiter(tx, ARGS)
            op.acquire()
            assert op.state() == (3 - lane, epoch + 2, 0, 0)
            assert op.step(2, True)
            op.verify(False)
            assert query(snapshot) == original
            query(runtime(a), "FRONTEND_ADMISSION_REFUSED")
            query(runtime(b))
            assert (
                query("""SELECT count(*) FROM frontend_admission.operations a
 JOIN frontend_admission.operations b ON a.producer_sha256<>b.producer_sha256
 AND a.started_at<b.completed_at AND b.started_at<a.completed_at;""")
                == "0"
            )
            assert query("select count(*) from effects where k='purchase';") == "1"
            print(
                "PASS",
                a[1][:8],
                "to",
                b[1][:8],
                "nested, concurrent, late, idempotent, restored routines",
                flush=True,
            )
        finally:
            op.close()
    tx = plan(rows[1], rows[2])
    op = Arbiter(tx, ARGS)
    try:
        op.acquire()
        assert not op.query(tx.install())
        query(runtime(rows[1], uncertain=True))
        query(runtime(rows[1], abort=True))
        assert op.state()[2] == 2 and not op.step(2)
        assert any("transfer busy" in line for line in op.query(tx.select(2)))
        assert op.state()[0] == 1
        print("PASS unresolved and disconnected operations block transfer")
    finally:
        op.close()


def test_routing():
    def observe(status, selected, aliases, stamp=2, target="b"):
        state = {
            "productionDeploymentId": selected,
            "aliasJob": {
                "requestedAt": stamp,
                "type": "promote",
                "toDeploymentId": target,
                "jobStatus": status,
            },
        }
        return routed_lane(
            "a", "b", 1, state, dict(zip(("lashher.com", "lash-her-frontend.vercel.app"), aliases))
        )

    assert observe("succeeded", "b", "bb", stamp=1) is None
    assert observe("pending", "a", "aa") is None
    assert observe("succeeded", "b", "ab") is None
    assert observe("failed", "b", "bb") is None
    assert observe("failed", "a", "aa") == 1
    assert observe("succeeded", "b", "bb") == 2
    for aliases, target in (("bb", "c"), ("b", "b")):
        try:
            observe("succeeded", "b", aliases, target=target)
        except ValueError:
            pass
        else:
            raise AssertionError("incomplete or unrelated request accepted")
    print("PASS stale, partial, failed, ambiguous and unrelated route observations")


def main(*args, pull=False):
    if sys.flags.optimize:
        raise RuntimeError("Assertions must be enabled for this rehearsal")
    test_routing()
    if pull:
        subprocess.run(["docker", "pull", IMAGE], check=True, timeout=180)
    subprocess.run(
        [
            "docker",
            "run",
            "--rm",
            "-d",
            "--pull=never",
            "--name",
            NAME,
            "--network=none",
            "--read-only",
            "--user",
            "999:999",
            "--cap-drop=ALL",
            "--security-opt=no-new-privileges",
            "--tmpfs",
            "/work:rw,nosuid,noexec,size=256m,uid=999,gid=999,mode=0700",
            "--entrypoint",
            "/bin/sh",
            IMAGE,
            "-ec",
            "initdb -D /work/data --locale=C -E UTF8 --auth-local=trust --auth-host=reject -U postgres >/dev/null && exec postgres -D /work/data -k /work -c listen_addresses=''",
        ],
        check=True,
        stdout=subprocess.DEVNULL,
    )
    try:
        for _ in range(50):
            if not subprocess.run(
                ARGS, check=False, timeout=5, input="select 1;", text=True, capture_output=True
            ).returncode:
                break
            time.sleep(0.2)
        else:
            raise TimeoutError("Isolated PostgreSQL did not start")
        verify(*args)
    finally:
        subprocess.run(["docker", "stop", "--time", "1", NAME], check=True, stdout=subprocess.DEVNULL)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--pull", action="store_true", help="Fetch the pinned image before starting the isolated test"
    )
    main(pull=parser.parse_args().pull)
