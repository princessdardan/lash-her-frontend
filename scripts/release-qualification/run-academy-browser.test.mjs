import assert from "node:assert/strict";
import test from "node:test";
import { checkAcademyBrowserReport } from "./run-academy-browser.mjs";

function browserReport() {
  const steps = ["Community migration 0017", "Course authoring", "Learner Academy", "Community moderation", "Enrollment support"];
  const result = { status: "passed", retry: 0, steps: steps.map(title => ({ title, duration: 100 })) };
  const spec = {
    title: "Academy launches the course and owner workspaces with enrollment-gated Global chat and notifications",
    tests: [{ results: [result] }],
  };
  const report = {
    errors: [],
    stats: { expected: 1, unexpected: 0, flaky: 0, skipped: 0 },
    suites: [{ specs: [spec] }],
  };
  return { report, result, steps };
}

test("the isolated profile records only the five exercised Academy checks", () => {
  const { report, steps } = browserReport();
  assert.deepEqual(checkAcademyBrowserReport(report), steps);
});

test("the profile rejects missing sections, failed checks, retries and skipped runs", () => {
  for (const alter of [
    ({ result }) => result.steps.pop(),
    ({ result }) => { result.steps[1].error = { message: "Fixture failure" }; },
    ({ result }) => { result.retry = 1; },
    ({ report }) => { report.stats.skipped = 1; },
  ]) {
    const fixture = browserReport();
    alter(fixture);
    assert.throws(() => checkAcademyBrowserReport(fixture));
  }
});
