import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { matchesStackId } from "../../ops/platform/ephemeral-staging/policy.mjs";
import { cleanExpiredStacks, inspectUnusedPrivateExpiry, probePrivateExpiry } from "../../ops/platform/ephemeral-staging/cloud.mjs";

const states = new Set(["pending","delete-requested","deleted","refused"]);
const bound = 16_384;

async function boundedBody(body) {
  const chunks=[];
  let size=0;
  for await (const chunk of body) {
    size+=chunk.length;
    if (size>bound) throw new Error("Private expiry carrier too large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks,size);
}

export function privateExpiryAws({ commands, s3, cloudFormation, sts, settings, scope }) {
  return async (service, operation, args=[], tolerate) => {
    const take = flag => {
      const index=args.indexOf(flag);
      return index===-1 ? undefined : args[index+1];
    };
    const stack=take("--stack-name");
    const expectedOwner=take("--expected-bucket-owner");
    const bucket=take("--bucket"), key=take("--key");
    try {
      switch (`${service}/${operation}`) {
        case "sts/get-caller-identity":
          return await sts(new commands.GetCallerIdentityCommand({}));
        case "cloudformation/list-stacks": {
          const token=args.indexOf("--next-token");
          const status=args.indexOf("--stack-status-filter");
          if (status===-1) throw new Error("Explicit expiry inventory statuses required");
          return await cloudFormation(new commands.ListStacksCommand({StackStatusFilter:args.slice(status+1,token===-1 ? undefined : token),
            NextToken:take("--next-token")}));
        }
        case "cloudformation/describe-stacks":
          return await cloudFormation(new commands.DescribeStacksCommand({StackName:stack}));
        case "cloudformation/describe-stack-events":
          return await cloudFormation(new commands.DescribeStackEventsCommand({StackName:stack}));
        case "cloudformation/get-template":
          return await cloudFormation(new commands.GetTemplateCommand({StackName:stack,TemplateStage:"Original"}));
        case "cloudformation/list-stack-resources": {
          const result = await cloudFormation(new commands.ListStackResourcesCommand({StackName:stack}));
          if (result.NextToken) throw new Error("Incomplete exact ephemeral inventory");
          return result;
        }
        case "cloudformation/delete-stack": {
          // The private worker must never send a provider-generated or unrelated token.
          const token = take("--client-request-token");
          if (args.length !== 4 || !matchesStackId(stack, settings, scope) || !scope.releaseId.endsWith("-1") ||
              token !== `private-expiry-${scope.releaseId}-${scope.launchNonce}`) {
            throw new Error("Exact private deletion identity required");
          }
          return await cloudFormation(new commands.DeleteStackCommand({StackName:stack,ClientRequestToken:token}));
        }
        case "s3api/get-object": {
          const result=await s3(new commands.GetObjectCommand({Bucket:bucket,Key:key,ExpectedBucketOwner:expectedOwner}));
          if (!Number.isSafeInteger(result.ContentLength) || result.ContentLength<1 || result.ContentLength>bound) {
            throw new Error("Private expiry object exceeds bounds");
          }
          const bytes=await boundedBody(result.Body);
          if (bytes.length!==result.ContentLength) throw new Error("Private expiry object was truncated");
          await writeFile(args.at(-1),bytes,{mode:0o600});
          return result;
        }
        case "s3api/list-objects-v2":
          return await s3(new commands.ListObjectsV2Command({Bucket:bucket,Prefix:take("--prefix"),
            MaxKeys:1,ExpectedBucketOwner:expectedOwner}));
        case "s3api/put-object": {
          const raw=readFileSync(take("--body"));
          if (raw.length<1 || raw.length>bound) throw new Error("Private expiry queue invalid");
          return await s3(new commands.PutObjectCommand({Bucket:bucket,Key:key,Body:raw,ExpectedBucketOwner:expectedOwner,
            ServerSideEncryption:"AES256",IfMatch:take("--if-match"),IfNoneMatch:take("--if-none-match")}));
        }
        default: throw new Error("Private expiry provider action refused");
      }
    } catch (error) {
      if (tolerate?.(`(${error?.name}) ${error?.message}`)) return null;
      throw new Error("Private expiry provider observation refused",{cause:error});
    }
  };
}

export async function runPrivateEc2Expiry({ aws, settings, scope, probe, launchBy, record }) {
  if (settings.region!=="us-east-1" || !/^[0-9]{12}$/u.test(settings.account ?? "") ||
      !/^lash-her-ephemeral-stage-[a-z0-9-]{6,38}$/u.test(settings.bucket ?? "") ||
      !/^p1-[1-9][0-9]{0,19}-1$/u.test(scope.releaseId ?? "") ||
      !/^(?!0{32}$)[a-f0-9]{32}$/u.test(scope.launchNonce ?? "") ||
      !Number.isFinite(Date.parse(launchBy))) throw new Error("Private expiry scope refused");
  const directory=await mkdtemp(join(tmpdir(),"private-ec2-expiry-"));
  try {
    if (probe) return await probePrivateExpiry({aws,settings,scope,directory,launchBy});
    const results=await cleanExpiredStacks({aws,settings,directory,privateScope:scope,record});
    if (results.some(result=>!states.has(result.state) || result.releaseId!==scope.releaseId || result.state==="refused")) {
      throw new Error("Private EC2 expiry held for reconciliation");
    }
    if (results.length===0 && await inspectUnusedPrivateExpiry({aws,settings,scope,launchBy,directory})) {
      return [{state:"unused-scope-closed",releaseId:scope.releaseId}];
    }
    return results;
  } finally { await rm(directory,{recursive:true,force:true}); }
}

export async function finishPrivateExpiry(result, scope, disable) {
  if (Array.isArray(result) && result.length === 1 && result[0].releaseId === scope.releaseId &&
      ["deleted", "unused-scope-closed"].includes(result[0].state)) {
    await disable("lash-her-ephemeral-private-expiry");
  }
  return result;
}

export async function handler(event) {
  const [s3,cloud,sts,events]=await Promise.all([import("@aws-sdk/client-s3"),import("@aws-sdk/client-cloudformation"),
    import("@aws-sdk/client-sts"),import("@aws-sdk/client-eventbridge")]);
  const region=process.env.AWS_REGION;
  const config={region,maxAttempts:2};
  const object=new s3.S3Client(config), formation=new cloud.CloudFormationClient(config), session=new sts.STSClient(config);
  const deletion=new cloud.CloudFormationClient({...config,maxAttempts:1});
  const send=(client,cmd)=>client.send(cmd,{abortSignal:AbortSignal.timeout(12_000)});
  const settings={region,account:process.env.OWNED_ACCOUNT,bucket:process.env.OWNED_BUCKET};
  const scope={releaseId:process.env.OWNED_RELEASE_ID,launchNonce:process.env.OWNED_LAUNCH_NONCE};
  const aws=privateExpiryAws({settings,scope,commands:{...s3,...cloud,...sts},s3:cmd=>send(object,cmd),
    cloudFormation:cmd=>send(cmd instanceof cloud.DeleteStackCommand ? deletion : formation,cmd),sts:cmd=>send(session,cmd)});
  try {
    const result=await runPrivateEc2Expiry({aws,settings,
      record: identifiers=>console.log(JSON.stringify({stage:"expiry-request",...identifiers})),
      scope,launchBy:process.env.OWNED_LAUNCH_BY,probe:event?.probeOnly===true});
    if (event?.probeOnly === true) return result;
    return await finishPrivateExpiry(result,scope,Name =>
      send(new events.EventBridgeClient(config),new events.DisableRuleCommand({Name})));
  } catch { throw new Error("Owned EC2 expiry requires reconciliation"); }
}
