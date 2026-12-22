import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { authenticate, ticket } from './evidence.mjs';
import { receive, ledger } from './receiver.cjs';

const c = JSON.parse(readFileSync(new URL('contract.json', import.meta.url)));
const rsa = generateKeyPairSync('rsa',{modulusLength:2048});
const keys = [{...rsa.publicKey.export({format:'jwk'}),kid:'fixture'}];
const issuer = generateKeyPairSync('ed25519');
const config = {gateway:'test',publicKey:issuer.publicKey,contracts:[c]};
const now = Math.floor(Date.now()/1000);
const enc = x => Buffer.from(JSON.stringify(x)).toString('base64url');
function fixture(lane,opts={}) {
  const pins={...c,slug:c.repository,source:'a'.repeat(40),head:'b'.repeat(40),
    ref:'refs/heads/codex/greenlight-trial-test',run:'123',lane,runner:'host-'+lane,
    binding:'c'.repeat(64),files:{adapter:'def'}};
  const sessionId=randomUUID();
  const data={kind:'no-target-fixture',source:pins.source,repository:c.repository,
    sha:pins.head,ref:pins.ref,run:pins.run,lane,runner:pins.runner,files:pins.files,
    ids:{sessionId,binding:pins.binding,checkRequestId:'check-'+sessionId,
      operationRequestId:c.prefix+sessionId+c.suffix}};
  const claims={iss:'https://token.actions.githubusercontent.com',
    aud:'urn:lash-her:greenlight:no-target:'+createHash('sha256').update(JSON.stringify(data)).digest('hex'),
    repository:c.repository,repository_id:c.rid,repository_owner_id:'8996309',actor_id:'8996309',
    workflow_ref:c.repository+'/.github/workflows/greenlight-isolated.yml@'+pins.ref,
    workflow_sha:pins.head,sha:pins.head,ref:pins.ref,run_id:pins.run,run_attempt:'1',
    event_name:'push',runner_environment:'github-hosted',repository_visibility:c.visibility,
    sub:'fixture',iat:now,nbf:now-5,exp:now+200,jti:randomUUID(),...opts};
  const body=enc({alg:'RS256',kid:'fixture'})+'.'+enc(claims);
  const jwt=body+'.'+sign('RSA-SHA256',Buffer.from(body),rsa.privateKey).toString('base64url');
  return {jwt,data,pins};
}
function lane(name) {
  const {jwt,data,pins}=fixture(name);
  const p=authenticate(jwt,data,pins,keys);
  const signed=ticket(p,config.gateway,c,issuer.privateKey);
  return (store,phase,override={},custom={})=>{
    const requestId=phase==='check'?p.checkRequestId:phase==='retry'?
      (c.name==='community'?'notify-'+p.sessionId+'-2':p.operationRequestId+'-retry'):p.operationRequestId;
    return receive({requestId,sessionId:p.sessionId,ticket:signed,region:'us-east-1',
      target:c.target,binding:p.binding,...override},{bedrockAgentCoreToolName:c.name+'___'+
      (phase==='check'?c.check:c.operation),bedrockAgentCoreTargetId:'t',
      bedrockAgentCoreMcpMessageId:requestId,bedrockAgentCoreGatewayId:config.gateway,
      bedrockAgentCoreAwsRequestId:randomUUID(),...custom},config,store).then(r=>r.status);
  };
}
function memory(rows=new Map()) {
  return {
    async create(key,state,owner) {
      if (rows.has(key)) return false;
      rows.set(key,{state,owner}); return true;
    },
    async transition(key,from,state,owner) {
      if (rows.get(key)?.state!==from || rows.get(key)?.owner!==owner) return false;
      rows.set(key,{state,owner}); return true;
    },
    async read(key) {return rows.get(key);},
  };
}
test('issuer claims, signature, binding, freshness and receiver provenance',()=>{
  for(const invalid of [{iss:'alien'},{aud:'other'},{exp:now-1},{nbf:now+60},{actor_id:'0'},
    {run_attempt:'2'},{repository_id:'0'},{workflow_sha:'f'.repeat(40)},{runner_environment:'self-hosted'}]) {
    const {jwt,data,pins}=fixture('alpha',invalid);
    assert.throws(()=>authenticate(jwt,data,pins,keys));
  }
  const {jwt,data,pins}=fixture('beta');
  const p=authenticate(jwt,data,pins,keys);
  assert.throws(()=>authenticate(jwt,{...data,ids:{...data.ids,binding:'d'.repeat(64)}},pins,keys));
  assert.throws(()=>authenticate(jwt.slice(0,jwt.lastIndexOf('.')+1)+'AAAA',data,pins,keys));
  assert.throws(()=>authenticate(jwt,data,pins,keys,now+210));
  assert.throws(()=>ticket({...p},config.gateway,c,issuer.privateKey));
  assert.throws(()=>ticket(p,config.gateway,c,issuer.privateKey,now+210));
});
test('gateway routing, ticket and request identity are bound before writing',async()=>{
  const a=lane('alpha'), s=memory();
  for(const extra of [{ticket:'bad'},{requestId:'wrong'},{target:'other'},{region:'x'},
    {binding:'e'.repeat(64)},{sessionId:'x'},{identity:true}])
    assert.equal(await a(s,'check',extra),'rejected');
  for(const custom of [{bedrockAgentCoreToolName:'other'},{bedrockAgentCoreGatewayId:'alien'},
    {bedrockAgentCoreMcpMessageId:'swapped'}])
    assert.equal(await a(s,'check',{},custom),'rejected');
  assert.equal(await a(s,'operation'),'rejected');
  assert.equal(await a(s,'check'),'checked');
  assert.equal(await a(s,'check'),'proof-replayed');
  assert.equal(await a(s,'retry'),'reconcile');
});
test('explicit refusal, independent consumers, restart and lost acknowledgement',async()=>{
  const a=lane('alpha'),b=lane('beta'),rows=new Map(), s=memory(rows);
  assert.equal(await a(s,'check'),'checked');
  assert.equal(await b(s,'check'),'checked');
  assert.equal(await a(s,'operation'),'synthetic-429');
  assert.equal(await a(s,'operation'),'proof-replayed');
  const results=await Promise.all([a(memory(rows),'retry'),b(memory(rows),'operation')]);
  assert.equal(results.filter(x=>x==='completed').length,1);
  assert.ok(results.every(x=>['completed','duplicate','reconcile'].includes(x)));
  assert.equal(await a(memory(rows),'retry'),'duplicate');
  assert.equal(await b(memory(rows),'operation'),'duplicate');
  assert.equal([...rows.values()].filter(x=>x.state==='completed').length,1);
});
test('a pending claim survives a crash and is never automatically reclaimed',async()=>{
  const b=lane('beta'), s=memory(), t=s.transition;
  await b(s,'check');
  s.transition=async (...args)=>{if(args[1]==='pending') throw Error('lost');return t(...args);};
  await assert.rejects(b(s,'operation'),/lost/);
  assert.equal(await b(s,'operation'),'reconcile');
});
test('storage errors propagate and never cause an unconditional fallback',async()=>{
  let calls=0;
  const store=ledger({async send(){calls++;throw Error('uncertain');}},
    {PutItemCommand:class {constructor(args){assert.equal(args.ConditionExpression,'attribute_not_exists(pk)');}}},'trial');
  await assert.rejects(store.create('test','pending','owner'),/uncertain/);
  assert.equal(calls,1);
});

test('missing discovery outputs use the pinned AWS target and schema drift fails closed', async()=>{
  const {mapTools}=await import('./mapping.mjs');
  const shape=(keys, required=keys)=>({type:'object',required,
    properties:Object.fromEntries(keys.map(k=>[k,{type:'string'}]))});
  const inputSchema=shape('binding region requestId sessionId target ticket'.split(' '));
  const outputSchema=shape('action awsRequest binding digest gateway region requestId sessionId status target targetId tool'.split(' '),['status']);
  const inlinePayload=[c.check,c.operation].map(name=>({name,inputSchema,outputSchema}));
  const pins={targetId:'one',gatewayArn:'gateway',lambdaArn:'worker'};
  const target={targetId:'one',gatewayArn:'gateway',status:'READY',name:c.name,
    targetConfiguration:{mcp:{lambda:{lambdaArn:'worker',toolSchema:{inlinePayload}}}}};
  const list=inlinePayload.map(t=>({name:c.name+'___'+t.name,inputSchema}));
  assert.equal(mapTools(c,pins,target,list)[1].outputSchema,outputSchema);
  assert.throws(()=>mapTools(c,pins,{...target,targetId:'another'},list));
  assert.throws(()=>mapTools(c,pins,target,[list[0],list[0]]));
  assert.throws(()=>mapTools(c,pins,target,[list[0],{...list[1],outputSchema:shape([])}]));
  assert.throws(()=>mapTools(c,pins,target,[list[0],{...list[1],inputSchema:shape(['binding'])}]));
});

test('restore comparison detects post-cutoff work, conflicts and uncertain operations', async()=>{
  const {compareRecovery}=await import('./recovery.mjs');
  const item=(k,state)=>({pk:'operation/'+k.repeat(64), owner:'f'.repeat(64),state});
  const a=item('a','completed'), b=item('b','pending'), tail=item('c','completed');
  const input={sourceId:'source',restoredId:'copy',writersFenced:true,complete:true,
    source:[a,b,tail],restored:[a,b]};
  assert.deepEqual(compareRecovery(input), {missing:[tail.pk],reconcile:[b.pk],completed:[a.pk],equivalent:false});
  assert.ok(compareRecovery({...input,source:[a],restored:[a]}).equivalent);
  for(const patch of [{complete:false},{writersFenced:false},{restoredId:'source'},
    {restored:[a,a]},{restored:[{...a,owner:'a'.repeat(64)}]},
    {restored:[{...b,state:'completed'}]},{restored:[item('d','pending')]},{source:[],restored:[]}])
    assert.throws(()=>compareRecovery({...input,...patch}));
});

test('the bounded receiver retry cannot repeat a completion',async()=>{
  const a=lane('alpha'), s=memory();
  assert.equal(await a(s,'check'),'checked');
  assert.equal(await a(s,'operation'),'synthetic-429');
  assert.equal(await a(s,'retry'),'completed');
  assert.equal(await a(s,'retry'),'duplicate');
});

test('a stale proof cannot be revived after recovery', async()=>{
  const {compareRecovery}=await import('./recovery.mjs');
  const row=state=>({pk:'proof/'+'a'.repeat(64),owner:'b'.repeat(64),state});
  const compare=(source,restored)=>compareRecovery({sourceId:'original',restoredId:'copy',
    writersFenced:true,complete:true,source:[row(source)],restored:[row(restored)]});
  assert.ok(compare('consumed','consumed').equivalent);
  for (const state of ['checked','throttled']) {
    assert.ok(!compare(state,state).equivalent);
    assert.deepEqual(compare('consumed',state).reconcile,[row(state).pk]);
    assert.throws(()=>compare(state,'consumed'));
  }
  assert.throws(()=>compare('completed','completed'));
});
