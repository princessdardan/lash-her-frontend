import { randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";

// Operator-only fallback. The automatic workflow must inject durable storage
// shared across runner attempts. A partial or inaccessible file is never absent.
export function fileIntentStore(parent) {
  const path = key => join(parent, key.replaceAll("/", "-"));
  return {
    async read(key) {
      let fd;
      try { fd = openSync(path(key), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
      catch (error) {
        if (error.code === "ENOENT") return null;
        throw error;
      }
      try {
        const st = fstatSync(fd);
        if (!st.isFile() || st.nlink !== 1 || st.size > 4096 || (st.mode & 0o077)) throw new Error("Invalid local upload intent");
        return JSON.parse(readFileSync(fd));
      } finally { closeSync(fd); }
    },
    async create(key, record) {
      let fd;
      try { fd = openSync(path(key), "wx", 0o600); }
      catch (error) {
        if (error.code === "EEXIST") return false;
        throw error;
      }
      try {
        writeFileSync(fd, JSON.stringify(record));
        fsyncSync(fd);
      } finally { closeSync(fd); }
      const dir = openSync(parent, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      try { fsyncSync(dir); } finally { closeSync(dir); }
      return true;
    },
  };
}

export async function claimUpload(store, binding, priorCount) {
  const key = "vercel-intent/" + binding.releaseId + "/" + binding.launchNonce + ".json";
  let record = await store.read(key);
  let created = false;
  if (record === null) {
    if (priorCount !== 0) throw new Error("Deployment exists without matching upload intent");
    const proposed = { ...binding, uploadId: randomBytes(24).toString("hex"), startedAt: Date.now() };
    try { created = (await store.create(key, structuredClone(proposed))) === true; }
    catch { /* A lost acknowledgement is never permission to upload. */ }
    record = await store.read(key);
    if (created && !isDeepStrictEqual(record, proposed)) throw new Error("Upload intent readback failed");
  }
  const { uploadId, startedAt } = record ?? {};
  if (!/^[0-9a-f]{48}$/u.test(uploadId ?? "") || !Number.isSafeInteger(startedAt) || startedAt <= 0 ||
    startedAt > Date.now() + 30_000 || !isDeepStrictEqual(record, { ...binding, uploadId, startedAt })) {
    throw new Error("Upload intent does not match this launch");
  }
  return { uploadId, startedAt, created };
}
