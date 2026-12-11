/**
 * In-memory single-user state for the local web app.
 * - current MindStudio thread_id
 * - priming status (Promise-based gate)
 * - running job registry (AsyncGenerator + cancel flag)
 * - busy flag (only one turn at a time)
 */
const { v4: uuidv4 } = require('uuid');

class CancelToken {
  constructor() {
    this.cancelled = false;
  }
  cancel() {
    this.cancelled = true;
  }
}

class Job {
  constructor(id) {
    this.id      = id;
    this.cancel  = new CancelToken();
    // SSE queue — array of pending events, drained by the stream endpoint
    this._queue  = [];
    this._resolve = null;   // waiting reader
    this._done   = false;
  }

  /** Push an event into the queue */
  push(ev) {
    if (this._resolve) {
      const res = this._resolve;
      this._resolve = null;
      res({ value: ev, done: false });
    } else {
      this._queue.push(ev);
    }
  }

  /** Mark stream as finished */
  finish() {
    this._done = true;
    if (this._resolve) {
      this._resolve({ value: null, done: true });
      this._resolve = null;
    }
  }

  /** Async iterator for SSE endpoint */
  [Symbol.asyncIterator]() {
    const self = this;
    return {
      next() {
        if (self._queue.length > 0) {
          return Promise.resolve({ value: self._queue.shift(), done: false });
        }
        if (self._done) {
          return Promise.resolve({ value: null, done: true });
        }
        return new Promise(resolve => {
          self._resolve = resolve;
        });
      },
      return() {
        return Promise.resolve({ done: true });
      },
    };
  }
}

class AppState {
  constructor() {
    // ── thread ─────────────────────────────────────────────
    this._threadId = null;

    // Priming gate: null = not started, Promise = in-progress or done
    this._primingPromise = null;
    this._primingDone    = false;

    // ── busy flag ──────────────────────────────────────────
    this._busy = false;

    // ── jobs ───────────────────────────────────────────────
    this._jobs = new Map();
  }

  // ── Thread ───────────────────────────────────────────────
  setThread(tid) { this._threadId = tid; }
  getThread()    { return this._threadId; }

  // ── Priming gate ─────────────────────────────────────────
  /**
   * Start priming: returns a function to call when priming is done.
   * Consumers call waitForPriming() which resolves when done.
   */
  startPriming() {
    this._primingDone = false;
    let resolveFn;
    this._primingPromise = new Promise(res => { resolveFn = res; });
    return () => {
      this._primingDone = true;
      resolveFn();
    };
  }

  /** Mark priming as already complete (e.g. restored from history) */
  setPrimingDone() {
    this._primingDone = true;
    this._primingPromise = Promise.resolve();
  }

  /** Wait up to `timeoutMs` for priming to complete */
  async waitForPriming(timeoutMs = 60000) {
    if (this._primingDone || !this._primingPromise) return true;
    let timer;
    const timeout = new Promise((_, rej) => {
      timer = setTimeout(() => rej(new Error('Priming timeout')), timeoutMs);
    });
    try {
      await Promise.race([this._primingPromise, timeout]);
      clearTimeout(timer);
      return true;
    } catch (_) {
      clearTimeout(timer);
      return false;
    }
  }

  // ── Busy flag ─────────────────────────────────────────────
  tryAcquireBusy() {
    if (this._busy) return false;
    this._busy = true;
    return true;
  }
  releaseBusy() { this._busy = false; }
  isBusy()      { return this._busy; }

  // ── Jobs ──────────────────────────────────────────────────
  newJob() {
    const id  = uuidv4().replace(/-/g, '');
    const job = new Job(id);
    this._jobs.set(id, job);
    return job;
  }

  getJob(id) { return this._jobs.get(id) || null; }

  dropJob(id) { this._jobs.delete(id); }
}

// Process-global singleton (single-user local tool)
const STATE = new AppState();

module.exports = { STATE, Job, CancelToken };