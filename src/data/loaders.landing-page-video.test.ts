import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { evaluate, parse } from "groq-js";

const source = readFileSync(new URL("./loaders.ts", import.meta.url), "utf8");
const query = source
  .slice(source.indexOf("async function getLandingPageBySlug"))
  .match(/groq`([^`]+)`/)![1];

async function project(asset: Record<string, unknown> | null) {
  const result = await evaluate(parse(query), {
    params: { slug: "signup" },
    dataset: [
      {
        _type: "landingPage",
        _id: "page",
        slug: { current: "signup" },
        heroVideo: { asset: { _ref: "mux" } },
      },
      ...(asset ? [{ _id: "mux", _type: "mux.videoAsset", ...asset }] : []),
    ],
  });
  return (await result.get())?.heroVideo;
}

test("landing page projection exposes only public Mux playback metadata", async () => {
  assert.deepEqual(
    await project({
      status: "ready",
      thumbTime: 4,
      data: {
        aspect_ratio: "9:16",
        playback_ids: [
          { id: "signed", policy: "signed" },
          { id: "public", policy: "public" },
        ],
      },
    }),
    { isReady: true, playbackId: "public", thumbTime: 4, aspectRatio: "9:16" },
  );
});

test("missing, processing, or signed-only hero videos cannot be played", async () => {
  assert.equal(await project(null), null);
  assert.deepEqual(await project({ status: "preparing" }), {
    isReady: false,
    playbackId: null,
    thumbTime: null,
    aspectRatio: null,
  });
  assert.equal(
    (
      await project({
        status: "ready",
        data: { playback_ids: [{ id: "signed", policy: "signed" }] },
      })
    ).playbackId,
    null,
  );
});
