import { createCipheriv, createDecipheriv, createHash, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, randomBytes } from "node:crypto";

const names = ["frontend", "course", "community"];
const fields = { database: "databaseSha256", terminal: "terminalSha256", schema: "schemaBaselineSha256" };
const digest = value => createHash("sha256").update(value).digest("hex");
const demand = (condition, message) => { if (!condition) throw new Error(message); };
const version = /^[A-Za-z0-9._+/=-]{1,1024}$/u;
const isSha = value => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
export const maxNativeOperatorCiphertext = 8_500_000;

function aad(identity, index) {
  demand(/^p1-[1-9][0-9]{0,19}-[1-9][0-9]{0,19}$/u.test(identity?.releaseId) && isSha(identity?.candidateSha256) &&
    /^[a-f0-9]{32}$/u.test(identity?.launchNonce), "Exact native receipt custody identity required");
  demand(Object.keys(index ?? {}).length === names.length, "Exact native receipt set required");
  const hashes = names.map(name => {
    const entry = index[name], receiptHashes = Object.values(fields).map(field => entry?.[field]);
    demand(entry?.version === 1 && Object.keys(entry).length === 4 && receiptHashes.every(isSha), "Malformed native receipt index");
    return receiptHashes;
  });
  return Buffer.from(JSON.stringify(["lash-her-native-operator-v1", identity.releaseId, identity.launchNonce, identity.candidateSha256, hashes]));
}

function verifyOriginals(index, originals) {
  demand(Object.keys(originals ?? {}).length === names.length && names.every(name => {
    const entry = originals[name];
    return Object.keys(entry ?? {}).length === 3 && Object.entries(fields).every(([field, hash]) => {
      const bytes = entry[field];
      return Buffer.isBuffer(bytes) && bytes.length > 0 && bytes.length <= (field === "schema" ? 2_000_000 : 96_000) &&
        digest(bytes) === index[name][hash];
    });
  }), "Original private operator receipt bytes differ");
}

function key(local, peer, context) {
  return hkdfSync("sha256", diffieHellman({ privateKey: local, publicKey: peer }), Buffer.alloc(0), context, 32);
}

export function nativeRecipient(value, fingerprint) {
  demand(typeof value === "string" && value.length <= 256, "Pinned native evidence recipient required");
  const publicKey = createPublicKey(value);
  demand(publicKey.asymmetricKeyType === "x25519" &&
    (fingerprint === undefined || digest(publicKey.export({ format: "der", type: "spki" })) === fingerprint),
  "Native evidence recipient identity differs");
  return publicKey;
}

export function sealNativeOperatorEvidence(identity, index, originals, recipient) {
  const context = aad(identity, index);
  verifyOriginals(index, originals);
  const recipientKey = nativeRecipient(recipient);
  const { publicKey, privateKey } = generateKeyPairSync("x25519");
  const ephemeral = publicKey.export({ format: "der", type: "spki" });
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key(privateKey, recipientKey, context), iv);
  cipher.setAAD(context);
  const payload = Object.fromEntries(names.map(name => [name, Object.fromEntries(Object.keys(fields)
    .map(field => [field, originals[name][field].toString("base64")]))]));
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(payload)), cipher.final()]);
  const bytes = Buffer.concat([ephemeral, iv, cipher.getAuthTag(), ciphertext]);
  demand(bytes.length <= maxNativeOperatorCiphertext, "Private native evidence exceeds its transfer budget");
  return bytes;
}

export function openNativeOperatorEvidence(identity, index, bytes, recipient) {
  const context = aad(identity, index);
  demand(recipient?.type === "private" && recipient.asymmetricKeyType === "x25519" && Buffer.isBuffer(bytes) &&
    bytes.length > 72 && bytes.length <= maxNativeOperatorCiphertext, "Bounded encrypted operator evidence required");
  const publicKey = createPublicKey({ key: bytes.subarray(0, 44), format: "der", type: "spki" });
  demand(publicKey.asymmetricKeyType === "x25519", "Native evidence sender identity invalid");
  const decipher = createDecipheriv("aes-256-gcm", key(recipient, publicKey, context), bytes.subarray(44, 56));
  decipher.setAAD(context);
  decipher.setAuthTag(bytes.subarray(56, 72));
  const decoded = JSON.parse(Buffer.concat([decipher.update(bytes.subarray(72)), decipher.final()]));
  const originals = Object.fromEntries(names.map(name => [name, Object.fromEntries(Object.keys(fields)
    .map(field => [field, Buffer.from(decoded[name][field], "base64")]))]));
  verifyOriginals(index, originals);
  return originals;
}

export function nativeOperatorObject(identity, reference) {
  demand(/^p1-[1-9][0-9]{0,19}-[1-9][0-9]{0,19}$/u.test(identity?.releaseId) && /^[a-f0-9]{32}$/u.test(identity?.launchNonce) &&
    reference?.version === 1 && Object.keys(reference).length === 4 && isSha(reference.sha256) &&
    typeof reference.versionId === "string" && version.test(reference.versionId) && reference.versionId !== "null" &&
    Number.isSafeInteger(reference.bytes) && reference.bytes > 72 && reference.bytes <= maxNativeOperatorCiphertext,
  "Exact versioned native operator evidence object required");
  return `operator-evidence/${identity.releaseId}/${identity.launchNonce}/${reference.sha256}.bin`;
}

export async function putNativeOperatorEvidence({ identity, index, originals, recipient, put }) {
  const bytes = sealNativeOperatorEvidence(identity, index, originals, recipient);
  const sha256 = digest(bytes), checksum = Buffer.from(sha256, "hex").toString("base64");
  const base = { version: 1, bytes: bytes.length, sha256 };
  const name = nativeOperatorObject(identity, { ...base, versionId: "pending" });
  const metadata = await put({ name, bytes, checksum });
  demand(metadata.ChecksumSHA256 === checksum && metadata.ServerSideEncryption === "AES256", "Native evidence write was not verified");
  const reference = { ...base, versionId: metadata.VersionId };
  nativeOperatorObject(identity, reference);
  return reference;
}

export async function getNativeOperatorEvidence({ identity, index, reference, recipient, read }) {
  const name = nativeOperatorObject(identity, reference);
  const checksum = Buffer.from(reference.sha256, "hex").toString("base64");
  const { bytes, metadata } = await read({ name, checksum, bytes: reference.bytes, versionId: reference.versionId });
  demand(metadata.VersionId === reference.versionId && metadata.ChecksumSHA256 === checksum &&
    metadata.ServerSideEncryption === "AES256" && metadata.ContentLength === reference.bytes && Buffer.isBuffer(bytes) &&
    bytes.length === reference.bytes && digest(bytes) === reference.sha256, "Versioned native evidence bytes differ");
  return openNativeOperatorEvidence(identity, index, bytes, recipient);
}
