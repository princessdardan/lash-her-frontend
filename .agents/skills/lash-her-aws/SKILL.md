---
name: lash-her-aws
description: Verify Lash Her AWS access and recover from CLI, Codex MCP, session or role errors before AWS operations in this checkout. Skip for ordinary application tests and local-only work.
---

# Lash Her AWS access

For credentials or secrets, load `aws-secrets-manager` first. Use the relevant AWS Toolkit skill via `retrieve_skill` or the installed skill if MCP is unavailable. Resolve secrets only at runtime with `asm-exec` and `{{resolve:secretsmanager:secret-id:SecretString:json-key}}`. Never retrieve secret values directly, contact the agent daemon, dump configuration or print credentials.

## Preflight

The managed MCP runtime uses Oregon (`us-west-2`). The proxy sets `AWS_REGION=us-east-1` for AWS operations. Pass `region_name="us-east-1"` explicitly to regional clients. Keep the target region and deployment role fixed during recovery.

- In a new trusted checkout, run `npm run aws:setup` once for project-local MCP settings. Requires Python 3.11+, AWS CLI v2 with login support, uvx and Codex CLI on PATH. Preserve existing settings on conflict. Reopen the checkout in Codex after setup.
- Run `npm run aws:doctor` at the start of live AWS work or after an access failure. It checks a fresh Codex process. For the active session, confirm that the AWS tools are available and verify STS GetCallerIdentity through the transport you will use. Expect account `691588646557`, assumed role `LashHerDeploymentRole` and region `us-east-1`. Stop on an unexpected identity.
- Prefer AWS MCP. If it is unavailable, use the verified AWS CLI with explicit `--profile lash-her-deploy --region us-east-1`. Never silently switch to the default, source profile or a broader role. A successful identity check confers no additional permissions.

## Recovery

- A sandbox, DNS, endpoint or cache-access error calls for approved access to rerun the same scoped check. Do not renew credentials on that evidence alone.
- For an expired source session, request confirmation before running `aws login --profile "Dardan (Lash Her)" --region us-east-1` in the local shell. Recheck both paths after browser sign-in. Keep the deployment profile as an assumed role.
- For failed reads, retry only transient internal errors, throttling or timeouts. Use at most three total attempts with one and two seconds of backoff. Check MCP tool errors, returned status and successful API calls. Never retry authorization failures or automatically replay a mutation through either transport. For an uncertain write, inspect current state and request identifiers before deciding how to recover.
- For AccessDenied, record the action, region and expected role. Consult the operation's runbook. Do not expand IAM, change production or billing, or use a different identity to bypass a denial.

For new staging and qualification use the frontend repository's `API-INTEGRATION-EXECUTION.md`, `docs/api-integration/ephemeral-staging.md` and `docs/api-integration/private-release-qualification.md`. Preserve existing Lightsail and shared infrastructure. Use reviewed CloudFormation and scoped CI identities for temporary EC2. A passing diagnostic never authorizes deployment, deletion or changes to access.
