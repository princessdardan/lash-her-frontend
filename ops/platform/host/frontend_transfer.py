"""Short-lived writer transfer on the existing PG18 admission ledger.

Only the release operator can change ownership. Requests announce demand and
pin their observed generation through the dedicated admission connection.
The two immutable applications must close that connection after settlement.
"""

import hashlib
import re
from dataclasses import dataclass

LEDGER = "b8ec48242871a6e44fef415b127709e9b107a60751e47bc0fa328b99244ab6ab"
NS = 6000087


def require(condition):
    if not condition:
        raise ValueError("transfer binding refused")


@dataclass(frozen=True)
class Transfer:
    prior: tuple
    incoming: tuple
    target: str
    role: int
    epoch: int
    owner: str
    ledger: str
    environment: str = "production"

    def __post_init__(self):
        require(hashlib.sha256(self.ledger.encode()).hexdigest() == LEDGER)
        require(self.environment in ("production", "staging"))
        require(re.fullmatch("[a-z_]{1,63}", self.owner))
        require(type(self.epoch) is int and 0 < self.epoch < 10**17)
        require(type(self.role) is int and 0 < self.role < 2**32)
        require(self.prior[0] != self.incoming[0] and self.prior[1] != self.incoming[1])
        for p, s in (self.prior, self.incoming):
            require(re.fullmatch("[0-9a-f]{64}", p) and re.fullmatch("[0-9a-f]{40}", s))
            require(int(p, 16) and int(s, 16))
        require(re.fullmatch("[0-9a-f]{64}", self.target) and int(self.target, 16))

    def original(self, name):
        sql = self.ledger.split("CREATE FUNCTION frontend_admission." + name + "(", 1)[1].split("$$;", 1)[0]
        return "CREATE OR REPLACE FUNCTION frontend_admission." + name + "(" + sql + "$$;"

    def routines(self, armed):
        policy, admit = self.original("current_policy"), self.original("admit")
        if not armed:
            return policy + "\n" + admit
        a, b = self.prior, self.incoming
        # Waiters never queue for an exclusive lock: nested work on the
        # current generation must still enter or the outer call cannot drain.
        policy = (
            policy.split("AS $$")[0]
            + f"""AS $$
DECLARE lane int; deadline timestamptz := clock_timestamp()+interval '8 seconds';
BEGIN
  lane := CASE WHEN producer='{a[0]}' AND source='{a[1]}' THEN 1
               WHEN producer='{b[0]}' AND source='{b[1]}' THEN 2 END;
  IF lane IS NULL OR session_user::regrole::oid <> {self.role}
    OR expected_environment IS DISTINCT FROM '{self.environment}'
    OR expected_target IS DISTINCT FROM '{self.target}'
    OR current_setting('transaction_isolation')<>'read committed'
    OR current_setting('transaction_read_only')<>'off'
    OR current_setting('application_name')<>'lash-her-frontend-writer-admission'
  THEN RAISE EXCEPTION 'FRONTEND_ADMISSION_REFUSED'; END IF;
  PERFORM pg_advisory_xact_lock_shared({NS},lane);
  LOOP
    IF pg_try_advisory_lock_shared({NS},0) THEN
      RETURN QUERY SELECT c.epoch::text,c.new_work,c.recovery
      FROM frontend_admission.control c JOIN frontend_admission.producers p ON p.enabled
      WHERE c.singleton AND c.environment=expected_environment AND c.target_sha256=expected_target
        AND p.producer_sha256=producer AND p.source_sha=source AND p.database_role=session_user::regrole::oid;
      IF FOUND THEN RETURN; END IF;
      PERFORM pg_advisory_unlock_shared({NS},0);
    END IF;
    IF clock_timestamp()>=deadline THEN RAISE EXCEPTION 'FRONTEND_ADMISSION_REFUSED'; END IF;
    PERFORM pg_sleep(0.01);
  END LOOP;
END;
$$;"""
        )
        # Also fence direct CALLs. A late stale epoch still refuses. The old
        # client lacks the new client's NOWAIT retry. Keep the 1s lock timeout.
        admit = admit.replace("FOR UPDATE NOWAIT", "FOR UPDATE").replace(
            "BEGIN\n", f"BEGIN\n  PERFORM pg_advisory_xact_lock_shared({NS},0);\n", 1
        )
        return policy + "\n" + admit

    def fingerprint(self, armed):
        return {
            name: hashlib.sha256(body.encode()).hexdigest()
            for name, body in re.findall(
                r"FUNCTION frontend_admission\.(\w+)\(.*?AS \$\$(.*?)\$\$;", self.routines(armed), re.DOTALL
            )
        }

    def guard(self, armed):
        fp = self.fingerprint(armed)
        return f"""
 IF (SELECT count(*) FROM pg_proc WHERE pronamespace='frontend_admission'::regnamespace
      AND prosecdef AND provolatile='v' AND proowner='{self.owner}'::regrole
      AND proconfig=ARRAY['search_path=pg_catalog, frontend_admission']
      AND ((oid='frontend_admission.admit(uuid,text,text,text,bigint,text,text)'::regprocedure
            AND encode(sha256(convert_to(prosrc,'UTF8')),'hex')='{fp["admit"]}')
        OR (oid='frontend_admission.current_policy(text,text,text,text)'::regprocedure
            AND encode(sha256(convert_to(prosrc,'UTF8')),'hex')='{fp["current_policy"]}')))<>2
 OR NOT EXISTS (SELECT FROM frontend_admission.control WHERE singleton
       AND environment='{self.environment}' AND target_sha256='{self.target}'
       AND new_work AND recovery AND epoch>={self.epoch} AND (epoch-{self.epoch})%2=0)
 OR (SELECT count(*) FROM frontend_admission.producers WHERE enabled)<>1
 THEN RAISE EXCEPTION 'transfer guard refused'; END IF;"""

    def fence(self):
        # A transaction-scoped lock alone leaves a gap between polls. Require
        # the operator connection to own the separate bigint key on entry.
        return f"""
 IF NOT EXISTS (SELECT FROM pg_locks WHERE locktype='advisory'
     AND database=(SELECT oid FROM pg_database WHERE datname=current_database())
     AND pid=pg_backend_pid() AND classid=0 AND objid={NS} AND objsubid=1
     AND mode='ExclusiveLock' AND granted)
 THEN RAISE EXCEPTION 'operator lock required'; END IF;
 IF NOT pg_try_advisory_xact_lock({NS},0)
 THEN RAISE EXCEPTION 'transfer busy'; END IF;"""

    def begin(self):
        return f"""BEGIN;
SET LOCAL search_path=pg_catalog;
SET LOCAL statement_timeout='1500ms';
SET LOCAL lock_timeout='200ms';
SET LOCAL idle_in_transaction_session_timeout='2500ms';
SET LOCAL ROLE {self.owner};
"""

    def install(self, standby=None):
        extra = ""
        if standby is not None:
            p, s = standby
            require(re.fullmatch("[a-f0-9]{64}", p) and re.fullmatch("[a-f0-9]{40}", s))
            require(p not in (self.prior[0], self.incoming[0]) and int(p, 16) and int(s, 16))
            require(s not in (self.prior[1], self.incoming[1]) and int(s, 16))
            extra = f"""INSERT INTO frontend_admission.producers VALUES ('{p}','{s}',{self.role},false)
 ON CONFLICT (producer_sha256) DO NOTHING;
DO $standby$ BEGIN
 IF NOT EXISTS(SELECT FROM frontend_admission.producers WHERE NOT enabled AND
  producer_sha256='{p}' AND source_sha='{s}' AND database_role={self.role})
 THEN RAISE EXCEPTION 'standby mismatch'; END IF;
END $standby$;"""
        a, b = self.prior, self.incoming
        return (
            self.begin()
            + f"""
DO $check$ BEGIN
 {self.fence()}
 {self.guard(False)}
 IF (SELECT epoch FROM frontend_admission.control)<>{self.epoch}
 OR NOT EXISTS(SELECT FROM frontend_admission.producers WHERE enabled
   AND producer_sha256='{a[0]}' AND source_sha='{a[1]}' AND database_role={self.role})
 OR EXISTS(SELECT FROM frontend_admission.operations WHERE state<>'completed')
 OR EXISTS(SELECT FROM pg_stat_activity WHERE datname=current_database() AND usesysid={self.role})
 THEN RAISE EXCEPTION 'transfer busy or changed'; END IF;
END $check$;
INSERT INTO frontend_admission.producers VALUES ('{b[0]}','{b[1]}',{self.role},false)
 ON CONFLICT (producer_sha256) DO NOTHING;
{extra}
{self.routines(True)}
DO $check$ BEGIN
 {self.guard(True)}
 IF NOT EXISTS(SELECT FROM frontend_admission.producers WHERE NOT enabled
   AND producer_sha256='{b[0]}' AND source_sha='{b[1]}' AND database_role={self.role})
 THEN RAISE EXCEPTION 'incoming mismatch'; END IF;
END $check$;
COMMIT;"""
        )

    def demand(self):
        # An active policy lookup is the only demand signal. A lock is not
        # authority to register a new source or modify policy.
        return f"""SELECT coalesce(sum(DISTINCT objid::int),0) FROM pg_locks
 WHERE locktype='advisory' AND database=(SELECT oid FROM pg_database WHERE datname=current_database())
 AND classid={NS} AND objsubid=2 AND objid IN (1,2) AND mode='ShareLock' AND granted;"""

    def select(self, lane, finish=False):
        require(lane in (1, 2))
        p, s = (self.prior, self.incoming)[lane - 1]
        q, t = (self.incoming, self.prior)[lane - 1]
        restore = self.routines(False) if finish else ""
        return (
            self.begin()
            + f"""
DO $rotate$ DECLARE e bigint; BEGIN
 {self.fence()}
 {self.guard(True)}
 IF EXISTS(SELECT FROM frontend_admission.operations WHERE state<>'completed')
 OR EXISTS(SELECT FROM pg_locks WHERE locktype='advisory' AND granted AND classid={NS}
   AND objsubid=2 AND objid={3 - lane} AND database=(SELECT oid FROM pg_database WHERE datname=current_database()))
 THEN RAISE EXCEPTION 'transfer busy'; END IF;
 SELECT epoch INTO STRICT e FROM frontend_admission.control WHERE singleton FOR UPDATE NOWAIT;
 IF (SELECT count(*) FROM frontend_admission.producers WHERE database_role={self.role}
      AND ((producer_sha256='{self.prior[0]}' AND source_sha='{self.prior[1]}' AND enabled=((e-{self.epoch})%4=0))
        OR (producer_sha256='{self.incoming[0]}' AND source_sha='{self.incoming[1]}' AND enabled=((e-{self.epoch})%4=2))))<>2
 THEN RAISE EXCEPTION 'producer binding changed'; END IF;
 IF NOT EXISTS(SELECT FROM frontend_admission.producers WHERE enabled AND producer_sha256='{p}'
       AND source_sha='{s}' AND database_role={self.role}) THEN
   UPDATE frontend_admission.control SET new_work=false,recovery=false,epoch=e+1 WHERE singleton;
   UPDATE frontend_admission.producers SET enabled=false WHERE enabled AND producer_sha256='{q}'
      AND source_sha='{t}' AND database_role={self.role};
   IF NOT FOUND THEN RAISE EXCEPTION 'outgoing mismatch'; END IF;
   UPDATE frontend_admission.producers SET enabled=true WHERE NOT enabled AND producer_sha256='{p}'
      AND source_sha='{s}' AND database_role={self.role};
   IF NOT FOUND THEN RAISE EXCEPTION 'incoming mismatch'; END IF;
   UPDATE frontend_admission.control SET new_work=true,recovery=true,epoch=e+2 WHERE singleton;
 END IF;
END $rotate$;
{restore}
DO $check$ BEGIN
 {self.guard(not finish)}
END $check$;
COMMIT;"""
        )


class Arbiter:
    """Poll a local psql connection. One bounded transaction per change.

    Do not infer success from the transport status of a mutation. Every
    transaction is followed by an independent observation of the writer.
    """

    def __init__(self, transfer, command):
        import os
        import subprocess

        self.transfer = transfer
        # Docker can deliver stderr after a later stdout marker. Merge the
        # streams inside the container, before Docker multiplexes them.
        if os.path.basename(command[0]) == "docker":
            require(command[1] == "exec")
            index = next(i for i, arg in enumerate(command) if os.path.basename(arg) == "psql")
            command = [*command[:index], "/bin/sh", "-c", 'exec "$@" 2>&1', "transfer-psql", *command[index:]]
        self.process = subprocess.Popen(
            command, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, bufsize=0
        )
        self.events = []
        self.response_pending = False

    def close(self):
        if self.process.poll() is None:
            self.process.stdin.close()
            self.process.wait(timeout=4)
        self.process.stdout.close()

    def acquire(self):
        """Acquire once per operator session, including after reconnecting."""
        require(self.query(f"SELECT pg_try_advisory_lock({NS}::bigint);") == ["t"])

    def query(self, sql):
        import os
        import select
        import time

        deadline = time.monotonic() + 4
        # A lost reply leaves the commit outcome unknown. Never match a late
        # marker to the next command. Reconnect and read back the ledger.
        require(not self.response_pending and self.process.poll() is None)
        self.response_pending = True
        # Consume the complete result, including diagnostics from an aborted
        # transaction. COMMIT by itself does not establish success.
        command = ("\\set ON_ERROR_STOP off\n" + sql + "\n\\echo __transfer_end__\n").encode()
        require(self.process.stdin.write(command) == len(command))
        out = b""
        while not out.endswith(b"__transfer_end__\n"):
            left = deadline - time.monotonic()
            if left <= 0 or not select.select([self.process.stdout], [], [], left)[0]:
                raise TimeoutError("operator observation timed out")
            data = os.read(self.process.stdout.fileno(), 65536)
            require(data and len(out) < 65536)
            out += data
        lines = out.decode().splitlines()
        require(lines[-1] == "__transfer_end__")
        self.response_pending = False
        return lines[:-1]

    def state(self):
        lines = self.query(
            """SELECT epoch, new_work, recovery,
          (SELECT string_agg(producer_sha256,',') FROM frontend_admission.producers WHERE enabled),
          (SELECT count(*) FROM frontend_admission.operations WHERE state<>'completed')
          FROM frontend_admission.control WHERE singleton;"""
            + self.transfer.demand()
        )
        require(len(lines) == 2)
        epoch, work, recovery, producer, pending = lines[0].split("|")
        require(work == recovery == "t" and producer in (self.transfer.prior[0], self.transfer.incoming[0]))
        lane = 1 if producer == self.transfer.prior[0] else 2
        require(
            int(epoch) >= self.transfer.epoch and (int(epoch) - self.transfer.epoch) % 4 == (lane - 1) * 2
        )
        return lane, int(epoch), int(pending), int(lines[1])

    def verify(self, armed):
        result = self.query(
            self.transfer.begin()
            + "DO $verify$ BEGIN "
            + self.transfer.guard(armed)
            + " END $verify$; COMMIT;"
        )
        require(not result)

    def step(self, preferred=None, finish=False):
        lane, epoch, pending, demand = self.state()
        requested = 3 - lane if demand == 3 - lane else preferred
        if pending or demand == 3 or (demand and demand != requested) or (finish and requested != preferred):
            return False
        if not finish and requested in (None, lane):
            return False
        require(requested in (1, 2))
        output = self.query(self.transfer.select(requested, finish))
        errors = [line for line in output if "ERROR:" in line]
        if errors and "transfer busy" in errors[0]:
            require(self.state()[:2] == (lane, epoch))
            return False
        require(not output)
        current = self.state()
        require(current[:2] == (requested, epoch + (2 if requested != lane else 0)))
        self.events.append((requested, current[1], finish))
        return True


def routed_lane(previous, target, watermark, state, aliases):
    """Classify a fresh provider observation, including ambiguous POSTs.

    A pending job or any partial alias migration leaves the bridge running.
    Only an authoritative terminal job can end the overlap.
    """
    require(previous != target and type(watermark) is int and watermark >= 0)
    require(set(aliases) == {"lashher.com", "lash-her-frontend.vercel.app"})
    require(set(aliases.values()) <= {previous, target})
    selected = state["productionDeploymentId"]
    require(selected in (previous, target))
    job = state["aliasJob"]
    if not job or job["requestedAt"] <= watermark:
        return None
    require(job["type"] == "promote" and job["toDeploymentId"] == target)
    if set(aliases.values()) != {selected}:
        return None
    if job["jobStatus"] == "succeeded" and selected == target:
        return 2
    if job["jobStatus"] in ("failed", "skipped") and selected == previous:
        return 1
    return None
