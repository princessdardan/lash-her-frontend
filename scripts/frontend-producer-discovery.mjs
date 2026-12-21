import assert from "node:assert/strict";

const base = "/repos/princessdardan/lash-her-frontend";
const publish = "Publish and verify the exact frontend index";

export async function discoverFrontendProducers(api, { revision, documentation }, event) {
  assert.ok(["workflow_run", "workflow_dispatch"].includes(event));
  const carriers = event === "workflow_run" ? [revision, ...documentation] : [revision];
  assert.ok(carriers.length <= 33 && new Set(carriers).size === carriers.length);
  const candidates = [];
  for (const commit of carriers) {
    assert.match(commit, /^(?!0{40}$)[a-f0-9]{40}$/u);
    const listing = await api(`${base}/actions/workflows/frontend-release-images.yml/runs?event=${event}&branch=main&head_sha=${commit}&per_page=100`);
    assert.ok(Array.isArray(listing.workflow_runs) && listing.total_count === listing.workflow_runs.length &&
      candidates.length + listing.total_count <= 100);
    for (const run of listing.workflow_runs) {
      assert.ok(Number.isSafeInteger(run.id) && run.id > 0);
      candidates.push({ run, commit });
    }
  }
  assert.equal(new Set(candidates.map(({run}) => run.id)).size, candidates.length);

  const passes = [];
  for (const entry of candidates) {
    const { run, commit } = entry;
    if (run.status !== "completed" || run.conclusion !== "success") continue;
    // Docs-only CI can complete successfully while the publisher records a
    // no-op. It must never satisfy producer selection or mask a valid run.
    if (commit !== revision) {
      const { jobs, total_count: count } = await api(`${base}/actions/runs/${run.id}/attempts/1/jobs?per_page=10`);
      assert.ok(count === 2 && Array.isArray(jobs) && jobs.length === 2);
      assert.deepEqual(jobs.map(job => job.name).sort(), ["build (frontend-migration)", "build (gateway)"]);
      const steps = jobs.map(job => job.steps.filter(step => step.name === publish));
      assert.ok(steps.every(items => items.length === 1 && items[0].status === "completed"));
      if (steps.every(items => items[0].conclusion === "skipped")) continue;
    }
    passes.push(entry);
  }
  const pending = candidates.some(({ run }) => run.status !== "completed");
  const failed = candidates.some(({run}) => run.status === "completed" && !["skipped", "success"].includes(run.conclusion));
  return { passes: passes.sort((a, b) => a.run.id - b.run.id), pending, failed };
}
