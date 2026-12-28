// When this person last did something on the page: a click, a key, or audio playing.
// An open but forgotten tab must not keep a GPU on (a staff tab held one for 94 min, 2026-12-28).
const EVENTS = ['pointerdown', 'keydown', 'play', 'timeupdate'];

export function createActivityWatch({ target = globalThis.window, now = () => Date.now() } = {}) {
  let last = now();
  let waiting = null;
  const onEvent = () => {
    last = now();
    const run = waiting;
    waiting = null;
    run?.();
  };
  // Capture: play/timeupdate do not bubble.
  EVENTS.forEach((name) => target?.addEventListener(name, onEvent, true));
  return {
    idleMs: () => now() - last,
    /** Runs `fn` once, at the next sign of use. */
    onNextUse(fn) { waiting = fn; },
    stop() {
      waiting = null;
      EVENTS.forEach((name) => target?.removeEventListener(name, onEvent, true));
    },
  };
}
