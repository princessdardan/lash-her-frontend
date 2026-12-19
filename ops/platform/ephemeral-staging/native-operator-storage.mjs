import { execFile } from "node:child_process";
import { lstat, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const fileKey = /^operator-evidence\/p1-[1-9][0-9]{0,19}-[1-9][0-9]{0,19}\/[a-f0-9]{32}\/[a-f0-9]{64}\.bin$/u;

export function nativeOperatorStorage({ bucket, account, region }, mode, execute = run) {
  if (!/^lash-her-ephemeral-stage-[a-z0-9-]{6,34}$/u.test(bucket) || !/^[0-9]{12}$/u.test(account) ||
    !/^(?:us|ca|eu|ap|sa|me|af|il|mx)-(?:[a-z]+-)+[1-9][0-9]*$/u.test(region) || !["write", "read"].includes(mode)) {
    throw new Error("Reviewed native evidence storage configuration required");
  }
  const env = { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: "/root", LANG: "C", AWS_MAX_ATTEMPTS: "2", AWS_PAGER: "",
    AWS_SHARED_CREDENTIALS_FILE: "/dev/null", ...(mode === "write" ? { AWS_CONFIG_FILE: "/dev/null" } : {
      AWS_CONFIG_FILE: "/etc/lash-her/automatic-production/native-evidence-aws-config", AWS_PROFILE: "lash-native-evidence-read",
      AWS_EC2_METADATA_DISABLED: "true",
    }) };
  async function call(operation, name, args) {
    if (!fileKey.test(name)) throw new Error("Exact native evidence object path required");
    try {
      const { stdout } = await execute("/usr/local/bin/aws", ["--region", region, "--output", "json", "--no-cli-pager", "s3api", operation,
        "--bucket", bucket, "--key", name, "--expected-bucket-owner", account, ...args], { env, timeout: 30_000, maxBuffer: 65_536 });
      return JSON.parse(stdout);
    } catch { throw new Error("Private native evidence request refused"); }
  }
  if (mode === "write") return {
    async put({ name, bytes, checksum }) {
      const directory = await mkdtemp(join(tmpdir(), "native-encrypted-write-"));
      const path = join(directory, "evidence.bin");
      try {
        await writeFile(path, bytes, { flag: "wx", mode: 0o600 });
        return await call("put-object", name, ["--body", path, "--if-none-match", "*", "--server-side-encryption", "AES256",
          "--checksum-sha256", checksum, "--content-type", "application/octet-stream"]);
      } finally { await rm(directory, { recursive: true, force: true }); }
    },
  };
  return {
    async read({ name, bytes, checksum, versionId }) {
      if (typeof versionId !== "string" || !/^[A-Za-z0-9._+/=-]{1,1024}$/u.test(versionId) || versionId === "null" ||
        !Number.isSafeInteger(bytes) || bytes <= 72 || bytes > 8_500_000) throw new Error("Exact native evidence object version required");
      const args = ["--version-id", versionId, "--checksum-mode", "ENABLED"];
      function check(metadata) {
        if (metadata.VersionId !== versionId || metadata.ContentLength !== bytes || metadata.ChecksumSHA256 !== checksum ||
          metadata.ServerSideEncryption !== "AES256") throw new Error("Private native evidence metadata differs");
      }
      check(await call("head-object", name, args));
      const directory = await mkdtemp(join(tmpdir(), "native-encrypted-read-"));
      const path = join(directory, "evidence.bin");
      try {
        const metadata = await call("get-object", name, [...args, path]);
        check(metadata);
        const stat = await lstat(path);
        if (!stat.isFile() || stat.size !== bytes) throw new Error("Native evidence download size differs");
        return { metadata, bytes: await readFile(path) };
      } finally { await rm(directory, { recursive: true, force: true }); }
    },
  };
}
