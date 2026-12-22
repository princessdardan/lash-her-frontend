// Trusted operator process only. Never run in the job producing the evidence.
import assert from 'node:assert/strict';
import { createHash, createPublicKey, verify, sign } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

const issuer = 'https://token.actions.githubusercontent.com';
const sha = input => createHash('sha256').update(input).digest('hex');
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const verified = new WeakSet();
function requireMatch(condition) {
  // Never put a JWT, payload, signature or key in an assertion message.
  if (!condition) throw new Error('Unverified GitHub evidence');
}

export async function githubKeys() {
  const response = await fetch(issuer + '/.well-known/jwks', {
    redirect: 'error', signal: AbortSignal.timeout(10000),
  });
  requireMatch(response.ok);
  return (await response.json()).keys;
}

// pins come from the trusted checkout, read-only GitHub API and local fixture replay.
// keys must come from githubKeys(), never from a token or artifact.
export function authenticate(token, data, pins, keys, now = Math.floor(Date.now() / 1000)) {
  requireMatch(typeof token === 'string' && token.length <= 16384 &&
    /^[\w-]+\.[\w-]+\.[\w-]+$/.test(token));
  const [header, payload, signature] = token.split('.');
  const decode = s => {
    try { return JSON.parse(Buffer.from(s, 'base64url')); }
    catch { throw new Error('Invalid evidence encoding'); }
  };
  const h = decode(header);
  requireMatch(h?.alg === 'RS256' && typeof h.kid === 'string' && !h.crit && !h.jwk && !h.jku);
  const matches = keys.filter(k => k.kid === h.kid && k.kty === 'RSA' &&
    (!k.use || k.use === 'sig') && (!k.alg || k.alg === 'RS256'));
  requireMatch(matches.length === 1 && verify('RSA-SHA256', Buffer.from(header + '.' + payload),
    createPublicKey({key:matches[0], format:'jwk'}), Buffer.from(signature, 'base64url')));
  const c = decode(payload);
  const {slug, rid, source, head, ref, run, lane, runner, binding, files, prefix, suffix, visibility} = pins;
  const session = data?.ids?.sessionId;
  requireMatch(typeof session === 'string' && uuid.test(session) && /^[a-f0-9]{64}$/.test(binding) &&
    /^[a-f0-9]{40}$/.test(source) && /^[a-f0-9]{40}$/.test(head) &&
    /^refs\/heads\/codex\/greenlight-trial-[a-z0-9-]+$/.test(ref) &&
    ['alpha','beta'].includes(lane) && /^\d+$/.test(run) && /^\d+$/.test(rid));
  requireMatch(isDeepStrictEqual(data, {kind:'no-target-fixture', source, repository:slug,
    sha:head, ref, run, lane, runner, files, ids:{sessionId:session, binding,
      checkRequestId:'check-' + session, operationRequestId:prefix + session + suffix}}));
  const digest = sha(JSON.stringify(data));
  const expected = {iss:issuer, aud:'urn:lash-her:greenlight:no-target:' + digest,
    repository:slug, repository_id:rid, repository_owner_id:'8996309', actor_id:'8996309',
    workflow_ref:slug + '/.github/workflows/greenlight-isolated.yml@' + ref,
    workflow_sha:head, sha:head, ref, run_id:run, run_attempt:'1', event_name:'push',
    runner_environment:'github-hosted', repository_visibility:visibility};
  for (const [k,v] of Object.entries(expected)) requireMatch(typeof v === 'string' && c[k] === v);
  requireMatch([now,c.nbf,c.iat,c.exp].every(Number.isSafeInteger) && c.nbf <= now &&
    c.iat <= now + 15 && c.iat >= now - 300 && c.exp > now && c.exp > c.iat &&
    c.exp - c.iat <= 900 && typeof c.jti === 'string' && c.jti.length > 0 &&
    typeof c.sub === 'string' && c.sub.length > 0);
  const evidence = Object.freeze({digest, tokenId:sha(c.jti), issuer, subject:sha(c.sub),
    repository:slug, source, head, run, lane, ...data.ids, issued:c.iat, expires:c.exp});
  verified.add(evidence);
  return evidence;
}

// Signed for this isolated synthetic gateway only. The gateway receives no GitHub bearer.
export function ticket(evidence, gateway, contract, privateKey, now = Math.floor(Date.now()/1000)) {
  assert(verified.has(evidence) && evidence.repository === contract.repository &&
    Number.isSafeInteger(now) && now >= evidence.issued - 15 && now < evidence.expires);
  const message = Buffer.from(JSON.stringify({version:'synthetic-v1', gateway,
    check:contract.check, operation:contract.operation, ...evidence})).toString('base64url');
  return message + '.' + sign(null, Buffer.from(message), privateKey).toString('base64url');
}
