# Greenlight No Target policy tests

This proposal models `CheckExpiredLaunch` followed by `RemoveExpiredLaunch` for `ephemeral-staging`. It is independent of production, CI, IAM and the CLI/MCP configuration. No enforcement is enabled.

From the repository root, put Node.js 24 and Dogwood CLI 1.1.0 on PATH and run `python3 ops/greenlight/test_policy.py`. The adapter test executes the repository's actual request path against local provider fixtures, then replays its generated identifiers through Dogwood. No AWS account or GitHub access is needed.

## Adapter boundary

The expiry worker uses the exact stack ARN, launch plan and cleanup mode for its binding. Each validated deletion emits correlation metadata. The private SDK adapter checks the deletion token against the launch and uses a single SDK attempt. A later sweep rechecks ownership, inventory and status with fresh IDs and the same provider token. This permits reconciliation after a lost response. The legacy CLI path also uses a stable token. A launch marker and stack ownership proof alone cannot attest the upstream release signature. The signed-release flag in offline replay is synthetic.

A fresh UUID identifies the invocation. Phase prefixes distinguish check and operation requests. The binding identifies the logical work across invocations. These IDs support correlation only. No Greenlight target is connected. Local replay uses synthetic evidence flags and a fixture principal and workspace. It cannot prove live identity, global uniqueness or durable exactly-once execution.

## Evidence rules

- A trusted adapter must provide the caller, workspace, session, request ID and canonical operation binding. The draft rejects empty strings and checks equality. The adapter must also reject malformed or whitespace-only identifiers and independently compute all evidence flags.
- Inspection and operation requests must use distinct IDs. Count occurrences in the caller's visible 24-hour history, including the current request. A successful response must follow the most recent matching inspection and be at most ten minutes old. A pending check supersedes an older success.
- Reused check IDs or multiple responses make evidence ambiguous, including an earlier success followed by a refusal. Require a fresh inspection with a new ID. A second operation attempt for the same binding is blocked for 24 hours, including after a denied attempt.
- History can be incomplete or expire. A real executor must provide durable deduplication, verify current state at execution and prevent forged responses. Other actions have no permit.

The [Greenlight analyzer](https://docs.aws.amazon.com/greenlight/latest/userguide/limitations.html) assumes unique request/session pairs and a single outcome per request under AgentCore semantics. Keep malformed histories in the offline regressions. The managed rerun proved the ambiguous-request denial separately after the full-policy query timed out. Review that limitation and verify the authenticated event source before any enforcement decision.

## Isolated AgentCore receiver

Enforcement stays disabled. This synthetic receiver has no provider action, application hook, scheduled job or persistent AWS deployment. The original No Target draft and its 24-hour attempt rule are unchanged. The gateway monitor is a separate diagnostic for the trial's status protocol.

Run from the repository root with Node 24 and Dogwood 1.1.0.

```sh
node --test ops/greenlight/receiver.test.mjs
python3 ops/greenlight/test_gateway.py
python3 ops/greenlight/test_policy.py
```

### Evidence boundary

1. A trusted operator checks the expected workflow, exact parent and trial commit, job and runner through the authenticated GitHub API. Match the downloaded archive digest and job receipt hash. Reproduce the fixture locally to pin its file hashes and binding. Load the repository identity and ID formats from `contract.json`. The trial workflow path and branch pattern are deliberately restricted.
2. Outside the producer job, open the encrypted assertion in memory. Call `authenticate(token, data, pins, await githubKeys())` in `evidence.mjs`. Supply the exact ordered JSON record signed into the audience. Pin source, head, ref, run, lane, runner, files and binding from the trusted checks and the contract fields with `slug` set to the repository. Never accept verification keys, expected values or issuer URLs from an artifact. Never log assertions or signatures.
3. Call `ticket` on the verified result with the exact gateway ID, reviewed contract and isolated operator signing key. The Lambda receives a short-lived signed synthetic ticket. The issuer token stays outside the gateway. GitHub identity proves the fixture origin only. A hosted receipt cannot establish a release signature or live ownership. Preserve the stable deletion token and recheck the signed release, inventory, expiry and ownership before any real cleanup.

### Receiver and mapping

`receiver.cjs` runs as a CommonJS inline Lambda with the runtime DynamoDB SDK. Its environment supplies `TABLE` and JSON `CONFIG` with the gateway ID, verifier public key and reviewed contracts. The role needs only GetItem and PutItem on one table with string partition key `pk`. Use a dedicated table with retention beyond the retry window. The trial had no TTL and deleted the entire table during teardown.

The receiver checks the signed scope, tool and MCP message ID before consuming a proof. A conditional write admits one logical operation per repository, action, target, region and binding. Sessions, principals and runs share the key. A previous completion returns `duplicate`. Pending work or an uncertain write requires reconciliation. There is no automatic takeover. Alpha models a pre-acceptance refusal. A fresh ID can exercise one retry. Beta competes for the same claim. These are fixture behaviors only.

Use `mapTools` in `mapping.mjs` with independent gateway, target and Lambda pins, authenticated GetGatewayTarget metadata and MCP discovery. Both tested protocol versions omitted output schemas. Require the typed control-plane definition and reject input or output drift. `gateway.cedarschema` is the Greenlight toolkit projection of this repository's two deployed tools with trial-specific ARN names removed. `gateway.dwschema` describes AgentCore events. Regenerate schemas from a new gateway before another trial.

`monitor.dw` models a successful check and one fresh request after an explicit synthetic refusal. It cannot authenticate a ticket or serialize simultaneous sessions. Replays use a synthetic IAM principal, the application session as the modeled session, the gateway request ID as the event ID and a stable digest in place of the ticket. No live policy-engine history was collected. Never use a monitor verdict as proof of provider success.
