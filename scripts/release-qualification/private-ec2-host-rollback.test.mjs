import assert from "node:assert/strict";
import test from "node:test";
import { runPrivateEc2HostRollback } from "./private-ec2-host-rollback.mjs";

const services=["course-api","community-api","course-tls","community-tls","gateway","synthetic-worker"];
const role={"course-api":"courseRuntime","community-api":"communityRuntime","course-tls":"gateway","community-tls":"gateway",gateway:"gateway"};
const scopes={"course-api":"4","community-api":"5","course-tls":"6","community-tls":"7","gateway":"8"};

test("rollback preserves the fixture across exact image cohorts, waits for real binds, and leaves historical gateway closed",()=>{
  const scope="lash-ephemeral-p1-123-1";
  const pins=(index,manifest)=>Object.fromEntries(Object.values(role).map(component=>[component,{
    indexDigest:"sha256:"+index.repeat(64),manifestDigest:"sha256:"+manifest.repeat(64),
  }]));
  const receipt={releaseId:"p1-123-1",expiresAt:new Date(Date.now()+300_000).toISOString(),
    current:pins("1","2"),historical:pins("9","a")};
  const records=new Map(), operations=[];
  let restored=false, observations=0;
  function composition(lane) {
    return (...args)=>{
      operations.push([lane,...args]);
      if (args[0]==="ps") {
        const service=args.at(-1);
        const id=scopes[service]+(lane==="historical"?"b":restored?"c":"d").repeat(63);
        records.set(id,{lane,service});
        return id;
      }
      if (args[0]==="run") {
        assert.equal(lane,"historical");
        assert.ok(!args.includes("--service-ports") && !args.includes("--publish"));
        records.set("e".repeat(64),{lane,service:"gateway"});
        return "e".repeat(64);
      }
      if (args[0]==="up" && lane==="current") restored=true;
      return "";
    };
  }
  const execute=(prog,args)=>{
    assert.equal(prog,"docker");
    operations.push([...args]);
    if (args[0]!=="container") return "";
    const id=args.at(-1);
    const {lane,service}=records.get(id), pin=receipt[lane][role[service]];
    return [id,pin.indexDigest,pin.manifestDigest,"true","2030-01-01T00:00:00Z",scope,service,"null"].join("|");
  };
  const proof=runPrivateEc2HostRollback({scope,receipt,execute,current:composition("current"),historical:composition("historical"),
    services,readFixture:()=>{observations++; return "sha256:"+"f".repeat(64);}});
  assert.equal(proof.historicalIngress,"closed");
  assert.equal(observations,3);
  assert.ok(operations.some(row=>row[0]==="exec" && row.at(-1).includes("172.29.20.10:4000/ready")));
  assert.ok(operations.some(row=>row[0]==="exec" && row.at(-1).includes("172.29.30.10:4100/ready")));
  assert.ok(operations.some(row=>row[0]==="exec" && row.at(-1).includes("127.0.0.1:9100/health") &&
    row.at(-1).includes("i<12")));
  assert.ok(operations.some(row=>row[0]==="stop" && row.at(-1)===proof.historical.gateway.id));
});
