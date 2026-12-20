import assert from "node:assert/strict";
import { readBoundedJson } from "../../ops/platform/release-inputs.mjs";
import { isArtifactDigest } from "../../ops/platform/artifact-build-inputs.mjs";
import { SOURCE_REPOSITORIES, SOURCE_REPOSITORY_IDS } from "../../ops/platform/source-policy.mjs";

const maxBundleBytes = 131_072;

// GitHub's public repository attestation listing returns raw Snappy bundle
// blobs. Decode only one length-prefixed block and cap its output before allocation.
// Format: https://github.com/google/snappy/blob/main/format_description.txt
export function decodeAttestationSnappy(input) {
  assert.ok(Buffer.isBuffer(input) && input.length > 0 && input.length <= maxBundleBytes);
  let cursor = 0;
  const byte = () => {
    assert.ok(cursor < input.length, "Truncated attestation bundle");
    return input[cursor++];
  };
  let size = 0;
  for (let shift = 0; ; shift += 7) {
    assert.ok(shift < 21, "Bounded attestation bundle length required");
    const value = byte();
    size += (value & 127) * 2 ** shift;
    if (value < 128) break;
  }
  assert.ok(size > 0 && size <= maxBundleBytes);
  const output = Buffer.alloc(size);
  let position = 0;
  const little = width => {
    assert.ok(cursor + width <= input.length, "Truncated attestation bundle");
    const value = input.readUIntLE(cursor, width);
    cursor += width;
    return value;
  };
  while (cursor < input.length) {
    const tag = byte(), kind = tag & 3, upper = tag >> 2;
    if (kind === 0) {
      const length = 1 + (upper < 60 ? upper : little(upper - 59));
      assert.ok(cursor + length <= input.length && position + length <= size);
      input.copy(output, position, cursor, cursor + length);
      position += length;
      cursor += length;
    } else {
      const length = kind === 1 ? 4 + (upper & 7) : 1 + upper;
      const distance = kind === 1 ? (tag & 224) * 8 + byte() : little(kind === 2 ? 2 : 4);
      assert.ok(distance > 0 && distance <= position && position + length <= size);
      // The copy may overlap, so later bytes can refer to bytes copied above them.
      for (let count = 0; count < length; count++, position++) output[position] = output[position - distance];
    }
  }
  assert.equal(position, size, "Incomplete attestation bundle");
  return output;
}

export async function readPublicAttestationBundles(digest, fetchPublic = fetch) {
  assert.ok(isArtifactDigest(digest));
  const options = { redirect: "error", signal: AbortSignal.timeout(10_000),
    headers: { accept: "application/vnd.github+json", "x-github-api-version": "2026-03-10" } };
  const url = "https://api.github.com/repos/" + SOURCE_REPOSITORIES.frontend + "/attestations/" + digest + "?per_page=5";
  const response = await fetchPublic(url, options);
  assert.ok(!response.headers.get("link"), "Incomplete gateway selection proof");
  const listing = await readBoundedJson(response, 1_000_000);
  assert.ok(Array.isArray(listing.attestations) && listing.attestations.length <= 5);
  const bundles = [];
  for (const record of listing.attestations) {
    assert.equal(String(record.repository_id), SOURCE_REPOSITORY_IDS.frontend);
    assert.ok(typeof record.bundle_url === "string" && record.bundle_url.length <= 4096);
    const blobUrl = new URL(record.bundle_url);
    assert.ok(blobUrl.origin === "https://tmaproduction.blob.core.windows.net" &&
      !blobUrl.username && !blobUrl.password && !blobUrl.hash &&
      /^\/attestations\/1114139712\/[0-9]{4}\/[0-9]{2}\/[0-9]{2}\/[A-Za-z0-9_-]{1,96}\.json\.sn$/u.test(blobUrl.pathname));
    const blob = await fetchPublic(blobUrl, { redirect: "error", signal: AbortSignal.timeout(10_000) });
    assert.ok(blob.ok && blob.body && blob.headers.get("content-type") === "application/x-snappy");
    const chunks = [];
    let count = 0;
    for await (const chunk of blob.body) {
      count += chunk.length;
      assert.ok(count <= maxBundleBytes);
      chunks.push(chunk);
    }
    bundles.push(decodeAttestationSnappy(Buffer.concat(chunks)));
  }
  return bundles;
}
