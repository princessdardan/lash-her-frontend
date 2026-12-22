# Greenlight No Target policy tests

This proposal models `CheckExpiredLaunch` followed by `RemoveExpiredLaunch` for `ephemeral-staging`. It is independent of production, CI, IAM and the CLI/MCP configuration. No enforcement is enabled.

From the repository root, put Dogwood CLI 1.1.0 on PATH and run `python3 ops/greenlight/test_policy.py`. The tests use only the standard library, temporary synthetic traces and the local Dogwood executable. They validate the draft against the schema, then check every decision and reject evaluation errors. No AWS account is needed.

## Evidence rules

- A trusted adapter must provide the caller, workspace, session, request ID and canonical operation binding. The draft rejects empty strings and checks equality. The adapter must also reject malformed or whitespace-only identifiers and independently compute all evidence flags.
- Inspection and operation requests must use distinct IDs. Count occurrences in the caller's visible 24-hour history, including the current request. A successful response must follow the most recent matching inspection and be at most ten minutes old. A pending check supersedes an older success.
- Reused check IDs or multiple responses make evidence ambiguous, including an earlier success followed by a refusal. Require a fresh inspection with a new ID. A second operation attempt for the same binding is blocked for 24 hours, including after a denied attempt.
- History can be incomplete or expire. A real executor must provide durable deduplication, verify current state at execution and prevent forged responses. Other actions have no permit.

The [Greenlight analyzer](https://docs.aws.amazon.com/greenlight/latest/userguide/limitations.html) assumes unique request/session pairs and a single outcome per request under AgentCore semantics. Keep malformed histories in the offline regressions. The managed rerun proved the ambiguous-request denial separately after the full-policy query timed out. Review that limitation and validate the real adapter before any enforcement decision.
