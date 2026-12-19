import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { validateRuntimeEvidence, runtimeVex, verifyRuntimeImage, validateQualifiedRuntimeScan, verifyRecordedRuntime } from '../gateway/runtime/verify.mjs';

const lockBytes = readFileSync(new URL('../gateway/runtime/inputs.lock.json', import.meta.url));
const lock = JSON.parse(lockBytes), digest = 'a'.repeat(64);
const nodeLock = JSON.parse(readFileSync(new URL('../gateway/runtime/node-inputs.lock.json', import.meta.url)));
const id = `sha256:${digest}`, ref = `example.invalid/runtime@${id}`;
const product = `pkg:oci/runtime@sha256%3A${digest}?arch=amd64&repository_url=example.invalid%2Fruntime`;
const component = `pkg:deb/debian/zlib1g@${encodeURIComponent(lock.packageVersion)}?arch=amd64&distro=debian-13.7`;
function fixture() {
  const build = { inputsLockSha256: createHash('sha256').update(lockBytes).digest('hex'), inputs: structuredClone(lock),
    librarySha256: digest, packageSha256: digest, regressionBinarySha256: digest,
    regression: { unpatched: 'EXPECTED_ASSERTION_FAILURE', patched: 'PASS', shared: 'PASS', upstreamTests: 'PASS' } };
  const nodeBuild = { version: 1, inputs: structuredClone(nodeLock), nodeSha256: digest };
  return { lock: structuredClone(lock), lockSha256: build.inputsLockSha256, build, nodeLock, nodeBuild,
    observed: { evidence: structuredClone(build), librarySha256: digest, regressionBinarySha256: digest,
      nodeRuntime: { evidence: structuredClone(nodeBuild),
        executableSha256: digest, nodeVersion: `v${nodeLock.nodeVersion}`, opensslVersion: nodeLock.opensslVersion,
        zstdVersion: nodeLock.zstdVersion, sharedOpenSSL: false, sharedZstd: false, quic: false },
      regressionStatus: 0, uid: 65532, architecture: 'amd64', packageStatus: `Status: install ok installed\nVersion: ${lock.packageVersion}\n` },
    image: { Id: id, RepoDigests: [ref], Architecture: 'amd64', Os: 'linux' },
    scan: { Metadata: { ImageID: id, RepoDigests: [ref], OS: { Family: 'debian', Name: '13.7' } },
      Results: [{ Packages: [{ Name: 'zlib1g', ID: `zlib1g@${lock.packageVersion}`, Identifier: { PURL: component } }] }] },
    sbom: { metadata: { component: { purl: product } }, components: [{ name: 'zlib1g', version: lock.packageVersion, purl: component }] } };
}

test('runtime fixed statements bind the proven image and exact custom package only', () => {
  const binding = validateRuntimeEvidence(fixture());
  assert.deepEqual(binding, { product, component });
  const vex = runtimeVex(binding, lock, '2026-11-05T00:00:00.000Z');
  assert.deepEqual(vex.statements.map(s => s.vulnerability.name), lock.vulnerabilities);
  for (const s of vex.statements) {
    assert.equal(s.status, 'fixed');
    assert.deepEqual(s.products, [{ '@id': product, subcomponents: [{ '@id': component }] }]);
  }
});

for (const [name, change] of Object.entries({
  'unexpected Debian OpenSSL package': f => { f.scan.Results[0].Packages.push({ Name: 'libssl3t64' }); },
  'missing independent Node build receipt': f => { delete f.nodeBuild; },
  'unrelated independent Node build receipt': f => { f.nodeBuild.nodeSha256 = 'b'.repeat(64); },
  'changed patched Node binary': f => { f.observed.nodeRuntime.executableSha256 = 'b'.repeat(64); },
  'changed OpenSSL patch': f => { f.observed.nodeRuntime.evidence.inputs.patches['openssl-cve-2026-124709.patch'].sha256 = 'b'.repeat(64); },
  'unexpected Debian Zstandard package': f => { f.sbom.components.push({ name: 'libzstd1' }); },
  'missing bundled Zstandard version': f => { delete f.observed.nodeRuntime.zstdVersion; },
  'shared Zstandard': f => { f.observed.nodeRuntime.sharedZstd = true; },
  'shared OpenSSL': f => { f.observed.nodeRuntime.sharedOpenSSL = true; },
  'experimental Node QUIC': f => { f.observed.nodeRuntime.quic = true; },
  'changed library': f => { f.observed.librarySha256 = 'b'.repeat(64); },
  'changed test executable': f => { f.observed.regressionBinarySha256 = 'b'.repeat(64); },
  'missing backport': f => { delete f.build.inputs.patches['backport.patch']; },
  'changed source': f => { f.build.inputs.upstreamCommit = 'b'.repeat(40); },
  'stale reference build': f => { f.build.inputsLockSha256 = 'b'.repeat(64); },
  'unrelated image': f => { f.scan.Metadata.ImageID = `sha256:${'b'.repeat(64)}`; },
  'unrelated digest': f => { f.scan.Metadata.RepoDigests = ['other@sha256:' + 'b'.repeat(64)]; },
  'unrelated SBOM': f => { f.sbom.metadata.component.purl = 'pkg:oci/other@sha256:' + 'b'.repeat(64); },
  'unrelated package': f => { f.sbom.components[0].name = 'other'; },
  'original package': f => { f.scan.Results[0].Packages[0].ID = 'zlib1g@1:1.3.dfsg+really1.3.1-1+b1'; },
  'missing negative control': f => { f.build.regression.unpatched = 'PASS'; },
  'failed regression': f => { f.observed.regressionStatus = 134; },
  'unsupported CVE': f => { f.lock.vulnerabilities.push('CVE-2099-9999'); },
  'root runtime': f => { f.observed.uid = 0; },
})) test(`runtime verification refuses ${name}`, () => {
  const f = fixture(); change(f);
  assert.throws(() => validateRuntimeEvidence(f));
});

test('build inputs and patches remain bound to the reviewed lock', () => {
  for (const [file, expected] of Object.entries({ ...lock.patches, ...lock.implementation })) {
    assert.equal(createHash('sha256').update(readFileSync(new URL(`../gateway/runtime/${file}`, import.meta.url))).digest('hex'), expected);
  }
  for (const [file, { sha256 }] of Object.entries(nodeLock.patches)) {
    assert.equal(createHash('sha256').update(readFileSync(new URL(`../gateway/runtime/${file}`, import.meta.url))).digest('hex'), sha256);
  }
});

for (const migration of [false, true]) {
  test(`an unresolved HIGH finding fails the ${migration ? 'migration' : 'gateway'} image scan`, () => {
    const directory = mkdtempSync(join(tmpdir(), 'runtime-gate-'));
    const f = fixture(), raw = join(directory, 'raw.json'), output = join(directory, 'verified');
    const { scopeExecutable } = addLibc6Scope(f);
    writeFileSync(raw, JSON.stringify({ ...f.scan, Metadata: { ...f.scan.Metadata, ImageConfig: { architecture: 'amd64' } } }));
    let gated = false;
    const execute = (command, args) => {
      if (command === 'docker') {
        if (args[0] === 'buildx') {
          const dockerfile = args.includes('-f') ? args[args.indexOf('-f') + 1] : undefined;
          assert.equal(dockerfile?.endsWith('/ops/platform/Dockerfile.frontend-migration'), migration ? true : undefined);
          assert.equal(args.at(-1).endsWith('/ops/gateway'), !migration);
        }
        if (args.includes('inspect')) return JSON.stringify([f.image]);
        if (args.includes('cat')) return JSON.stringify(f.build);
        if (args.includes('node-reference')) {
          const [, destination] = args[args.indexOf('--output') + 1].split('dest=');
          writeFileSync(join(destination, 'node.json'), JSON.stringify(f.nodeBuild));
          writeFileSync(join(destination, 'libc6-conversion-scope'), scopeExecutable);
        }
        if (args.includes('node')) return JSON.stringify(f.observed);
        return '';
      }
      assert.equal(command, 'trivy');
      if (args.includes('cyclonedx')) {
        writeFileSync(args[args.indexOf('--output') + 1], JSON.stringify(f.sbom));
        return '';
      }
      assert.equal(args[args.indexOf('--exit-code') + 1], '1');
      assert.equal(args[args.indexOf('--severity') + 1], 'HIGH,CRITICAL');
      assert.equal(args.includes('--ignore-unfixed'), false);
      gated = true;
      throw new Error('UNRESOLVED_HIGH_FINDING');
    };
    try {
      assert.throws(() => verifyRuntimeImage({ imageRef: ref, rawScan: raw, output, migration, execute }), /UNRESOLVED_HIGH_FINDING/);
      assert.equal(gated, true);
      assert.equal(JSON.parse(readFileSync(join(output, 'fixed.vex.json'))).statements.length, 3);
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });
}

function addLibc6Scope(f) {
  f.libc6Lock = JSON.parse(readFileSync(new URL("../gateway/runtime/libc6-inputs.lock.json", import.meta.url)));
  const scopeExecutable = "reviewed libc6 conversion scope probe";
  f.libc6ProbeSha256 = createHash("sha256").update(scopeExecutable).digest("hex");
  const purl = `pkg:deb/debian/libc6@${encodeURIComponent(f.libc6Lock.version)}?arch=amd64`;
  f.observed.libc6Scope = { probeSha256: f.libc6ProbeSha256, status: "legacy-converters-absent",
    packageStatus: `Package: libc6\nVersion: ${f.libc6Lock.version}\n` };
  f.sbom.components.push({ name: "libc6", version: f.libc6Lock.version, purl });
  f.scan.Results[0].Packages.push({ Name: "libc6", ID: `libc6@${f.libc6Lock.version}`, Identifier: { PURL: purl } });
  return { scopeExecutable, finding: { VulnerabilityID: "CVE-2026-146838", PkgName: "libc6",
    InstalledVersion: f.libc6Lock.version, PkgIdentifier: { PURL: purl }, Severity: "HIGH" } };
}

function qualified(scoped = false) {
  const f = fixture(), libc = scoped ? addLibc6Scope(f) : null;
  const binding = validateRuntimeEvidence(f);
  const finding = { VulnerabilityID: 'CVE-2026-76844', PkgName: 'zlib1g', InstalledVersion: lock.packageVersion,
    PkgIdentifier: { PURL: component }, Severity: 'HIGH' };
  const rawScan = { ...f.scan, ArtifactName: ref,
    Results: [{ ...f.scan.Results[0], Vulnerabilities: [finding, ...(libc ? [libc.finding] : [])] }] };
  return { lock: f.lock, nodeLock, libc6Lock: f.libc6Lock, lockSha256: f.lockSha256, expectedImage: ref, sbom: f.sbom,
    record: { status: 'PATCHED_RUNTIME_VERIFIED', image: f.image, build: f.build, nodeBuild: f.nodeBuild, observed: f.observed, binding, libc6ProbeSha256: f.libc6ProbeSha256 },
    rawScan, vex: runtimeVex(binding, lock), filteredScan: { ...rawScan,
      Results: [{ ExperimentalModifiedFindings: [{ Type: 'vulnerability', Status: 'fixed', Finding: finding },
        ...(libc ? [{ Type: 'vulnerability', Status: 'not_affected', Finding: structuredClone(libc.finding) }] : [])] }] } };
}

test('candidate qualification accepts only the exact verified fixed package', () => {
  assert.deepEqual(validateQualifiedRuntimeScan(qualified()), { product, component });
});
for (const [name, change] of Object.entries({
  'unrelated raw HIGH finding': f => { f.rawScan.Results[0].Vulnerabilities.push({ VulnerabilityID: 'CVE-2099-9999', Severity: 'HIGH' }); },
  'unresolved filtered finding': f => { f.filteredScan.Results[0].Vulnerabilities = [{ Severity: 'CRITICAL' }]; },
  'unproven filtered package': f => { f.filteredScan.Results[0].ExperimentalModifiedFindings[0].Finding.PkgName = 'other'; },
  'not affected assertion': f => { f.filteredScan.Results[0].ExperimentalModifiedFindings[0].Status = 'not_affected'; },
  'missing successful qualification': f => { delete f.record.status; },
  'changed VEX': f => { f.vex.statements[0].status = 'not_affected'; },
  'different published digest': f => { f.expectedImage = 'other@sha256:' + 'b'.repeat(64); },
})) test(`candidate qualification refuses ${name}`, () => {
  const f = qualified(); change(f);
  assert.throws(() => validateQualifiedRuntimeScan(f));
});

test("scope applies only to the verified libc6 finding and retains the Debian package version", () => {
  const proof = qualified(true);
  const binding = validateQualifiedRuntimeScan(proof);
  assert.equal(binding.libc6.version, proof.libc6Lock.version);
  assert.equal(proof.vex.statements.at(-1).status, "not_affected");
  assert.equal(proof.vex.statements.at(-1).vulnerability.name, "CVE-2026-146838");
  for (const corrupt of [
    f => { delete f.record.observed.libc6Scope; },
    f => { f.record.libc6ProbeSha256 = "f".repeat(64); },
    f => { f.rawScan.Results[0].Vulnerabilities[1].InstalledVersion = "other"; },
    f => { f.rawScan.Results[0].Vulnerabilities[1].VulnerabilityID = "CVE-2026-146837"; },
    f => { f.rawScan.Results[0].Vulnerabilities[1].PkgIdentifier.PURL = "pkg:deb/debian/other"; },
    f => { f.filteredScan.Results[0].ExperimentalModifiedFindings.pop(); },
    f => { f.vex.statements.at(-1).status = "fixed"; },
  ]) {
    const invalid = qualified(true);
    corrupt(invalid);
    assert.throws(() => validateQualifiedRuntimeScan(invalid));
  }
});

for (const historical of [false, true]) {
  test(`recorded runtime evidence verifies with its ${historical ? 'historical' : 'current'} source lock`, () => {
    const directory = mkdtempSync(join(tmpdir(), 'runtime-record-'));
    const f = qualified(!historical);
    try {
      const runtime = join(directory, 'ops/gateway/runtime');
      const receipts = join(directory, 'gateway-runtime');
      mkdirSync(runtime, { recursive: true });
      mkdirSync(receipts);
      const originalPatch = 'openssl-cve-2026-124709.patch';
      const sourceLock = historical ? {
        nodeVersion: nodeLock.nodeVersion, nodeSourceSha256: nodeLock.nodeSourceSha256,
        opensslVersion: nodeLock.opensslVersion, opensslFix: 'f3acb0a3328046741479482c51cec815839e1b05',
        opensslPatchSha256: nodeLock.patches[originalPatch].sha256,
        patchedSourceSha256: nodeLock.patchedSources['deps/openssl/openssl/ssl/quic/quic_stream_map.c'],
      } : nodeLock;
      if (historical) {
        delete f.record.nodeBuild;
        const observed = f.record.observed.nodeRuntime;
        observed.evidence.inputs = sourceLock;
        delete observed.zstdVersion;
        delete observed.sharedZstd;
      }
      if (!historical) {
        for (const file of ["libc6-inputs.lock.json", ...Object.keys(f.libc6Lock.conversionScope)]) {
          writeFileSync(join(runtime, file), readFileSync(new URL(`../gateway/runtime/${file}`, import.meta.url)));
        }
      }
      for (const file of historical ? [originalPatch] : Object.keys(nodeLock.patches)) {
        writeFileSync(join(runtime, file), readFileSync(new URL(`../gateway/runtime/${file}`, import.meta.url)));
      }
      writeFileSync(join(runtime, 'inputs.lock.json'), lockBytes);
      writeFileSync(join(runtime, 'node-inputs.lock.json'), JSON.stringify(sourceLock));
      for (const [path, value, digestKey] of [
        [join(directory, 'gateway-raw-scan.json'), f.rawScan, 'rawScanSha256'],
        [join(directory, 'gateway-scan.json'), f.filteredScan, 'scanSha256'],
        [join(receipts, 'sbom.json'), f.sbom, 'sbomSha256'],
        [join(receipts, 'fixed.vex.json'), f.vex, 'vexSha256'],
      ]) {
        const bytes = JSON.stringify(value);
        writeFileSync(path, bytes);
        f.record[digestKey] = createHash('sha256').update(bytes).digest('hex');
      }
      writeFileSync(join(receipts, 'verification.json'), JSON.stringify(f.record));
      assert.deepEqual(verifyRecordedRuntime(directory, 'gateway', ref, directory), f.record.binding);
      writeFileSync(join(runtime, originalPatch), 'substituted patch');
      assert.throws(() => verifyRecordedRuntime(directory, 'gateway', ref, directory));
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });
}
