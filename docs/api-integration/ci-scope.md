# CI triggers and required checks

Use the successful CI run for the exact revision of each repository on `main`. The [source verifier](../../ops/platform/release-inputs.mjs) checks the branch head, workflow, run attempt and [required jobs](../../ops/platform/source-policy.mjs). Any skipped job on that run invalidates release evidence. A manual CI dispatch requests full qualification. Successful main push CI can trigger candidate publication once [automatic intake](automatic-release-coordination-setup.md) is enabled.

| Repository           | Pull requests                                                                                                                                                             | Pushes to main and staging                                                                                                                  |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| Frontend             | Omit the Next.js build and Playwright matrix only for an isolated change to reviewed Markdown or the two writer transfer files. Keep the final result check.              | Run the build and all three browsers. Run platform tests and select image steps using the [image rules](release-policy.md#ci-image-checks). Every main push produces its PostgreSQL 18 migration schema summary. |
| Course and Community | Run quality and PostgreSQL first. Omit native containers only when both merge parents match the PR and the diff contains only recognized docs, tests or Prometheus rules. | Require quality, PostgreSQL and native container qualification. Only main pushes and main CI dispatches publish and verify private schemas. |

An unknown or mixed path, a deletion of application code, an empty diff or missing history requires application checks. The frontend compares the PR head to its merge base. Each API compares the tested merge to the base revision. Both sides of a rename count. Changes to a workflow run the application checks.

## Checks retained on every change

- The frontend runs contract checks, the isolated PostgreSQL 18 single-writer rehearsal, migration and upgrade fixtures, quality checks and dependency audits. The script suite includes the security dependency tests and installed fork verification. The two source suites share one coverage report. The first runs without database settings. The second uses the disposable PostgreSQL service. All six critical branch coverage thresholds still apply.
- The APIs run their integration and rollback checks against disposable PostgreSQL databases. The hosted runtime build can import the shared Node layer from sibling image caches. Private runners use only the reviewed local cache. A cache hit never substitutes for image verification or scanning.
- Community compares its contract with Course on every PR and main push because the other repository can change independently. Course retains its path-specific comparison and separate release gate. Deployed E2E and load certification keep their existing manual or scheduled triggers.

## Why these changes

The [frontend PR sample](https://github.com/princessdardan/lash-her-frontend/actions/runs/50150870422) spent almost 11 minutes in the longest browser job. Source and database suites also ran separately before coverage repeated them. The [main sample](https://github.com/princessdardan/lash-her-frontend/actions/runs/50155362086) included recovery fixtures that exercise a different failure path from unit tests. Keep those fixtures for affected images and manual qualification.

Sampled API PRs spent over three hours each on native container jobs, mostly building the first image. The same work on main also produces revision-specific schema evidence. Skipping it there would prevent that revision from qualifying for release. Commits with runtime, dependency, migration or contract changes still need the full builds. Cache eviction can make these builds slow.
