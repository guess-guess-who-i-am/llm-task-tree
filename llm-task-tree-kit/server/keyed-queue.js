// Independent peer consultations used to run strictly one after another: each
// one pays an answer turn, a continuation turn and two persists before the next
// starts. Nothing about them is inherently ordered. What must stay ordered is
// anything touching the same branch context: a branch cannot answer two
// questions or continue itself twice at the same moment.
//
// So run every request concurrently, taking a per-task lock on both endpoints.
// Two requests that share a source or a target still serialize; unrelated pairs
// overlap, which is where the wall-clock comes from.
export function createKeyedQueue() {
  const chains = new Map();
  return {
    // Runs `operation` after every earlier operation holding any of `keys`.
    run(keys, operation) {
      const unique = [...new Set(keys.filter(Boolean))];
      if (!unique.length) return Promise.resolve().then(operation);
      const previous = unique.map(key => chains.get(key) || Promise.resolve());
      // Every participant waits for all the locks it needs to be free, then
      // installs its own tail on each before any awaits inside it can run.
      const start = Promise.all(previous).catch(() => {});
      const tail = start.then(operation);
      const settled = tail.catch(() => {});
      for (const key of unique) {
        chains.set(key, settled);
        // Drop a chain once it is the tail and has settled, so a long run does
        // not retain one dead promise per task it ever touched.
        settled.then(() => { if (chains.get(key) === settled) chains.delete(key); });
      }
      return tail;
    },
    get size() { return chains.size; }
  };
}

// A branch pair is "related" when either endpoint is busy; the lock keys are
// exactly the endpoints, so this is what the queue enforces by construction.
export function peerRelayLocks({ source, request }) {
  return [source?.taskId, request?.toTaskId];
}
