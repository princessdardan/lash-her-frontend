import assert from "node:assert/strict";
import { isReleaseId, resourceTypes } from "./policy.mjs";

const fields = ["FoundationBucket","LaunchReleaseId","ToolchainSha256","ToolchainVersion","LaunchNonce","CandidateSha256"];
export const privateEc2ResourceTypes = Object.freeze({...resourceTypes, HostInterface:"AWS::EC2::NetworkInterface"});

// The native baked-AMI stack keeps its existing template and entry point.
// This variant installs the reviewed per-release toolchain on an official AMI.
export function privateEc2Template(base, installer) {
  assert.equal(typeof installer,"string");
  assert.ok(installer.length>0 && installer.length<12_000);
  const copy=structuredClone(base);
  assert.ok(!fields.some(field=>Object.hasOwn(copy.Parameters,field)));
  // Vercel's dynamic egress reaches only the new stack's HTTPS gateway.
  // The signed gateway enforces the per-launch CA and workload identity.
  const firewall=copy.Resources.Firewall.Properties;
  assert.deepEqual(firewall.VpcId,{Ref:"Network"});
  assert.deepEqual(firewall.SecurityGroupIngress,[{IpProtocol:"tcp",FromPort:443,ToPort:443,CidrIp:"0.0.0.0/0"}]);
  assert.deepEqual(firewall.SecurityGroupEgress,[{IpProtocol:"tcp",FromPort:443,ToPort:443,CidrIp:"0.0.0.0/0"}]);
  assert.equal(copy.Resources.Network.Type,"AWS::EC2::VPC");
  assert.equal(copy.Resources.Subnet.Properties.MapPublicIpOnLaunch,false);
  assert.deepEqual(copy.Resources.Subnet.Properties.VpcId,{Ref:"Network"});
  const host=copy.Resources.Host;
  assert.equal(host.Type,"AWS::EC2::Instance");
  const userData=host.Properties.UserData["Fn::Base64"];
  assert.match(userData["Fn::Sub"],/^#!\/bin\/bash\nset -eu\n/u);
  assert.ok(userData["Fn::Sub"].endsWith("systemctl enable --now lash-her-expiry.timer\n"));
  copy.Description="Synthetic Lash Her staging stack with a checksum-pinned per-release toolchain on Amazon Linux 2023.";
  copy.Parameters.FoundationBucket={Type:"String",AllowedPattern:"lash-her-ephemeral-stage-[a-z0-9-]{6,38}"};
  copy.Parameters.LaunchReleaseId={Type:"String",AllowedPattern:"p1-[1-9][0-9]{0,19}-1"};
  copy.Parameters.ToolchainSha256={Type:"String",AllowedPattern:"[a-f0-9]{64}"};
  copy.Parameters.ToolchainVersion={Type:"String",AllowedPattern:"[a-zA-Z0-9._+/=-]{1,1024}"};
  copy.Parameters.LaunchNonce={Type:"String",AllowedPattern:"[a-f0-9]{32}"};
  copy.Parameters.CandidateSha256={Type:"String",AllowedPattern:"[a-f0-9]{64}"};
  host.Properties.PropagateTagsToVolumeOnCreation=true;
  assert.deepEqual(host.Properties.SubnetId,{Ref:"Subnet"});
  assert.deepEqual(host.Properties.SecurityGroupIds,[{Ref:"Firewall"}]);
  const tags = [
    {Key:"ManagedBy",Value:"LashHerEphemeralStagingV1"},
    {Key:"Environment",Value:"ephemeral-staging"},
    {Key:"ReleaseId",Value:{Ref:"LaunchReleaseId"}},
    {Key:"LaunchNonce",Value:{Ref:"LaunchNonce"}},
  ];
  for (const resource of Object.values(copy.Resources)) {
    if (resource.Properties.Tags) resource.Properties.Tags.push(...tags);
  }
  copy.Resources.HostInterface = { Type:"AWS::EC2::NetworkInterface",
    Metadata:{"com.aws.cloudformation.Context":{why:"Attach and tag the new EC2 network interface before instance launch",
      must:["Use the owned subnet and security group only"]}},
    Properties:{SubnetId:{Ref:"Subnet"},GroupSet:[{Ref:"Firewall"}],Tags:tags}};
  host.Properties.NetworkInterfaces=[{NetworkInterfaceId:{Ref:"HostInterface"},DeviceIndex:"0"}];
  delete host.Properties.SubnetId;
  delete host.Properties.SecurityGroupIds;
  assert.deepEqual(copy.Resources.AddressBinding.Properties.InstanceId,{Ref:"Host"});
  delete copy.Resources.AddressBinding.Properties.InstanceId;
  copy.Resources.AddressBinding.Properties.NetworkInterfaceId={Ref:"HostInterface"};
  host.Metadata["com.aws.cloudformation.Context"].why="Disposable x86_64 EC2 host with an exact per-release toolchain";
  host.Metadata["com.aws.cloudformation.Context"].must="Verify the owned timer before any tool install. Use only the versioned, checksum-pinned packet in the existing private evidence bucket.";
  userData["Fn::Sub"]+=installer;
  return copy;
}

export async function privateEc2ToolchainParameters({ aws, settings, plan, toolchain, template }) {
  assert.ok(fields.every(field=>Object.hasOwn(template.Parameters,field)) && isReleaseId(plan.releaseId));
  assert.ok(plan.releaseId.endsWith("-1"));
  assert.match(settings.ami,/^ami-[a-f0-9]{17}$/u);
  assert.match(settings.bucket,/^lash-her-ephemeral-stage-[a-z0-9-]{6,38}$/u);
  assert.match(toolchain.sha256,/^(?!0{64}$)[a-f0-9]{64}$/u);
  assert.match(toolchain.versionId,/^[a-zA-Z0-9._+/=-]{1,1024}$/u);
  assert.notEqual(toolchain.versionId,"null");
  const {Images}=await aws("ec2","describe-images",["--owners","amazon","--image-ids",settings.ami]);
  assert.equal(Images?.length,1);
  const [image]=Images;
  assert.equal(image.ImageId,settings.ami);
  assert.equal(image.OwnerId,"137112412989");
  assert.match(image.Name,/^al2023-ami-2023\.[0-9.]+-kernel-[0-9.]+-x86_64$/u);
  assert.ok(image.State==="available" && image.Architecture==="x86_64" && image.ImageType==="machine" &&
    image.VirtualizationType==="hvm" && image.RootDeviceName==="/dev/xvda" && image.RootDeviceType==="ebs");
  assert.match(plan.launchNonce,/^(?!0{32}$)[a-f0-9]{32}$/u);
  assert.match(plan.candidateSha256,/^(?!0{64}$)[a-f0-9]{64}$/u);
  return {FoundationBucket:settings.bucket,LaunchReleaseId:plan.releaseId,ToolchainSha256:toolchain.sha256,
    ToolchainVersion:toolchain.versionId,LaunchNonce:plan.launchNonce,CandidateSha256:plan.candidateSha256};
}
