// Only call for detached process groups created by this CLI. A group signal reaches each member
// individually. If a shell's foreground command dies first, the shell can advance to its next write.
// Suspend the whole group before killing it, including tools that ignore a normal termination request.
export function terminateGroup(pid: number) {
  if (!Number.isSafeInteger(pid) || pid < 2 || pid === process.pid) throw Error('Invalid child process group.');
  try {
    process.kill(-pid, 'SIGSTOP');
    // Keep the STOP/KILL pair together even if the caller is itself interrupted during cleanup.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ESRCH') throw e;
  } finally {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ESRCH') throw e;
    }
  }
}
