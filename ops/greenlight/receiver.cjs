'use strict';
// Isolated Lambda target. There is deliberately no provider client or effect callback.
// eslint-disable-next-line @typescript-eslint/no-require-imports -- CloudFormation inline Node handlers are CommonJS.
const { verify, createHash } = require('node:crypto');
const sha = x => createHash('sha256').update(x).digest('hex');

function ledger(client, commands, TableName) {
  const key = id => ({pk:{S:id}});
  const item = (id, state, owner) => ({...key(id), state:{S:state}, owner:{S:owner}});
  async function change(input) {
    try { await client.send(new commands.PutItemCommand({TableName, ...input})); return true; }
    catch (e) {
      if (e.name === 'ConditionalCheckFailedException') return false;
      throw e; // An uncertain write must not trigger another attempt.
    }
  }
  return {
    create: (id, state, owner) => change({Item:item(id,state,owner),
      ConditionExpression:'attribute_not_exists(pk)'}),
    transition: (id, from, to, owner) => change({Item:item(id,to,owner),
      ConditionExpression:'#s = :from AND #o = :owner',
      ExpressionAttributeNames:{'#s':'state','#o':'owner'},
      ExpressionAttributeValues:{':from':{S:from},':owner':{S:owner}}}),
    async read(id) {
      const r = await client.send(new commands.GetItemCommand({TableName, Key:key(id), ConsistentRead:true}));
      return r.Item && {state:r.Item.state.S, owner:r.Item.owner.S};
    },
  };
}

function proof(ticket, config) {
  if (typeof ticket !== 'string' || ticket.length > 4096 || !/^[\w-]+\.[\w-]+$/.test(ticket)) return;
  const [body,sig] = ticket.split('.');
  if (!verify(null, Buffer.from(body), config.publicKey, Buffer.from(sig,'base64url'))) return;
  const p = JSON.parse(Buffer.from(body,'base64url'));
  const now = Math.floor(Date.now()/1000);
  if (p.version !== 'synthetic-v1' || p.gateway !== config.gateway ||
      p.issuer !== 'https://token.actions.githubusercontent.com' ||
      !Number.isSafeInteger(p.expires) || !Number.isSafeInteger(p.issued) ||
      p.expires <= now || p.issued > now + 15 || p.expires - p.issued > 900 ||
      !/^[a-f0-9]{64}$/.test(p.binding) || !/^[a-f0-9]{64}$/.test(p.tokenId)) return;
  return p;
}

async function receive(event, meta, config, store) {
  const tool = meta.bedrockAgentCoreToolName;
  const p = proof(event.ticket, config);
  const c = config.contracts.find(row => row.repository === p?.repository);
  const rejected = {status:'rejected'};
  if (!c || p.check !== c.check || p.operation !== c.operation ||
      meta.bedrockAgentCoreGatewayId !== config.gateway ||
      typeof meta.bedrockAgentCoreTargetId !== 'string' || !meta.bedrockAgentCoreTargetId ||
      !meta.bedrockAgentCoreAwsRequestId || event.requestId !== meta.bedrockAgentCoreMcpMessageId ||
      event.binding !== p.binding || event.sessionId !== p.sessionId ||
      event.region !== 'us-east-1' || event.target !== c.target ||
      Object.keys(event).sort().join(',') !== 'binding,region,requestId,sessionId,target,ticket') return rejected;
  const action = tool === c.name + '___' + c.check ? c.check :
    tool === c.name + '___' + c.operation ? c.operation : null;
  if (!action) return rejected;
  const trace = {tool, action, gateway:config.gateway, targetId:meta.bedrockAgentCoreTargetId,
    awsRequest:meta.bedrockAgentCoreAwsRequestId, requestId:event.requestId,
    sessionId:p.sessionId, binding:p.binding, digest:p.digest, target:c.target, region:event.region};
  const result = status => ({...trace,status});
  const check = 'proof/' + p.tokenId;
  // Namespace and binding are independent of caller, attempt, principal, run and session.
  const operation = 'operation/' + sha(JSON.stringify([c.repository, c.operation, c.target, event.region, p.binding]));
  if (action === c.check) {
    if (event.requestId !== p.checkRequestId) return rejected;
    return result(await store.create(check,'checked',p.digest) ? 'checked' : 'proof-replayed');
  }
  const retry = c.name === 'community' ? 'notify-' + p.sessionId + '-2' : p.operationRequestId + '-retry';
  const first = event.requestId === p.operationRequestId;
  if (!first && event.requestId !== retry) return rejected;
  const prior = await store.read(check);
  if (!prior || prior.owner !== p.digest) return rejected;
  const existing = await store.read(operation);
  if (existing) return result(existing.state === 'completed' ? 'duplicate' : 'reconcile');
  // Alpha models an explicit refusal BEFORE accepting work. No automatic provider retries.
  if (p.lane === 'alpha' && first) {
    return result(await store.transition(check,'checked','throttled',p.digest)
      ? 'synthetic-429' : 'proof-replayed');
  }
  if ((p.lane === 'alpha') !== !first) return rejected;
  if (!await store.transition(check,first ? 'checked' : 'throttled','consumed',p.digest))
    return result('reconcile');
  if (!await store.create(operation,'pending',p.digest)) {
    return result((await store.read(operation))?.state === 'completed' ? 'duplicate' : 'reconcile');
  }
  // This transition is the complete synthetic effect. Never take over pending work.
  if (!await store.transition(operation,'pending','completed',p.digest)) return result('reconcile');
  return result('completed');
}

exports.receive = receive;
exports.ledger = ledger;
let store;
exports.handler = async (event, context) => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports -- Resolve the Lambda runtime SDK only inside the handler.
  const sdk = require('@aws-sdk/client-dynamodb');
  store ??= ledger(new sdk.DynamoDBClient({maxAttempts:1}), sdk, process.env.TABLE);
  const config = JSON.parse(process.env.CONFIG);
  return receive(event, context.clientContext?.custom ?? {}, config, store);
};
