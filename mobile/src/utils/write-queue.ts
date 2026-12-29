/**
 * Serializes async tasks one after another so SQLite transactions never overlap
 * on a shared database handle, even when an earlier write rejects.
 */
export function createWriteQueue() {
  let chain: Promise<void> = Promise.resolve();

  return function enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = chain.then(task, task);
    chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };
}
