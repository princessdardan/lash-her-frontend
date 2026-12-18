"""Check owned compatibility rounds supplied by the offline manifest verifier."""
import json
import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "ops" / "platform" / "host"))

from staging_rollback import runtime, verify_compatibility_rounds


def require_stopped_identities(rows):
    def identities(records):
        result = set()
        for row in records:
            service, identifier, reference = (row.get(name) for name in ("service", "containerId", "reference"))
            if not (isinstance(service, str) and service in runtime.SERVICES
                    and isinstance(identifier, str) and re.fullmatch(r"[a-f0-9]{64}", identifier)
                    and identifier != "0" * 64 and isinstance(reference, str) and reference):
                raise ValueError("Exact running and stopped container identities required")
            result.add((service, identifier, reference))
        if len(result) != len(runtime.SERVICES):
            raise ValueError("Unique stopped container identities required")
        return result

    for round_value in rows:
        tested = identities(round_value["runningImages"])
        observed = round_value["gracefulStop"].get("observedRunning")
        if observed is not None:
            running = identities(observed)
            if (not all(record.get("running") is True for record in observed)
                    or {(service, reference) for service, _, reference in tested}
                    != {(service, reference) for service, _, reference in running}
                    or {item for item in tested if item[0] != "gateway"} != {item for item in running if item[0] != "gateway"}):
                raise ValueError("The observed terminal set must preserve the tested images and other running identities")
        else:
            running = tested
        if running != identities(round_value["gracefulStop"]["processes"]):
            raise ValueError("The stopped identities must match the running set")


def main():
    limit = 6_000_000
    data = sys.stdin.buffer.read(limit + 1)
    if not data or len(data) > limit or len(sys.argv) != 1:
        raise ValueError("Bounded offline rollback evidence required")
    payload = json.loads(data)
    if set(payload) != {"current", "previous", "proof"}:
        raise ValueError("Exact offline rollback evidence required")
    verify_compatibility_rounds(payload["previous"], payload["proof"], payload["current"],
                                service_count=len(runtime.SERVICES))
    require_stopped_identities(payload["proof"]["rounds"])
    print("OFFLINE_COMPATIBILITY_ROUNDS_VERIFIED")


if __name__ == "__main__":
    try:
        main()
    except Exception:
        sys.exit("Offline compatibility evidence refused")
