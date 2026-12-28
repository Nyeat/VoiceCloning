import test from 'node:test';
import assert from 'node:assert/strict';
import { createActivityWatch } from './userActivity.js';

test('idle time grows until someone uses the page, then the waiting check runs once', () => {
  let time = 0;
  let runs = 0;
  const target = new EventTarget();
  const watch = createActivityWatch({ target, now: () => time });
  time = 11 * 60_000;
  assert.equal(watch.idleMs(), 11 * 60_000);
  watch.onNextUse(() => { runs += 1; });
  target.dispatchEvent(new Event('keydown'));
  target.dispatchEvent(new Event('keydown'));
  assert.equal(runs, 1);
  assert.equal(watch.idleMs(), 0);
  watch.onNextUse(() => { runs += 1; });
  watch.stop();
  target.dispatchEvent(new Event('pointerdown'));
  assert.equal(runs, 1, 'nothing runs after the page closes');
});
