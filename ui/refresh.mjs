// Controlled automatic refresh (ADR-004 section 9, AC-B13).
//
// At most one timer exists at any time. The controller decides when a cycle
// may run (`canRun`: connected, not disposed, visible, nothing in flight) and
// re-arms the scheduler when a cycle settles, so a new cycle is never started
// while another one runs. Failed cycles back off exponentially from the base
// interval (10 s → 20 s → 40 s … capped at 120 s); a successful cycle resets
// the delay. Timers are injectable so tests drive them deterministically.

export const AUTO_REFRESH_MS = 10_000;
export const AUTO_REFRESH_MAX_MS = 120_000;

/** Delay before the next automatic cycle after `failures` consecutive failed cycles. */
export function backoffDelay(failures, baseMs = AUTO_REFRESH_MS, maxMs = AUTO_REFRESH_MAX_MS) {
  if (!(failures > 0)) return baseMs;
  return Math.min(baseMs * 2 ** Math.min(failures, 16), maxMs);
}

export function createAutoRefresh({ timers, baseMs = AUTO_REFRESH_MS, maxMs = AUTO_REFRESH_MAX_MS, enabled = true, canRun, onFire, onChange = () => {} }) {
  let timer = null;
  let failures = 0;
  let on = enabled;
  let base = baseMs;

  const clear = () => {
    if (timer !== null) { timers.clearTimeout(timer); timer = null; }
  };

  const scheduler = {
    get enabled() { return on; },
    get failures() { return failures; },
    get armed() { return timer !== null; },
    get delay() { return backoffDelay(failures, base, Math.max(maxMs, base)); },
    /** (Re)starts the countdown when allowed; otherwise leaves no timer behind. */
    arm() {
      clear();
      if (on && canRun()) {
        timer = timers.setTimeout(() => {
          timer = null;
          if (on && canRun()) onFire(); else onChange();
        }, scheduler.delay);
      }
      onChange();
    },
    /** Cancels the countdown (cycle started, hidden, disconnected, disposed). */
    stop() {
      clear();
      onChange();
    },
    setEnabled(value) {
      on = Boolean(value);
      if (on) scheduler.arm(); else scheduler.stop();
    },
    /** Changes the base interval (preferences); a pending countdown restarts with it. */
    setBase(ms) {
      if (ms === base) return;
      base = ms;
      if (timer !== null) scheduler.arm(); else onChange();
    },
    succeeded() { failures = 0; },
    failed() { failures += 1; }
  };
  return scheduler;
}
