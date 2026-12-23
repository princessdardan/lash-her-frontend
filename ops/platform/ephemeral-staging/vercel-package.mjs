import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { closeSync, constants, copyFileSync, cpSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync,
  readlinkSync, readdirSync, readSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { assertNextBuild, frontendProfile, stagingProjectLink, stagingRootConfigs, stagingTools } from "./frontend-build.mjs";
import { approvedVercelTarget } from "./policy.mjs";

export const sha = bytes => "sha256:" + createHash("sha256").update(bytes).digest("hex");

function jsonFile(path, max) {
  const file = lstatSync(path);
  assert.ok(file.isFile() && file.size > 0 && file.size <= max);
  return JSON.parse(readFileSync(path));
}

function tracePath(path) {
  return typeof path === "string" && path.length <= 4096 &&
    path.split("/").every(part => /^[^\u0000-\u001f\u007f/:\\]{1,255}$/u.test(part) &&
      ![".", "..", ".git", ".hg", ".svn", ".vercel", ".ssh", ".npmrc", "__macosx"].includes(part.toLowerCase()) &&
      !/^\._|^\.env(?:\.|$)/iu.test(part));
}

// The CLI resolves the values from the deployment root, not the function.
function collectTraces(config, paths) {
  assert.ok(config && Object.getPrototypeOf(config) === Object.prototype);
  assert.ok(!Object.hasOwn(config, "environment") || (config.environment &&
    Object.getPrototypeOf(config.environment) === Object.prototype && Object.keys(config.environment).length === 0),
  "Unexpected prebuilt function environment");
  if (!Object.hasOwn(config, "filePathMap")) return;
  const map = config.filePathMap;
  assert.ok(map && Object.getPrototypeOf(map) === Object.prototype, "Malformed function trace map");
  for (const [name, source] of Object.entries(map)) {
    assert.ok(tracePath(name) && tracePath(source), "Unsafe function trace");
    assert.ok(!stagingRootConfigs.includes(source.toLowerCase()), "Deployment configuration cannot be a function trace");
    paths.add(source);
    assert.ok(paths.size <= 50_000);
  }
}

function checkUploadTree(root, paths) {
  const allowed = new Set([".vercel", ".vercel/project.json", ".vercel/output"]);
  for (const path of paths) {
    for (let current = path; current !== "." && !allowed.has(current); current = dirname(current)) allowed.add(current);
  }
  function check(dir) {
    for (const name of readdirSync(join(root, dir))) {
      const path = join(dir, name);
      assert.ok(allowed.has(path), "Unexpected upload content");
      if (path !== ".vercel/output" && lstatSync(join(root, path)).isDirectory()) check(path);
    }
  }
  check("");
}

function inspectPackage(directory, settings, compiler) {
  assert.ok(isAbsolute(directory) && realpathSync(directory) === directory && realpathSync(join(directory, ".vercel")) === join(directory, ".vercel"));
  if (!compiler) assert.equal(lstatSync(directory).mode & 0o077, 0);
  const paths = new Set();
  let functions = 0;
  const projectFile=join(directory,".vercel/project.json"), metadata=lstatSync(projectFile);
  assert.ok(metadata.isFile() && metadata.nlink === 1 && metadata.size > 0 && metadata.size <= 8192);
  const linked=readFileSync(projectFile);
  assert.deepEqual(JSON.parse(linked), stagingProjectLink(settings),
    "Unexpected upload project configuration");
  if (compiler) {
    assertNextBuild(directory);
    assert.deepEqual(jsonFile(join(directory, ".vercel/staging-tools.json"), 256), stagingTools);
  }
  const root=join(directory,".vercel/output"), config=join(root,"config.json");
  assert.ok(lstatSync(root).isDirectory() && realpathSync(root)===root);
  assert.ok(lstatSync(config).isFile() && lstatSync(config).size<=1_000_000);
  const output=JSON.parse(readFileSync(config));
  assert.equal(output.version,3);
  assert.ok(!["env", "environment", "build", "buildEnv"].some(name => Object.hasOwn(output, name)),
    "Unexpected prebuilt deployment environment");
  assert.ok(output.crons === undefined || (Array.isArray(output.crons) && output.crons.length === 0));
  const files=[];
  const buffer=Buffer.alloc(128*1024);
  let total=0;
  function digestFile(entry, relativeName, before) {
    assert.ok(before.isFile() && (compiler || before.nlink===1));
    total+=before.size;
    assert.ok(total<=3*1024**3);
    const fd=openSync(entry,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
    try {
      const opened=fstatSync(fd);
      assert.ok(opened.isFile() && opened.dev===before.dev && opened.ino===before.ino && opened.size===before.size);
      const hasher=createHash("sha256");
      let size=0;
      for (let count; (count=readSync(fd,buffer))>0;) {
        size+=count;
        assert.ok(size<=opened.size);
        hasher.update(buffer.subarray(0,count));
      }
      const after=fstatSync(fd);
      assert.equal(size,opened.size);
      assert.equal(after.mtimeMs,opened.mtimeMs);
      assert.equal(after.ctimeMs,opened.ctimeMs);
      return [relativeName, "file", opened.mode & 0o777, hasher.digest("hex")];
    } finally { closeSync(fd); }
  }
  function scan(path) {
    for (const name of readdirSync(path).sort()) {
      assert.ok(files.length<50_000 && /^[^\u0000-\u001f\u007f/\\]{1,255}$/u.test(name) &&
        !name.startsWith("._") && name!=="__MACOSX");
      const entry=join(path,name), relativeName=relative(root,entry), before=lstatSync(entry);
      if (before.isDirectory()) {
        files.push([relativeName,"directory",before.mode&0o777]);
        scan(entry);
      } else if (before.isSymbolicLink()) {
        assert.notEqual(name, ".vc-config.json");
        const target=readlinkSync(entry);
        assert.ok(!isAbsolute(target) && realpathSync(entry).startsWith(root+sep));
        files.push([relativeName,"link",target]);
      } else {
        files.push(digestFile(entry, relativeName, before));
        if (name === ".vc-config.json") {
          functions++;
          collectTraces(jsonFile(entry, 8 * 1024 ** 2), paths);
        }
      }
    }
  }
  scan(root);
  assert.ok(functions > 0 && paths.size > 0, "Traced Next.js functions required");
  const traces = [...paths].sort().map(path => {
    const entry = join(directory, path);
    assert.ok(realpathSync(entry) === entry, "Trace must not traverse a symlink");
    const before = lstatSync(entry);
    assert.equal(before.nlink, 1, "Hard-linked trace refused");
    return digestFile(entry, path, before);
  });
  if (!compiler) checkUploadTree(directory, paths);
  const traceSha256 = sha(JSON.stringify(traces));
  const outputSha256 = sha(JSON.stringify({ project: sha(linked), files, traceSha256 }));
  return { outputSha256, traceSha256, paths };
}

export function checkTarget(settings) {
  assert.ok(approvedVercelTarget(settings) && settings.vercelTarget === "dedicated-synthetic" &&
    settings.vercelProjectId === "prj_g0158c5rJJcTIkzxLefwE4oXBp6z" && settings.vercelFunctionRegion === "iad1" &&
    settings.existingHostGatewayIp === undefined);
}

export function prebuiltEc2Digest(directory, settings, { compiler = false } = {}) {
  checkTarget(settings);
  return inspectPackage(directory, settings, compiler).outputSha256;
}

function receipt(identity, settings, { outputSha256, traceSha256 }) {
  const { ca, clientCert, ...profile } = frontendProfile(identity, settings);
  return { identity: { ...profile, caSha256: sha(ca), clientCertSha256: sha(clientCert) },
    outputSha256, traceSha256, tools: stagingTools };
}

export function materializeBuild({ compiler, upload, identity, settings, receiptFile }) {
  assert.ok(approvedVercelTarget(settings));
  const profile = jsonFile(join(compiler, "src/lib/env/ephemeral-frontend.json"), 16384);
  assert.ok(isDeepStrictEqual(profile, frontendProfile(identity, settings)), "Synthetic profile differs");
  assert.ok(isAbsolute(upload) && isAbsolute(receiptFile) && !receiptFile.startsWith(upload + sep) &&
    !upload.startsWith(compiler + sep), "Require separate compiler, upload, and receipt paths");
  const source = inspectPackage(compiler, settings, true);
  mkdirSync(upload, { mode: 0o700 });
  mkdirSync(join(upload, ".vercel"), { mode: 0o700 });
  const copy = path => copyFileSync(join(compiler, path), join(upload, path), constants.COPYFILE_EXCL);
  copy(".vercel/project.json");
  cpSync(join(compiler, ".vercel/output"), join(upload, ".vercel/output"),
    { recursive: true, force: false, errorOnExist: true, verbatimSymlinks: true });
  for (const path of source.paths) {
    mkdirSync(dirname(join(upload, path)), { recursive: true, mode: 0o700 });
    copy(path);
  }
  const { outputSha256, traceSha256 } = inspectPackage(upload, settings, false);
  assert.equal(outputSha256, source.outputSha256);
  const bytes = Buffer.from(JSON.stringify(receipt(identity, settings, source)) + "\n");
  writeFileSync(receiptFile, bytes, { mode: 0o600, flag: "wx" });
  return { receiptSha256: sha(bytes), outputSha256, traceSha256 };
}

export function materializePrivateEc2Build(options) {
  checkTarget(options.settings);
  return materializeBuild(options);
}

export function verifyPackage({ directory, settings, identity, buildReceipt, expectedBuildReceiptSha256 }) {
  assert.ok(Buffer.isBuffer(buildReceipt) && buildReceipt.length <= 4096 && sha(buildReceipt) === expectedBuildReceiptSha256,
    "Exact build receipt required");
  const checked = receipt(identity, settings, inspectPackage(directory, settings, false));
  assert.ok(isDeepStrictEqual(JSON.parse(buildReceipt), checked), "Build receipt does not match launch or package");
  return checked;
}
