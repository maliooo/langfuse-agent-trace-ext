/**
 * Resilient image retry policy and concurrency-paced scheduler.
 * Pure, dependency-free helper shared by Viewer UI and unit tests.
 */

export const IMG_AUTO_RETRY_DELAYS_MS = Object.freeze([700, 1800, 3500]);
export const LIGHTBOX_AUTO_RETRY_DELAYS_MS = Object.freeze([600, 1600]);

/**
 * Compute retry delay with bounded symmetric jitter to prevent retry stampedes
 * when multiple images fail together during a brief network hiccup.
 */
export function computeRetryDelayMs(
  attemptIndex,
  delaysMs = IMG_AUTO_RETRY_DELAYS_MS,
  { jitterRatio = 0.2, randFn = Math.random } = {},
) {
  const list = Array.isArray(delaysMs) && delaysMs.length > 0 ? delaysMs : IMG_AUTO_RETRY_DELAYS_MS;
  const idx = Math.max(0, Math.min(list.length - 1, Math.floor(Number(attemptIndex) || 0)));
  const base = Math.max(0, Number(list[idx]) || 0);
  if (base === 0) return 0;
  const ratio = Math.max(0, Math.min(0.5, Number(jitterRatio) || 0));
  if (ratio === 0) return Math.round(base);
  const r = typeof randFn === 'function' ? Number(randFn()) : 0.5;
  const clampedR = Number.isFinite(r) ? Math.max(0, Math.min(1, r)) : 0.5;
  const factor = 1 + (clampedR * 2 - 1) * ratio;
  return Math.max(1, Math.round(base * factor));
}

/**
 * Concurrency-bounded retry scheduler with delay timers, early runNow(), and full cancellation.
 * Prevents 20+ simultaneously failing images from re-stampeding the server/CDN all at once.
 */
export function createPacedRetryQueue({
  concurrency = 3,
  scheduleTimer = (fn, ms) => setTimeout(fn, ms),
  cancelTimer = (id) => clearTimeout(id),
} = {}) {
  const maxConcurrent = Math.max(1, Math.floor(Number(concurrency) || 3));
  const delayedEntries = new Set();
  const readyQueue = [];
  let activeCount = 0;

  function drain() {
    while (activeCount < maxConcurrent && readyQueue.length > 0) {
      const entry = readyQueue.shift();
      if (!entry || entry.cancelled) continue;
      if (typeof entry.isAlive === 'function' && !entry.isAlive()) {
        entry.cancelled = true;
        continue;
      }
      activeCount++;
      Promise.resolve()
        .then(() => entry.task())
        .catch(() => {})
        .finally(() => {
          activeCount = Math.max(0, activeCount - 1);
          drain();
        });
    }
  }

  function promote(entry) {
    if (!entry || entry.cancelled || entry.promoted) return;
    entry.promoted = true;
    if (entry.timerId !== null) {
      cancelTimer(entry.timerId);
      entry.timerId = null;
    }
    delayedEntries.delete(entry);
    if (typeof entry.isAlive === 'function' && !entry.isAlive()) {
      entry.cancelled = true;
      return;
    }
    readyQueue.push(entry);
    drain();
  }

  function enqueue({ delayMs = 0, isAlive = null, task }) {
    if (typeof task !== 'function') {
      return { cancel() {}, runNow() {} };
    }
    const entry = {
      task,
      isAlive,
      timerId: null,
      promoted: false,
      cancelled: false,
    };
    const safeDelay = Math.max(0, Number(delayMs) || 0);
    if (safeDelay === 0) {
      promote(entry);
    } else {
      delayedEntries.add(entry);
      entry.timerId = scheduleTimer(() => {
        entry.timerId = null;
        promote(entry);
      }, safeDelay);
    }
    return {
      cancel() {
        if (entry.cancelled) return;
        entry.cancelled = true;
        if (entry.timerId !== null) {
          cancelTimer(entry.timerId);
          entry.timerId = null;
        }
        delayedEntries.delete(entry);
        const idx = readyQueue.indexOf(entry);
        if (idx >= 0) readyQueue.splice(idx, 1);
      },
      runNow() {
        if (entry.cancelled) return;
        promote(entry);
      },
    };
  }

  function cancelAll() {
    for (const entry of Array.from(delayedEntries)) {
      entry.cancelled = true;
      if (entry.timerId !== null) {
        cancelTimer(entry.timerId);
        entry.timerId = null;
      }
    }
    delayedEntries.clear();
    for (const entry of readyQueue) {
      entry.cancelled = true;
    }
    readyQueue.length = 0;
  }

  function stats() {
    return {
      delayed: delayedEntries.size,
      queued: readyQueue.length,
      active: activeCount,
    };
  }

  return { enqueue, cancelAll, stats };
}
