import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildLine, positionOf, stopForPath, STOPS } from './superLine.js';

const NOW = '2026-11-23T03:00:00.000Z';
const at = (minutesFromNow) => new Date(Date.parse(NOW) + minutesFromNow * 60_000).toISOString();
const job = (fields) => ({ id: fields.id || 'j1', ownerEmail: 'a@x.com', ownerName: 'A', attempt: 1, createdAt: at(-600), feedback: [], ...fields });
const slot = (fields) => ({ id: 's1', assigneeEmail: 'a@x.com', assigneeName: 'A', status: 'published', kind: 'recording', start: at(60), end: at(120), ...fields });
const place = (fields) => positionOf({ jobs: [], recordingSlots: [], testSlots: [], now: Date.parse(NOW), ...fields });

test('stop 5 is "Assign test slot", never "book"', () => {
  assert.equal(STOPS[4].label, 'Assign test slot');
});

test('an upcoming draft recording session waits on you at stop 1', () => {
  const position = place({ recordingSlots: [slot({ status: 'draft' })] });
  assert.equal(position.stop, 'book');
  assert.equal(position.alert, true);
});

test('a published upcoming session is at stop 1 without an alert', () => {
  assert.deepEqual([place({ recordingSlots: [slot()] }).stop, place({ recordingSlots: [slot()] }).alert], ['book', false]);
});

test('a session that ended with no upload asks you to upload audio', () => {
  const position = place({ recordingSlots: [slot({ start: at(-120), end: at(-60) })] });
  assert.equal(position.stop, 'record');
  assert.equal(position.alert, true);
});

test('a session in progress is at stop 2 without an alert', () => {
  const position = place({ recordingSlots: [slot({ start: at(-10), end: at(50) })] });
  assert.deepEqual([position.stop, position.alert, position.note], ['record', false, 'Recording now']);
});

test('a job created after the session places the person by the job', () => {
  const position = place({ recordingSlots: [slot({ start: at(-700), end: at(-640) })], jobs: [job({ status: 'queued' })] });
  assert.equal(position.stop, 'train');
});

test('review and failed jobs wait on you at quality check', () => {
  assert.equal(place({ jobs: [job({ status: 'review' })] }).stop, 'qc');
  assert.equal(place({ jobs: [job({ status: 'failed' })] }).alert, true);
});

test('approved without a slot waits on you at stop 5', () => {
  const position = place({ jobs: [job({ status: 'approved' })] });
  assert.deepEqual([position.stop, position.alert], ['assign', true]);
});

test('scheduled: live slot is testing now, feedback means done', () => {
  const live = [slot({ kind: 'test', start: at(-5), end: at(15) })];
  assert.equal(place({ jobs: [job({ status: 'scheduled' })], testSlots: live }).note, 'Testing now');
  const done = place({ jobs: [job({ status: 'scheduled', feedback: [{ email: 'A@x.com', at: at(-1) }] })] });
  assert.equal(done.done, true);
});

test('approved with a test slot moves on: drafted, upcoming, now, over (slot from the server, ended ones too)', () => {
  const withSlot = (testSlot) => place({ jobs: [job({ status: 'approved', testSlot })] });
  assert.deepEqual([withSlot({ status: 'draft', start: at(30), end: at(90) }).stop, withSlot({ status: 'draft', start: at(30), end: at(90) }).alert], ['assign', true]);
  assert.deepEqual([withSlot({ status: 'published', start: at(30), end: at(90) }).stop, withSlot({ status: 'published', start: at(30), end: at(90) }).note], ['test', 'Test slot']);
  assert.equal(withSlot({ status: 'published', start: at(-30), end: at(30) }).note, 'Testing now');
  assert.deepEqual([withSlot({ status: 'published', start: at(-90), end: at(-30) }).note, withSlot({ status: 'published', start: at(-90), end: at(-30) }).alert], ['Slot over · no feedback yet', false]);
  // The overview's own (upcoming) slots still count when the job has none attached.
  assert.equal(place({ jobs: [job({ status: 'approved' })], testSlots: [slot({ kind: 'test', start: at(-5), end: at(15) })] }).note, 'Testing now');
});

test('a new slot after feedback puts them back on the line', () => {
  const reopened = place({ jobs: [job({ status: 'approved', feedback: [{ email: 'a@x.com', at: at(-60) }], testingReopenedAt: at(-10), testSlot: { status: 'published', start: at(20), end: at(40) } })] });
  assert.deepEqual([reopened.stop, reopened.note, reopened.done], ['test', 'Test slot', undefined]);
});

test('buildLine counts alerts, labels badges and picks quality check as next', () => {
  const overview = {
    now: NOW,
    jobs: [
      job({ id: 'r1', ownerEmail: 'r@x.com', ownerName: 'R', status: 'review' }),
      job({ id: 'p1', ownerEmail: 'p@x.com', ownerName: 'P', status: 'approved' }),
      job({ id: 't1', ownerEmail: 't@x.com', ownerName: 'T', status: 'training' }),
      job({ id: 'c1', ownerEmail: 'c@x.com', ownerName: 'C', status: 'cancelled' }),
    ],
    slots: [slot({ assigneeEmail: 'd@x.com', assigneeName: 'D', status: 'draft' })],
  };
  const line = buildLine(overview);
  assert.equal(line.alertTotal, 3);
  assert.equal(line.stops.qc.badge, '1 to review');
  assert.equal(line.stops.book.badge, '1 draft');
  assert.equal(line.stops.train.badge, '1');
  assert.equal(line.next.key, 'qc');
  assert.deepEqual(line.next.names, ['R']);
  assert.equal(line.riders.find((rider) => rider.email === 'c@x.com'), undefined, 'a withdrawn run with nothing booked is off the line');
  assert.equal(line.riders[0].alert, true);
});

test('stopForPath maps console routes to stops', () => {
  assert.equal(stopForPath('/review/abc'), 'qc');
  assert.equal(stopForPath('/schedule'), 'assign');
  assert.equal(stopForPath('/record'), 'record');
  assert.equal(stopForPath('/'), '');
});

test('a person reset after a finished run is off the line until booked again', () => {
  const job = { id: 'j', ownerEmail: 'a@x', status: 'approved', createdAt: '2026-11-20T00:00:00Z', recordingReopened: true, feedback: [] };
  const position = positionOf({ jobs: [job], recordingSlots: [], testSlots: [], now: Date.parse('2026-11-24T00:00:00Z') });
  assert.equal(position, null);
  const session = { kind: 'recording', status: 'published', start: '2026-11-25T01:00:00Z', end: '2026-11-25T02:00:00Z' };
  assert.equal(positionOf({ jobs: [job], recordingSlots: [session], testSlots: [], now: Date.parse('2026-11-24T00:00:00Z') }).stop, 'book');
});

test('the real stage beats a later booking: QC stays QC', () => {
  const job = { id: 'j', ownerEmail: 'a@x', status: 'review', attempt: 1, createdAt: '2026-11-30T04:00:00Z', feedback: [] };
  const session = { kind: 'recording', status: 'published', start: '2026-11-30T05:00:00Z', end: '2026-11-30T06:00:00Z' };
  const position = positionOf({ jobs: [job], recordingSlots: [session], testSlots: [], now: Date.parse('2026-11-30T05:30:00Z') });
  assert.equal(position.stop, 'qc');
});

test('recorded -> withdrawn -> to record -> booked again -> recorded again', () => {
  const at = (hour) => `2026-11-30T${String(hour).padStart(2, '0')}:00:00Z`;
  const first = { kind: 'recording', status: 'published', start: at(1), end: at(2) };
  const withdrawn = { id: 'j1', ownerEmail: 'a@x', status: 'cancelled', createdAt: at(3), feedback: [] };
  const now = Date.parse(at(4));
  const where = (jobs, sessions) => positionOf({ jobs, recordingSlots: sessions, testSlots: [], now });
  assert.equal(where([withdrawn], [first]), null, 'the old session was used up: off the line');
  const second = { kind: 'recording', status: 'published', start: at(5), end: at(6) };
  assert.deepEqual([where([withdrawn], [first, second]).stop, where([withdrawn], [first, second]).note], ['book', 'Session']);
  const again = { id: 'j2', ownerEmail: 'a@x', status: 'queued', attempt: 1, createdAt: at(7), feedback: [] };
  assert.equal(positionOf({ jobs: [withdrawn, again], recordingSlots: [first, second], testSlots: [], now: Date.parse(at(8)) }).stop, 'train');
});
