// Docker 29's containerd store distinguishes a runnable local index ID from
// a platform manifest ID. image inspect --platform returns the latter. Pin the
// runnable ID from the exact named reference, preserving digest verification.
export function localImageId(command, reference) {
  const [repository, expectedDigest] = reference.split("@");
  if (!repository || reference.split("@").length > 2 ||
      (expectedDigest && !/^sha256:[0-9a-f]{64}$/u.test(expectedDigest))) throw new Error("Local image reference required");
  const listing = command("docker", ["image", "ls", "--digests", "--no-trunc", "--filter", `reference=${repository}`, "--format", "{{json .}}"]);
  const records = listing.trim() ? listing.trim().split("\n").map((line) => JSON.parse(line)) : [];
  const ids = new Set(records.filter((item) => expectedDigest
    ? item.Repository === repository && item.Digest === expectedDigest
    : `${item.Repository}:${item.Tag}` === repository).map((item) => item.ID));
  if (ids.size !== 1 || !/^sha256:[0-9a-f]{64}$/u.test([...ids][0] ?? "") || /^sha256:0+$/u.test([...ids][0])) {
    throw new Error("Exact cached image identity required");
  }
  return [...ids][0];
}

// A container can restart while retaining its ID. Bind the stop to the actual
// process that was observed running and, on a second read, to the same exit.
export function verifyCleanContainerStop(running, stopped, expectedFinishedAt) {
  const state = stopped?.state;
  const started = Date.parse(running?.startedAt), finished = Date.parse(state?.FinishedAt);
  if (running?.running !== true || !/^(?!0+$)[a-f0-9]{64}$/u.test(running.containerId ?? "") ||
    typeof running.reference !== "string" || running.reference.length === 0 ||
    stopped?.containerId !== running.containerId || stopped.reference !== running.reference ||
    state?.Running !== false || state.ExitCode !== 0 || state.OOMKilled !== false ||
    state.StartedAt !== running.startedAt || !Number.isFinite(started) || started <= 0 ||
    !Number.isFinite(finished) || finished < started ||
    (expectedFinishedAt !== undefined && state.FinishedAt !== expectedFinishedAt)) {
    throw new Error("Published exact process failed graceful stop verification");
  }
  return state.FinishedAt;
}
