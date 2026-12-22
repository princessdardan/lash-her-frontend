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
python3 -B ops/greenlight/test_gateway.py
python3 ops/greenlight/test_policy.py
```

### Evidence boundary

1. A trusted operator checks the expected workflow, exact parent and trial commit, job and runner through the authenticated GitHub API. Match the downloaded archive digest and job receipt hash. Reproduce the fixture locally to pin its file hashes and binding. Load the repository identity and ID formats from `contract.json`. The trial workflow path and branch pattern are deliberately restricted.
2. Outside the producer job, open the encrypted assertion in memory. Call `authenticate(token, data, pins, await githubKeys())` in `evidence.mjs`. Supply the exact ordered JSON record signed into the audience. Pin source, head, ref, run, lane, runner, files and binding from the trusted checks and the contract fields with `slug` set to the repository. Never accept verification keys, expected values or issuer URLs from an artifact. Never log assertions or signatures.
3. Call `ticket` on the verified result with the exact gateway ID, reviewed contract and isolated operator signing key. The Lambda receives a short-lived signed synthetic ticket. The issuer token stays outside the gateway. GitHub identity proves the fixture origin only. A hosted receipt cannot establish a release signature or live ownership. Preserve the stable deletion token and recheck the signed release, inventory, expiry and ownership before any real cleanup.

### Receiver and mapping

`receiver.cjs` runs as a CommonJS inline Lambda with the runtime DynamoDB SDK. Its environment supplies `TABLE` and JSON `CONFIG` with the gateway ID, verifier public key and reviewed contracts. The role needs only GetItem and PutItem on one table with string partition key `pk`. Use a dedicated table with retention beyond the retry window. The original receiver trial deleted its table. The separate recovery drill retained an empty, protected ledger with no runtime grant or TTL.

The receiver checks the signed scope, tool and MCP message ID before consuming a proof. A conditional write admits one logical operation per repository, action, target, region and binding. Sessions, principals and runs share the key. A previous completion returns `duplicate`. Pending work or an uncertain write requires reconciliation. There is no automatic takeover. Alpha models a pre-acceptance refusal. A fresh ID can exercise one retry. Beta competes for the same claim. These are fixture behaviors only.

Use `mapTools` in `mapping.mjs` with independent gateway, target and Lambda pins, authenticated GetGatewayTarget metadata and MCP discovery. Both tested protocol versions omitted output schemas. Require the typed control-plane definition and reject input or output drift. `gateway.cedarschema` is the Greenlight toolkit projection of this repository's two deployed tools with trial-specific ARN names removed. `gateway.dwschema` describes AgentCore events. Regenerate schemas from a new gateway before another trial.

`monitor.dw` models a successful check and one fresh request after an explicit synthetic refusal. It cannot authenticate a ticket or serialize simultaneous sessions. Replays use a synthetic IAM principal, the application session as the modeled session, the gateway request ID as the event ID and a stable digest in place of the ticket. Never use a monitor verdict as proof of provider success.

### Live diagnostic limits

Keep enforcement disabled. The isolated IAM gateway evaluated the four rules together in [engine-level LOG_ONLY mode](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/policy-test-a-policy.html). Scope each resource to the exact test gateway. Keep the separate IAM attempt ceiling with the retry permit to stay within the [three-operator limit](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/policy-temporal.html). A partial rule set is unsafe.

Sign the policy-session header on every request. Use a new session after any policy change. The replay schema models `context.sessionId`, but the live condition produced a missing-attribute error. The diagnostic relies on gateway history isolation and compares `input.sessionId` as a separate application field. The caller must bind the two. A Lambda success and a logged policy decision are independent observations.

For each repository the six-call trial matched the check, other session, swapped binding and third attempt. The first operation and fresh retry received default denials. A separate frontend probe matched a prior request but failed to match even a response predicate scoped only to the gateway. Preserve the response conditions. Never authorize from request history alone.

For a repeat, retain independent control-plane pins for the IAM caller and rule IDs. Verify the gateway and engine ARNs and the target, tool, result and binding of each receipt. Collect one policy event per request from the isolated log group. Use `history_check.compare_history` with ordered calls (check, other, swap, refuse, retry, third), the policy records augmented with `requestId` (MCP ID), `awsRequest` (AWS request ID) and `actorHash` (SHA-256 of the principal entity ID), and the expected caller hash and rule IDs by underscore name. Any exception or returned phase is a failed comparison. The helper compares trusted inputs and does not authenticate log files.

### Read-only provider evidence

Before any cleanup, independently resolve the protected deployable revision, the exact qualification attempt, the sealed six-image signature against pinned trust material and the versioned launch marker. Join the marker to the queue, binding, complete stack ARN, ownership tags, inventory and expiry at execution time. A retained queue record for a deleted stack is historical evidence only. A signer job result alone leaves the package signature unverified.

### Protected ledger recovery

The three copies of `ledger.json` describe **one shared isolated table**. Do not deploy a table per repository. CloudFormation stack termination protection is a separate stack setting. Keep it enabled. The template retains replacements and deleted resources, uses KMS encryption, limits on-demand throughput and enables table deletion protection and seven-day point-in-time recovery. Retention and recovery can incur ongoing charges. No runtime is connected.

1. Fence all writers and retries. Verify the stack ID, table ARN and immutable table ID independently. Select a known cutoff and restore to a different, quarantined table. Verify the backup or point-in-time source and restore identity from AWS records.
2. Collect complete, strongly consistent paginated inventories while writers are fenced. Decode the string attributes `pk`, `owner` and `state`. Invoke `compareRecovery` in `recovery.mjs` with `sourceId`, `restoredId`, `source`, `restored` and verified flags `complete` and `writersFenced`. These flags are caller assertions. Without an authoritative source or independent post-cutoff journal, stop.
3. Investigate missing rows, stale proofs, conflicting owners and pending claims against independent provider records. Never replay a side effect or transfer a pending claim. Recover verified state with conditional writes, retire outstanding proofs and repeat the comparison. Test duplicate rejection on quarantined synthetic claims.
4. The drill found both deletion protection and point-in-time recovery disabled on the restored copies. Independently verify or reapply encryption, throughput limits, backups, access controls, alarms and deletion protection. Require a clean comparison, protected infrastructure, a reviewed single-writer cutover and a rollback plan before any use. The comparator never switches traffic or authorizes a request.
