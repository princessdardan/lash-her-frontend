import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, isAbsolute, join } from "node:path";

const bins = ["containerd","containerd-shim-runc-v2","ctr","docker","docker-compose","docker-init","docker-proxy","dockerd","node","runc"];
const versions = {node:"24.18.0",docker:"29.4.0",compose:"5.6.0"};
const sha = /^(?!0{64}$)[a-f0-9]{64}$/u;
const env = {PATH:process.env.PATH,COPYFILE_DISABLE:"1"};
const tarMac = process.platform==="darwin" ? ["--no-mac-metadata","--no-xattrs"] : [];

async function hash(path, max) {
  const stat=lstatSync(path);
  assert.ok(stat.isFile() && stat.size>0 && stat.size<=max && stat.nlink===1);
  let size=0;
  const digest=createHash("sha256");
  for await (const bytes of createReadStream(path)) {
    size+=bytes.length;
    assert.ok(size<=stat.size);
    digest.update(bytes);
  }
  assert.equal(size,stat.size);
  return {sha256:digest.digest("hex"),size};
}

export async function prepareToolchainPacket({ pins, artifacts, directory }) {
  assert.deepEqual(pins.versions,versions);
  assert.deepEqual(Object.keys(artifacts).sort(),["compose","docker","node"]);
  const expected = { docker:`docker-${versions.docker}.tgz`, compose:"docker-compose-linux-x86_64",
    node:`node-v${versions.node}-linux-x64.tar.xz` };
  for (const [product,file] of Object.entries(artifacts)) {
    assert.ok(isAbsolute(file) && basename(file)===expected[product]);
    assert.match(pins[product],sha);
    assert.equal((await hash(file,160*1024**2)).sha256,pins[product]);
  }
  mkdirSync(directory,{mode:0o700});
  const add = (name, bytes) => {
    // Pin a native ELF x86_64 binary independently of the archive item name.
    assert.ok(bytes.length>64 && bytes[0]===0x7f && bytes.subarray(1,4).toString()==="ELF" &&
      bytes[4]===2 && bytes[5]===1 && bytes.readUInt16LE(18)===62);
    writeFileSync(join(directory,name),bytes,{mode:0o600,flag:"wx"});
  };
  for (const name of bins) {
    const archive = name==="node" ? artifacts.node : name==="docker-compose" ? undefined : artifacts.docker;
    if (archive) {
      const path=name==="node" ? `node-v${versions.node}-linux-x64/bin/node` : `docker/${name}`;
      add(name,execFileSync("tar",["-xOf",archive,path],{env,timeout:20_000,maxBuffer:140*1024**2,stdio:["ignore","pipe","ignore"]}));
    } else {
      add(name,readFileSync(artifacts.compose));
    }
  }
  const packet=join(directory,"toolchain.tar");
  writeFileSync(packet,"",{flag:"wx",mode:0o600});
  execFileSync("tar",["--format=ustar",...tarMac,"-cf",packet,"-C",directory,...bins],{env,timeout:40_000,stdio:"ignore"});
  return {packet,...await hash(packet,512*1024**2),versions};
}
