import assert from "node:assert/strict";

const id = /^(?!0{64}$)[a-f0-9]{64}$/u;
const digest = /^sha256:(?!0{64}$)[a-f0-9]{64}$/u;
const serving = ["course-api","community-api","course-tls","community-tls"];
const component = {"course-api":"courseRuntime","community-api":"communityRuntime",
  "course-tls":"gateway","community-tls":"gateway","gateway":"gateway"};

function oneId(value) {
  const exact=value.trim();
  assert.match(exact,id);
  return exact;
}

function admitContainer({ execute, project, containerId, service, pin, closed }) {
  // Read JSON directly because Docker clients expose different field
  // capitalizations in their Go template contexts.
  const results=JSON.parse(execute("docker",["container","inspect",containerId]));
  assert.ok(Array.isArray(results) && results.length===1);
  const {Id,Image,ImageManifestDescriptor,State,Config,HostConfig}=results[0];
  assert.equal(Id,containerId);
  assert.equal(Image,pin.indexDigest);
  assert.equal(ImageManifestDescriptor?.digest,pin.manifestDigest);
  assert.equal(State?.Running,true);
  assert.ok(Number.isFinite(Date.parse(State.StartedAt)));
  assert.equal(Config?.Labels?.["com.docker.compose.project"],project);
  assert.equal(Config?.Labels?.["com.docker.compose.service"],service);
  if (closed) {
    const ports=HostConfig?.PortBindings;
    assert.ok(ports===null || (ports && Object.getPrototypeOf(ports)===Object.prototype &&
      Object.keys(ports).length===0),"Historical container exposes a host port");
  }
  return {id:Id,image:Image,platform:ImageManifestDescriptor.digest,startedAt:State.StartedAt};
}

function ready(execute, admitted, service) {
  const url = {
    "course-api":"http://172.29.20.10:4000/ready",
    "community-api":"http://172.29.30.10:4100/ready",
    gateway:"http://127.0.0.1:9100/health",
  }[service];
  assert.ok(url);
  execute("docker",["exec",admitted.id,"node","-e",
    `(async()=>{for(let i=0;i<12;i++){try{const r=await fetch(${JSON.stringify(url)},{signal:AbortSignal.timeout(1000)});if(r.ok){await r.body?.cancel();return}}catch{};await new Promise(r=>setTimeout(r,500))}process.exit(1)})()`],
    {timeout:22_000});
}

export function runPrivateEc2HostRollback({ scope, receipt, execute, current, historical, services, readFixture, now = Date.now }) {
  assert.equal(scope,`lash-ephemeral-${receipt.releaseId}`);
  assert.match(scope,/^lash-ephemeral-p1-[1-9][0-9]{0,19}-1$/u);
  assert.ok(serving.every(service=>services.includes(service)) && services.includes("gateway"));
  assert.ok([...Object.values(receipt.current),...Object.values(receipt.historical)].every(row=>
    [row.indexDigest,row.manifestDigest].every(value=>digest.test(value))));
  const admit = (lane,compose,service,closed) => admitContainer({execute,project:scope,
    containerId:oneId(compose("ps","--quiet","--no-trunc",service)),service,pin:receipt[lane][component[service]],closed});
  const stillFresh=()=>assert.ok(Date.parse(receipt.expiresAt)>now()+120_000,"Private EC2 rollback window expired");
  stillFresh();
  const before = Object.fromEntries(["gateway",...serving].map(service=>[service,admit("current",current,service,false)]));
  const marker=readFixture();
  assert.match(marker,digest);
  let priorGateway;
  try {
    current("stop","--timeout","20",...services);
    stillFresh();
    historical("up","--pull","never","--no-deps","--force-recreate","--wait","--wait-timeout","100",...serving);
    const previous = Object.fromEntries(serving.map(service=>[service,admit("historical",historical,service,true)]));
    // Compose run leaves published ports closed unless explicitly opted in.
    priorGateway=oneId(historical("run","--detach","--no-deps","--pull","never","--name",scope+"-historical-gateway","gateway"));
    previous.gateway=admitContainer({execute,project:scope,containerId:priorGateway,service:"gateway",
      pin:receipt.historical.gateway,closed:true});
    ready(execute,previous["course-api"],"course-api");
    ready(execute,previous["community-api"],"community-api");
    ready(execute,previous.gateway,"gateway");
    assert.equal(readFixture(),marker);
    execute("docker",["stop","--time","20",priorGateway]);
    priorGateway=undefined;
    historical("stop","--timeout","20",...serving);
    stillFresh();
    current("up","--pull","never","--no-deps","--force-recreate","--wait","--wait-timeout","120",...services);
    const restored=Object.fromEntries(["gateway",...serving].map(service=>[service,admit("current",current,service,false)]));
    assert.ok(Object.entries(restored).every(([service,row])=>row.id!==before[service].id && row.id!==previous[service].id));
    ready(execute,restored["course-api"],"course-api");
    ready(execute,restored["community-api"],"community-api");
    assert.equal(readFixture(),marker);
    stillFresh();
    return { version:1, state:"private-ec2-forward-historical-restore-passed", fixtureSha256:marker,
      before, historical:previous, restored, historicalIngress:"closed" };
  } catch (error) {
    if (priorGateway !== undefined) {
      admitContainer({execute,project:scope,containerId:priorGateway,service:"gateway",pin:receipt.historical.gateway,closed:true});
      execute("docker",["stop","--time","20",priorGateway]);
    }
    throw error;
  }
}


const workers = {"course-publisher":"courseRuntime","course-snapshot":"courseRuntime","course-media":"courseRuntime",
  "course-export-cleanup":"courseRuntime","community-worker":"communityRuntime"};

export function observePrivateEc2Workers({ project, images, compose, execute }) {
  return Object.fromEntries(Object.entries(workers).map(([service,key])=>[service,admitContainer({ execute, project,
    containerId:oneId(compose("ps","--quiet","--no-trunc",service)),service,pin:images[key],closed:true })]));
}

export function privateEc2WorkerRestart(before, after) {
  assert.deepEqual(Object.keys(before).sort(),Object.keys(workers).sort());
  assert.deepEqual(Object.keys(after).sort(),Object.keys(workers).sort());
  const observations=[...Object.values(before),...Object.values(after)];
  assert.ok(observations.every(row=>id.test(row.id ?? "") && digest.test(row.image ?? "") && digest.test(row.platform ?? "")) &&
    new Set(observations.map(row=>row.id)).size === observations.length,"Unique owned worker starts required");
  for (const [service,prior] of Object.entries(before)) {
    const current=after[service];
    assert.ok(current.id!==prior.id && current.image===prior.image && current.platform===prior.platform &&
      Date.parse(current.startedAt)>Date.parse(prior.startedAt),"Exact owned worker restart required");
  }
  return {state:"private-ec2-worker-restart-verified",before,after};
}
