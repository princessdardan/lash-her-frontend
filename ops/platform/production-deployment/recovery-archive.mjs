import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const account = "691588646557";

export function recoveryArchive(execute = run) {
  async function request(operation, { key, versionId }, output = []) {
    try {
      const { stdout } = await execute("/usr/local/bin/aws", [
        "--region", "us-east-1", "s3api", operation,
        "--bucket", `lash-her-production-postgres-backup-${account}`, "--key", key,
        "--expected-bucket-owner", account, "--checksum-mode", "ENABLED", "--no-cli-pager",
        ...(versionId ? ["--version-id", versionId] : []), ...output,
      ], { env: { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: "/root", LANG: "C",
        AWS_CONFIG_FILE: "/etc/lash-her/production-backup-read/aws-config", AWS_PROFILE: "lash-production-backup-verify",
        AWS_EC2_METADATA_DISABLED: "true", AWS_MAX_ATTEMPTS: "2" },
      timeout: operation === "head-object" ? 15_000 : 120_000, maxBuffer: 512_000 });
      return JSON.parse(stdout);
    } catch { throw new Error("Independent archive read failed"); }
  }
  async function download(object, destination) {
    if (!object.versionId || !Number.isSafeInteger(object.bytes) || object.bytes < 1 || object.bytes > 1024 ** 3) {
      throw new Error("Bounded versioned recovery object required");
    }
    const response = await request("get-object", object, [destination]);
    const file = await lstat(destination);
    if (!file.isFile() || file.nlink !== 1 || file.size !== object.bytes || response.VersionId !== object.versionId ||
        response.ChecksumSHA256 !== object.checksum || response.ServerSideEncryption !== "AES256") {
      throw new Error("Versioned recovery download differs");
    }
    const hash = createHash("sha256");
    for await (const bytes of createReadStream(destination)) hash.update(bytes);
    if (hash.digest("base64") !== object.checksum) throw new Error("Recovery download bytes differ");
  }
  return {
    headObject: object => request("head-object", object),
    download,
    async getManifest(object) {
      if (object.bytes > 512_000) throw new Error("Recovery manifest is too large");
      const directory = await mkdtemp(join(tmpdir(), "lash-recovery-manifest-"));
      const file = join(directory, "manifest.json");
      try {
        await download(object, file);
        return await readFile(file);
      } finally { await rm(directory, { recursive: true, force: true }); }
    },
  };
}
