import { spawnSync } from "node:child_process";
import { closeSync, constants, fstatSync, lstatSync, openSync } from "node:fs";

const path = "/run/lock/lash-her-release.lock";

/** Hold the same Linux open-file-description lock used by release.py and
 * the host watchdog. The child inherits the descriptor, not a command from
 * the release request. The parent retains it through every async operation. */
export async function withProductionReleaseLock(work) {
  if (process.platform !== "linux" || process.geteuid() !== 0) throw new Error("Reviewed production release host required");
  const fd = openSync(path, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  try {
    const held = fstatSync(fd, { bigint: true });
    const verify = () => {
      const current = lstatSync(path, { bigint: true });
      if (!current.isFile() || held.uid !== 0n || current.uid !== 0n || current.nlink !== 1n ||
        (current.mode & 0o022n) !== 0n || held.dev !== current.dev || held.ino !== current.ino) {
        throw new Error("Production release lock was replaced");
      }
    };
    verify();
    const locked = spawnSync("/usr/bin/flock", ["--exclusive", "--nonblock", "3"], {
      stdio: ["ignore", "ignore", "ignore", fd], timeout: 5000,
    });
    if (locked.status !== 0) throw new Error("Another production release or watchdog holds the lock");
    verify();
    // The lock's inode is checked again at every step. The descriptor itself
    // is available only to trusted local adapters using inherited lock scope.
    return await work(Object.freeze({ fd, verify }));
  } finally { closeSync(fd); }
}
