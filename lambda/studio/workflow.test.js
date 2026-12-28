import test from 'node:test';
import assert from 'node:assert/strict';
import * as wf from './workflow.js';
import { validatePronunciation } from './pronunciation.js';

const T0 = Date.parse('2026-11-20T01:00:00Z');
const MIN = 60_000;

function job(state, id, owner, queuedAtMin) {
  const created = wf.createJob(state, { id, ownerEmail: owner, expName: `${id}-voice`, now: T0 });
  created.status = 'queued';
  created.queuedAt = new Date(T0 + queuedAtMin * MIN).toISOString();
  return created;
}

// A test slot is only booked for someone with an approved voice (owner 2026-12-04).
function approved(state, ...owners) {
  for (const owner of owners) {
    const set = job(state, `ok-${owner}`, owner, 0);
    set.status = 'approved'; set.approvedExpName = `ok-${owner}`;
  }
}

test('queue keeps one lecturer\'s recordings together, then the next lecturer', () => {
  const state = wf.emptyState();
  job(state, 'a1', 'a@ntu.edu.sg', 0);
  job(state, 'b1', 'b@ntu.edu.sg', 1);
  job(state, 'a2', 'a@ntu.edu.sg', 2);
  assert.deepEqual(wf.orderQueue(state.jobs).map((j) => j.id), ['a1', 'a2', 'b1']);
});

test('estimates chain one job after another and skip booked slots', () => {
  const state = wf.emptyState();
  job(state, 'a1', 'a@ntu.edu.sg', 0);
  job(state, 'b1', 'b@ntu.edu.sg', 1);
  state.slots.push({ id: 's', assigneeEmail: 'x@ntu.edu.sg', status: 'published', start: new Date(T0 + 30 * MIN).toISOString(), end: new Date(T0 + 90 * MIN).toISOString() });
  const [first, second] = wf.estimateQueue(state, { now: T0, env: {} });
  assert.equal(first.finishAt, new Date(T0 + 30 * MIN).toISOString());
  // b1 would start at T0+30 inside the slot, so it waits for the slot to end.
  assert.equal(second.startAt, new Date(T0 + 90 * MIN).toISOString());
  assert.equal(second.finishAt, new Date(T0 + 120 * MIN).toISOString());
});

test('nothing trains while a slot holds the GPU or another job runs', () => {
  const state = wf.emptyState();
  job(state, 'a1', 'a@ntu.edu.sg', 0);
  state.slots.push({ id: 's', assigneeEmail: 'x@ntu.edu.sg', status: 'published', start: new Date(T0 - MIN).toISOString(), end: new Date(T0 + MIN).toISOString() });
  assert.equal(wf.nextJobToTrain(state, T0), null);
  assert.equal(wf.nextJobToTrain(state, T0 + 2 * MIN).id, 'a1');
  wf.markTrainingStarted(state.jobs[0], { now: T0 });
  job(state, 'b1', 'b@ntu.edu.sg', 1);
  assert.equal(wf.nextJobToTrain(state, T0 + 2 * MIN), null);
});

test('finished runs go to review and teach the ETA', () => {
  const state = wf.emptyState();
  const a = job(state, 'a1', 'a@ntu.edu.sg', 0);
  wf.markTrainingStarted(a, { now: T0 });
  wf.markTrainingFinished(state, a, { ok: true, now: T0 + 42 * MIN });
  assert.equal(a.status, 'review');
  assert.equal(wf.trainingMinutes(state, {}), 42);
});

test('reject retrains a new voice name with a changed recipe', () => {
  const state = wf.emptyState();
  const a = job(state, 'a1', 'a@ntu.edu.sg', 0);
  a.status = 'review';
  wf.reviewJob(a, { decision: 'reject', reasons: ['not-their-voice'], reviewer: 'su@ntu.edu.sg', nextExpName: 'a_2', now: T0 });
  assert.equal(a.status, 'queued');
  assert.equal(a.expName, 'a_2');
  assert.equal(a.sourceExpName, 'a1-voice');
  assert.equal(a.trainingConfig.sovitsEpochs, 12);
  assert.equal(a.attempt, 2);
});

test('retrain recipes differ by reason and honour overrides', () => {
  assert.equal(wf.retrainConfig({}, ['mispronounces']).gptEpochs, 23);
  assert.equal(wf.retrainConfig({}, ['noisy']).sovitsEpochs, 6);
  assert.equal(wf.retrainConfig({}, ['noisy']).skipDenoise, false);
  assert.equal(wf.retrainConfig({ skipDenoise: false }, ['robotic']).skipDenoise, true);
  assert.equal(wf.BASE_TRAINING_CONFIG.skipDenoise, true);
  const generic = wf.retrainConfig({}, []);
  assert.deepEqual([generic.sovitsEpochs, generic.gptEpochs], [10, 20]);
  assert.equal(wf.retrainConfig({}, ['noisy'], { sovitsEpochs: 9 }).sovitsEpochs, 9);
});

test('attempts are capped unless forced', () => {
  const state = wf.emptyState();
  const a = job(state, 'a1', 'a@ntu.edu.sg', 0);
  a.status = 'review';
  a.attempt = wf.MAX_TRAINING_ATTEMPTS;
  assert.throws(() => wf.reviewJob(a, { decision: 'reject', nextExpName: 'x', now: T0 }), /attempts/u);
});

test('one person cannot hold two overlapping slots; different people can share a time', () => {
  const state = wf.emptyState();
  approved(state, 'a@ntu.edu.sg', 'b@ntu.edu.sg', 'c@ntu.edu.sg');
  const at = (min) => new Date(T0 + min * MIN).toISOString();
  const s1 = wf.addSlot(state, { id: 's1', start: at(60), end: at(120), assigneeEmail: 'a@ntu.edu.sg', assigneeName: 'A', actor: 'su', now: T0 });
  // Two people at the same time each get a GPU of their own.
  wf.addSlot(state, { id: 's2', start: at(60), end: at(80), assigneeEmail: 'b@ntu.edu.sg', now: T0 });
  assert.throws(() => wf.addSlot(state, { id: 's3', start: at(90), end: at(150), assigneeEmail: 'A@staff.main.ntu.edu.sg', now: T0 }), (e) => e.code === 'SLOT_CLASH');
  // Recording sessions: the person is optional (a free session); an email that is given must look like one.
  assert.throws(() => wf.addSlot(state, { id: 'r0', kind: 'recording', start: at(60), end: at(120), assigneeEmail: 'asd', now: T0 }), /email/u);
  assert.throws(() => wf.addSlot(state, { id: 'r0', start: at(60), end: at(120), now: T0 }), /test slot is for/u);
  wf.addSlot(state, { id: 'r1', kind: 'recording', start: at(60), end: at(120), assigneeEmail: 'a@ntu.edu.sg', assigneeName: 'A', now: T0 });
  wf.addSlot(state, { id: 'r2', kind: 'recording', start: at(60), end: at(120), assigneeEmail: 'r@gmail.com', assigneeName: 'R', now: T0 });
  assert.equal(s1.status, 'draft');
  let sent = wf.publishSlots(state, T0);
  assert.deepEqual(sent.map((n) => [n.kind, n.email]), [
    ['slotBooked', 'a@ntu.edu.sg'], ['slotBooked', 'b@ntu.edu.sg'], ['recordingBooked', 'a@ntu.edu.sg'], ['recordingBooked', 'r@gmail.com'],
  ]);
  // Re-publishing with no change emails nobody.
  wf.editSlot(state, 's1', {}, T0);
  assert.equal(s1.status, 'published', 'a published test slot stays published while edited');
  assert.equal(s1.pending, null, 'an edit that changes nothing holds nothing');
  assert.deepEqual(wf.publishSlots(state, T0), []);
  // Moving the time emails "changed"; reassigning emails both people.
  wf.editSlot(state, 's1', { start: at(30), end: at(90) }, T0);
  sent = wf.publishSlots(state, T0);
  assert.equal(sent[0].moved, true);
  wf.editSlot(state, 's1', { assigneeEmail: 'c@ntu.edu.sg', assigneeName: 'C' }, T0);
  sent = wf.publishSlots(state, T0);
  assert.deepEqual(sent.map((n) => [n.kind, n.email]), [['slotCancelled', 'a@ntu.edu.sg'], ['slotBooked', 'c@ntu.edu.sg']]);
  // Deleting a slot someone was told about returns them for an email.
  assert.equal(wf.removeSlot(state, 's1').notify.assigneeEmail, 'c@ntu.edu.sg');
});

test('a recording session may be free (no person) and run by several staff', () => {
  const state = wf.emptyState();
  approved(state, 'a@ntu.edu.sg');
  const at = (min) => new Date(T0 + min * MIN).toISOString();
  const free = wf.addSlot(state, { id: 'f1', kind: 'recording', start: at(60), end: at(120), hostNames: ['Dr Tan', ' dr tan ', 'Ms Lee', ''], now: T0 });
  assert.equal(free.assigneeEmail, '');
  assert.deepEqual(free.hostNames, ['Dr Tan', 'Ms Lee']);
  assert.equal(free.hostName, 'Dr Tan, Ms Lee');
  // Two free sessions at the same time never clash; a name without an email is kept.
  wf.addSlot(state, { id: 'f2', kind: 'recording', start: at(60), end: at(120), assigneeName: 'Walk-in', now: T0 });
  // A free session publishes without emailing anyone.
  assert.deepEqual(wf.publishSlots(state, T0), []);
  // Filling the person in later books it; clearing it frees it again.
  wf.editSlot(state, 'f1', { assigneeEmail: 'r@gmail.com', assigneeName: 'R', hostNames: ['Ms Lee'] }, T0);
  assert.deepEqual([state.slots[0].assigneeEmail, state.slots[0].hostName], ['r@gmail.com', 'Ms Lee']);
  // Ms Lee has no free time under it, so there is nothing for her to confirm.
  assert.equal(wf.awaitsHost(state, state.slots[0]), false);
  assert.deepEqual(wf.publishSlots(state, T0).map((n) => [n.kind, n.email]), [['recordingBooked', 'r@gmail.com']]);
  wf.editSlot(state, 'f1', { assigneeEmail: '', assigneeName: '' }, T0);
  assert.deepEqual(wf.publishSlots(state, T0).map((n) => [n.kind, n.email]), [['recordingCancelled', 'r@gmail.com']]);
  // An old single hostName still reads as a one-person list.
  wf.editSlot(state, 'f2', { hostName: 'Dr Wong' }, T0);
  assert.deepEqual(state.slots[1].hostNames, ['Dr Wong']);
  // Test slots still need a person.
  assert.throws(() => wf.editSlot(state, wf.addSlot(state, { id: 't1', start: at(200), end: at(220), assigneeEmail: 'a@ntu.edu.sg', now: T0 }).id, { assigneeEmail: '' }, T0), /person/u);
});

test('a booking goes to whoever free then marked the time first; whole cover beats partial', () => {
  const state = wf.emptyState();
  const at = (min) => new Date(T0 + min * MIN).toISOString();
  const staff = [{ email: 'adam@ntu.edu.sg', name: 'Adam' }, { email: 'teng@ntu.edu.sg', name: 'Teng Yu' }, { email: 'bea@ntu.edu.sg', name: '' }];
  assert.throws(() => wf.addSlot(state, { id: 'x', kind: 'recording', start: at(60), end: at(120), hostNames: ['s'], now: T0, staff }), /not a super user/u);
  wf.addSlot(state, { id: 'part', kind: 'recording', start: at(90), end: at(120), hostNames: ['bea@ntu.edu.sg'], now: T0, staff });
  wf.addSlot(state, { id: 'teng', kind: 'recording', start: at(60), end: at(120), hostNames: ['teng@ntu.edu.sg'], now: T0, staff });
  wf.addSlot(state, { id: 'adam', kind: 'recording', start: at(60), end: at(180), hostNames: ['adam'], now: T0, staff });
  assert.deepEqual(state.slots.map((slot) => slot.hostName), ['bea@ntu.edu.sg', 'Teng Yu', 'Adam'], 'stored by super-user name, else email');
  assert.deepEqual(wf.staffFreeFor(state, { start: at(60), end: at(120) }), ['Teng Yu', 'Adam', 'bea@ntu.edu.sg']);
  const booking = wf.addSlot(state, { id: 'b', kind: 'recording', start: at(60), end: at(120), assigneeEmail: 'lee@gmail.com', now: T0, staff });
  assert.deepEqual(booking.hostNames, ['Teng Yu']);
  assert.equal(state.slots.find((s) => s.id === 'teng').overriddenBy, null, 'the host keeps their own free time');
  assert.deepEqual(['adam', 'part'].map((id) => state.slots.find((s) => s.id === id).overriddenBy?.slotId), ['b', 'b']);
  // Handing it to Adam: Teng Yu's time is overridden instead, and Adam must confirm.
  wf.editSlot(state, 'b', { hostNames: ['Adam'] }, T0, staff);
  assert.equal(state.slots.find((s) => s.id === 'adam').overriddenBy, null);
  assert.equal(state.slots.find((s) => s.id === 'teng').overriddenBy.slotId, 'b');
  assert.equal(booking.hostConfirmedAt, null);
  assert.equal(wf.awaitsHost(state, booking), true, 'Adam has free time under it: he confirms first');
  assert.deepEqual(wf.publishSlots(state, T0, 'b'), [], 'not sent before he confirms');
  wf.confirmHost(state, 'b', T0);
  assert.deepEqual(wf.publishSlots(state, T0, 'b').map((n) => n.email), ['lee@gmail.com']);
  assert.equal(state.slots.find((s) => s.id === 'teng').status, 'draft', 'confirming sends only that booking');
  // Adam is busy now, so the next booking then goes to the next free person.
  assert.deepEqual(wf.staffFreeFor(state, { start: at(90), end: at(120) }), ['bea@ntu.edu.sg', 'Teng Yu']);
});

test('recording sessions never open or close recording: it is open until something is sent', () => {
  const state = wf.emptyState();
  const at = (min) => new Date(T0 + min * MIN).toISOString();
  wf.addSlot(state, { id: 'r1', kind: 'recording', start: at(60), end: at(120), assigneeEmail: 'a@ntu.edu.sg', assigneeName: 'A', now: T0 });
  wf.publishSlots(state, T0);
  assert.equal(wf.recordingAccess(state, { email: 'a@ntu.edu.sg', superuser: false }).reason, 'open');
  assert.equal(wf.recordingAccess(state, { email: 'b@ntu.edu.sg', superuser: false }).reason, 'open', 'no session needed');
  // Once their recordings are sent, recording closes (one voice per person), session or not.
  const sent = job(state, 'a1', 'a@ntu.edu.sg', 0);
  assert.equal(wf.recordingAccess(state, { email: 'A@staff.main.ntu.edu.sg', superuser: false }).allowed, false);
  wf.addSlot(state, { id: 'r2', kind: 'recording', start: at(180), end: at(240), assigneeEmail: 'a@ntu.edu.sg', now: T0 });
  wf.publishSlots(state, T0);
  assert.equal(wf.recordingAccess(state, { email: 'a@ntu.edu.sg', superuser: false }).reason, 'submitted', 'a new session does not reopen it');
  // Only the team reopens it (withdraw / reset).
  sent.recordingReopened = true;
  assert.equal(wf.recordingAccess(state, { email: 'a@ntu.edu.sg', superuser: false }).reason, 'open');
  assert.equal(wf.recordingAccess(state, { email: 'x@ntu.edu.sg', superuser: true }).allowed, true);
});

test('a lecturer tests their approved voices on their own GPU, in their slot or on demand, until feedback', () => {
  const state = wf.emptyState();
  approved(state, 'b@ntu.edu.sg');
  const a = job(state, 'a1', 'a@ntu.edu.sg', 0);
  const a2 = job(state, 'a2', 'a@ntu.edu.sg', 1);
  a.status = 'approved'; a.approvedExpName = 'a';
  a2.status = 'approved'; a2.approvedExpName = 'a_2';
  a2.reviews.push({ at: new Date(T0 + MIN).toISOString() });
  wf.addSlot(state, { id: 's1', start: new Date(T0 + 60 * MIN).toISOString(), end: new Date(T0 + 80 * MIN).toISOString(), assigneeEmail: 'a@ntu.edu.sg', now: T0 });
  wf.addSlot(state, { id: 's2', start: new Date(T0 + 60 * MIN).toISOString(), end: new Date(T0 + 80 * MIN).toISOString(), assigneeEmail: 'b@ntu.edu.sg', now: T0 });
  wf.publishSlots(state, T0);
  const asA = (voiceName, now) => wf.voiceAccess(state, { email: 'A@staff.main.ntu.edu.sg', voiceName, now, superuser: false });
  assert.deepEqual([asA('a', T0).allowed, asA('a', T0).reason], [true, 'on-demand'], 'before the slot: cold start on demand');
  assert.equal(asA('a', T0).slot.id, 's1');
  assert.equal(asA('a', T0 + 61 * MIN).reason, 'in-slot');
  assert.equal(asA('a_2', T0 + 61 * MIN).allowed, true);
  assert.deepEqual([asA('a', T0 + 90 * MIN).allowed, asA('a', T0 + 90 * MIN).reason], [false, 'slots-over'], 'after the last slot: closed (owner 2026-11-30)');
  assert.equal(wf.voiceAccess(state, { email: 'b@ntu.edu.sg', voiceName: 'a', now: T0 + 61 * MIN, superuser: false }).allowed, false);
  assert.equal(wf.voiceAccess(state, { email: 'su@ntu.edu.sg', voiceName: 'other', now: T0 + 61 * MIN, superuser: true }).allowed, true);
  assert.equal(wf.gpuDemand(state, T0 + 31 * MIN), 'slot', 'GPU is wanted 30 min early');
  assert.equal(wf.gpuDemand(state, T0 + 29 * MIN), '');
  assert.deepEqual(wf.gpuHolds(state, T0 + 41 * MIN).map((hold) => hold.slot.id).sort(), ['s1', 's2'], 'one GPU each for two people at 1:40');
  assert.equal(wf.preloadVoiceFor(state, state.slots[0]), 'a_2', 'most recently approved voice is preloaded');
  // Feedback is recorded but never closes testing (owner 2026-11-27).
  wf.addFeedback(a, { email: 'a@ntu.edu.sg', rating: 4, now: T0 + 70 * MIN });
  assert.equal(asA('a', T0 + 71 * MIN).reason, 'in-slot');
  assert.equal(asA('a', T0 + 90 * MIN).reason, 'slots-over');
  assert.equal(asA('a_2', T0 + 71 * MIN).allowed, true);
  assert.equal(wf.lecturerJob(a, null).testingClosedAt, new Date(T0 + 70 * MIN).toISOString());
});

test('a finished slot releases that person\'s GPU at once, unless their next slot is already warming', () => {
  const state = wf.emptyState();
  approved(state, 'a@ntu.edu.sg', 'b@ntu.edu.sg');
  const at = (min) => new Date(T0 + min * MIN).toISOString();
  wf.addSlot(state, { id: 's1', start: at(60), end: at(80), assigneeEmail: 'a@ntu.edu.sg', now: T0 });
  wf.addSlot(state, { id: 's2', start: at(60), end: at(80), assigneeEmail: 'b@ntu.edu.sg', now: T0 });
  wf.addSlot(state, { id: 's3', start: at(120), end: at(140), assigneeEmail: 'b@ntu.edu.sg', now: T0 });
  wf.addSlot(state, { id: 's4', start: at(90), end: at(110), assigneeEmail: 'a@ntu.edu.sg', now: T0 });
  wf.publishSlots(state, T0);
  for (const slot of state.slots) slot.warm = { state: 'READY' };
  // b's next slot is 40 min later: no bridge, b's GPU goes off. a's next slot (10 min later) is already warming.
  assert.deepEqual(wf.slotsToRelease(state, T0 + 81 * MIN).map((slot) => slot.id), ['s2']);
  wf.completeSlot(state, { slotId: 's3', email: 'b@ntu.edu.sg', now: T0 + 125 * MIN });
  assert.deepEqual(wf.slotsToRelease(state, T0 + 126 * MIN).map((slot) => slot.id).sort(), ['s1', 's2', 's3', 's4']);
});

test('slot warm-up uses the coordinator wait start', () => {
  const warm = wf.nextWarmState(null, { state: 'STARTING', waitStartedAt: T0 - 5 * MIN }, T0);
  assert.equal(warm.startedAt, new Date(T0 - 5 * MIN).toISOString());
  assert.equal(warm.estimatedReadyAt, new Date(T0 + 10 * MIN).toISOString());
});

test('super users: bootstrap list is locked, last one cannot be removed', () => {
  const state = wf.emptyState();
  const env = { STUDIO_SUPERUSERS: 'boss@ntu.edu.sg' };
  assert.equal(wf.isSuperuser(state, 'BOSS@staff.main.ntu.edu.sg', env), true);
  wf.addSuperuser(state, { email: 'two@ntu.edu.sg', name: 'Two' }, 'boss@ntu.edu.sg', T0);
  assert.throws(() => wf.addSuperuser(state, { email: 'two@ntu.edu.sg' }, 'x', T0), /already/u);
  assert.throws(() => wf.removeSuperuser(state, 'boss@ntu.edu.sg', 'two@ntu.edu.sg', env), /configuration/u);
  wf.removeSuperuser(state, 'two@ntu.edu.sg', 'boss@ntu.edu.sg', env);
  const solo = wf.emptyState();
  wf.addSuperuser(solo, { email: 'only@ntu.edu.sg' }, 'x', T0);
  assert.throws(() => wf.removeSuperuser(solo, 'only@ntu.edu.sg', 'only@ntu.edu.sg', {}), /At least one/u);
});

test('pronunciation entries are validated', () => {
  assert.deepEqual(validatePronunciation({ word: 'cohesin', arpabet: 'k ow hh iy1 s ih n' }), { word: 'cohesin', arpabet: 'K OW0 HH IY1 S IH0 N', notes: '' });
  assert.throws(() => validatePronunciation({ word: 'x', arpabet: 'QQ' }), /ARPAbet/u);
  assert.throws(() => validatePronunciation({ word: 'x' }), /Give/u);
  assert.equal(validatePronunciation({ word: 'GI bleed', soundsLike: 'gee eye bleed' }).soundsLike, 'gee eye bleed');
});

test('test fixtures show up but never reach the GPU or real lecturers', () => {
  const state = wf.emptyState();
  const fixture = job(state, 'f1', 'queued@voice-studio.test', 0);
  fixture.fixture = true;
  const realJob = job(state, 'r1', 'real@ntu.edu.sg', 5);
  assert.equal(wf.nextJobToTrain(state, T0).id, 'r1', 'a fixture is never dispatched, even first in line');
  const estimates = wf.estimateQueue(state, { now: T0, env: {} });
  assert.deepEqual(estimates.map((entry) => entry.jobId), ['r1', 'f1'], 'fixtures queue behind real jobs');
  realJob.status = 'cancelled';
  assert.equal(wf.gpuDemand(state, T0), '', 'a queued fixture does not start the GPU');
  state.slots.push({ id: 'ts', kind: 'test', fixture: true, status: 'published', assigneeEmail: 'ready@voice-studio.test', start: new Date(T0).toISOString(), end: new Date(T0 + 60 * MIN).toISOString() });
  assert.equal(wf.currentSlot(state, T0 + MIN), null, 'a fixture test slot never holds a GPU');
  assert.deepEqual(wf.gpuHolds(state, T0), []);
});

test('one submission per person: withdrawn or unsent sets do not count', () => {
  const state = wf.emptyState();
  const a = job(state, 'a1', 'a@ntu.edu.sg', 0);
  assert.equal(wf.hasSubmittedVoice(state, 'A@staff.main.ntu.edu.sg'), true);
  a.status = 'cancelled'; // sent back for new recordings
  assert.equal(wf.hasSubmittedVoice(state, 'a@ntu.edu.sg'), false);
});

test('session reminders: recording the day before and on the day, test slot on the day, each once per booking', () => {
  const state = wf.emptyState();
  approved(state, 'b@ntu.edu.sg');
  const start = Date.parse('2026-12-02T06:00:00Z'); // 14:00 SGT
  const iso = (value) => new Date(value).toISOString();
  const now0 = start - 3 * 24 * 60 * MIN;
  wf.addSlot(state, { id: 'rec', kind: 'recording', start: iso(start), end: iso(start + 60 * MIN), assigneeEmail: 'a@ntu.edu.sg', assigneeName: 'A', now: now0 });
  wf.addSlot(state, { id: 'tst', kind: 'test', start: iso(start + 2 * 60 * MIN), end: iso(start + 3 * 60 * MIN), assigneeEmail: 'b@ntu.edu.sg', now: now0 });
  wf.publishSlots(state, now0);
  const due = (now) => wf.sessionRemindersDue(state, now).map((item) => `${item.slot.id}:${item.kind}`).sort();
  assert.deepEqual(due(start - 30 * 60 * MIN - 24 * 60 * MIN), [], 'nothing 24.5 h before');
  assert.deepEqual(due(start - 23 * 60 * MIN), ['rec:day']);
  const mark = (now) => { for (const item of wf.sessionRemindersDue(state, now)) item.slot.reminders = { ...(item.slot.reminders || {}), [item.kind]: item.key }; };
  mark(start - 23 * 60 * MIN);
  assert.deepEqual(due(start - 22 * 60 * MIN), [], 'sent once');
  // 07:00 SGT on the day = 23:00 UTC the day before.
  assert.deepEqual(due(Date.parse('2026-12-01T23:30:00Z')), ['rec:today', 'tst:today']);
  mark(Date.parse('2026-12-01T23:30:00Z'));
  assert.deepEqual(due(start - 30 * MIN), []);
  // Moving the recording session re-arms its reminders.
  wf.findSlot(state, 'rec').start = iso(start + 24 * 60 * MIN);
  assert.deepEqual(due(start + 60 * MIN), ['rec:day'], '23 h before the new time');
});

test('fixtures: only fixture accounts and listed testers see them; other super users see real work only', () => {
  const state = wf.emptyState();
  const at = (min) => new Date(T0 + min * MIN).toISOString();
  wf.addSlot(state, { id: 'real', kind: 'recording', start: at(60), end: at(120), assigneeEmail: 'r@gmail.com', assigneeName: 'R', hostName: 'Dr Tan', now: T0 });
  wf.addSlot(state, { id: 'fake', kind: 'recording', start: at(60), end: at(120), assigneeEmail: 'f@voice-studio.test', assigneeName: 'F', now: T0 });
  wf.findSlot(state, 'fake').fixture = true;
  job(state, 'f1', 'queued@voice-studio.test', 0).fixture = true;
  wf.publishSlots(state, T0);
  const env = { STUDIO_FIXTURE_VIEWERS: 'Tester@Gmail.com' };
  assert.equal(wf.findSlot(state, 'real').hostName, 'Dr Tan');
  const boss = wf.viewFor(state, 'boss@ntu.edu.sg', env);
  assert.deepEqual([boss.jobs.length, boss.slots.map((slot) => slot.id)], [0, ['real']]);
  assert.equal(wf.viewFor(state, 'tester@gmail.com', env).slots.length, 2);
});

test('GPU holds: per person, 30 min warm-up and the whole slot, nothing between slots', () => {
  const state = wf.emptyState();
  approved(state, 'a@ntu.edu.sg', 'b@ntu.edu.sg');
  const at = (min) => new Date(T0 + min * MIN).toISOString();
  const add = (id, start, end, who) => wf.addSlot(state, { id, start: at(start), end: at(end), assigneeEmail: who, now: T0 });
  add('a', 60, 120, 'a@ntu.edu.sg');
  add('a2', 160, 220, 'a@ntu.edu.sg'); // 40 min gap: off between, warms again
  add('a3', 330, 390, 'a@ntu.edu.sg'); // 2 h gap: GPU may stop
  add('b', 60, 80, 'b@ntu.edu.sg');
  wf.publishSlots(state, T0);
  const holds = (min) => wf.gpuHolds(state, T0 + min * MIN).map((h) => `${h.slot.id}:${h.phase}`).sort();
  assert.deepEqual(holds(29), []);
  assert.deepEqual(holds(31), ['a:warmup', 'b:warmup']);
  assert.deepEqual(holds(90), ['a:slot']);
  assert.deepEqual(holds(125), [], 'no bridge: off after the slot');
  assert.deepEqual(holds(135), ['a2:warmup']);
  assert.deepEqual(holds(225), [], 'long gap: released');
  assert.deepEqual(holds(305), ['a3:warmup']);
});

test('slot warm-up state: estimate from the coordinator answer, READY once it speaks', () => {
  const t = T0;
  const boot = wf.nextWarmState(null, { state: 'STARTING', canStartConversation: false, waitStartedAt: t }, t + MIN);
  assert.equal(boot.state, 'STARTING');
  assert.equal(boot.estimatedReadyAt, new Date(t + 15 * MIN).toISOString());
  const still = wf.nextWarmState(boot, { state: 'STARTING', canStartConversation: false }, t + 6 * MIN);
  assert.equal(still.startedAt, boot.startedAt, 'same phase keeps its clock');
  const ready = wf.nextWarmState(still, { state: 'READY', canStartConversation: true }, t + 14 * MIN);
  assert.equal(ready.state, 'READY');
  assert.equal(wf.nextWarmState(ready, { canStartConversation: true }, t + 30 * MIN).readyAt, ready.readyAt);
});

test('jobs from fixture accounts are fixtures', () => {
  const state = wf.emptyState();
  const created = wf.createJob(state, { id: 'p', ownerEmail: 'recording@voice-studio.test', expName: 'x', now: T0 });
  assert.equal(created.fixture, true);
  assert.equal(wf.createJob(state, { id: 'r', ownerEmail: 'a@ntu.edu.sg', expName: 'y', now: T0 }).fixture, undefined);
});

test('a password account is a super user only when listed in STUDIO_PASSWORD_SUPERUSERS', () => {
  const env = { STUDIO_PASSWORD_SUPERUSERS: 'Owner@Gmail.com' };
  assert.equal(wf.passwordSuperuserAllowed('owner@gmail.com', env), true);
  assert.equal(wf.passwordSuperuserAllowed('someone@gmail.com', env), false);
  assert.equal(wf.passwordSuperuserAllowed('owner@gmail.com', {}), false);
});

test('fixed GPU demand: super users testing keeps it on for 30 min after their last use', () => {
  const state = wf.emptyState();
  assert.equal(wf.gpuDemand(state, T0), '');
  state.lastSuperuserTestAt = new Date(T0).toISOString();
  assert.equal(wf.gpuDemand(state, T0 + 29 * MIN), 'testing');
  assert.equal(wf.gpuDemand(state, T0 + 31 * MIN), '');
  state.lastLecturerTestAt = new Date(T0 + 20 * MIN).toISOString();
  assert.equal(wf.gpuDemand(state, T0 + 31 * MIN), 'testing', 'a lecturer chatting with their voice keeps it on too');
  assert.equal(wf.gpuDemand(state, T0 + 51 * MIN), '');
});

test('super-user training settings are sanitized and honoured', () => {
  assert.deepEqual(wf.sanitizeTrainingConfig({ skipDenoise: false, sovitsEpochs: '12', gptEpochs: 99, batchSize: 3, evil: 1 }),
    { skipDenoise: false, sovitsEpochs: 12, batchSize: 3 });
  assert.deepEqual(wf.sanitizeTrainingConfig({ sovitsEpochs: '', gptEpochs: null }), {});
  const state = wf.emptyState();
  const made = wf.createJob(state, { id: 's1', ownerEmail: 'su@ntu.edu.sg', expName: 'su-v', trainingConfig: { skipDenoise: false, gptEpochs: 20 }, now: Date.now() });
  assert.equal(made.trainingConfig.skipDenoise, false);
  assert.equal(made.trainingConfig.gptEpochs, 20);
  assert.equal(made.trainingConfig.sovitsEpochs, wf.BASE_TRAINING_CONFIG.sovitsEpochs);
  // An explicit reviewer choice beats the "noisy" recipe, both ways.
  assert.equal(wf.retrainConfig({}, ['noisy'], { skipDenoise: true }).skipDenoise, true);
  assert.equal(wf.retrainConfig({}, [], { skipDenoise: false, batchSize: 1 }).skipDenoise, false);
  assert.equal(wf.retrainConfig({}, [], { batchSize: 1 }).batchSize, 1);
});

test('editing a published test slot changes nothing live until Publish (owner 2026-11-25)', () => {
  const state = wf.emptyState();
  approved(state, 'a@ntu.edu.sg', 'b@ntu.edu.sg');
  const at = (min) => new Date(T0 + min * MIN).toISOString();
  wf.addSlot(state, { id: 's1', start: at(300), end: at(330), assigneeEmail: 'a@ntu.edu.sg', assigneeName: 'A', now: T0 });
  wf.publishSlots(state, T0);
  const slot = wf.findSlot(state, 's1');
  // Moved earlier and saved: still published at the old time; GPU, reminders, page follow the old time.
  wf.editSlot(state, 's1', { start: at(60), end: at(80) }, T0);
  assert.equal(slot.status, 'published');
  assert.deepEqual([slot.start, slot.end], [at(300), at(330)]);
  assert.deepEqual([slot.pending.start, slot.pending.end], [at(60), at(80)]);
  assert.equal(wf.gpuHolds(state, T0 + 40 * MIN).length, 0, 'no warm-up for the unpublished new time');
  assert.equal(wf.gpuHolds(state, T0 + 271 * MIN).length, 1, 'the published time still warms');
  assert.equal(wf.upcomingSlotFor(state, 'a@ntu.edu.sg', T0).start, at(300), 'the lecturer still sees the published time');
  // A second edit builds on the held one (only the person changes).
  wf.editSlot(state, 's1', { assigneeEmail: 'b@ntu.edu.sg', assigneeName: 'B' }, T0);
  assert.deepEqual([slot.pending.start, slot.pending.assigneeEmail, slot.assigneeEmail], [at(60), 'b@ntu.edu.sg', 'a@ntu.edu.sg']);
  // Discard: back to exactly what is published.
  wf.discardPending(state, 's1');
  assert.equal(slot.pending, null);
  assert.deepEqual(wf.publishSlots(state, T0), [], 'nothing to send after a discard');
  // Publish applies it: new time, warm-up from scratch, the person emailed "moved".
  wf.editSlot(state, 's1', { start: at(60), end: at(80) }, T0);
  slot.warm = { state: 'READY' };
  slot.reminderSentAt = 'x';
  const before = wf.applyPendingEdits(state, T0 + 35 * MIN);
  const sent = wf.publishSlots(state, T0 + 35 * MIN);
  assert.deepEqual(sent.map((n) => [n.kind, n.email, n.moved]), [['slotBooked', 'a@ntu.edu.sg', true]]);
  assert.deepEqual([slot.status, slot.start, slot.pending, slot.warm, slot.reminderSentAt], ['published', at(60), null, null, null]);
  assert.equal(wf.gpuHolds(state, T0 + 35 * MIN).length, 1, 'the new time warms once published');
  assert.equal(wf.gpuToRelease(state, before[0], T0 + 35 * MIN), '', 'same person still held: GPU kept');
  // Moved far later and published: the GPU warming for the old time is given back.
  wf.editSlot(state, 's1', { start: at(600), end: at(620) }, T0 + 35 * MIN);
  slot.warm = { state: 'READY' };
  const later = wf.applyPendingEdits(state, T0 + 36 * MIN);
  wf.publishSlots(state, T0 + 36 * MIN);
  assert.equal(wf.gpuToRelease(state, later[0], T0 + 36 * MIN), 'a@ntu.edu.sg');
  // Moved to just past the warm-up window (starts in 45 min): kept, not stopped and rebooted.
  wf.editSlot(state, 's1', { start: at(36 + 45), end: at(36 + 65) }, T0 + 36 * MIN);
  slot.warm = { state: 'READY' };
  slot.gpuReleasedAt = null;
  const near = wf.applyPendingEdits(state, T0 + 36 * MIN);
  wf.publishSlots(state, T0 + 36 * MIN);
  assert.equal(wf.gpuHolds(state, T0 + 36 * MIN).length, 0, 'not warming yet');
  assert.equal(wf.gpuToRelease(state, near[0], T0 + 36 * MIN), '', 'next slot within the hour: GPU kept');
});

test('a test slot never published is edited directly (no held changes)', () => {
  const state = wf.emptyState();
  approved(state, 'a@ntu.edu.sg');
  const at = (min) => new Date(T0 + min * MIN).toISOString();
  wf.addSlot(state, { id: 's1', start: at(300), end: at(330), assigneeEmail: 'a@ntu.edu.sg', now: T0 });
  wf.editSlot(state, 's1', { start: at(60), end: at(80) }, T0);
  const slot = wf.findSlot(state, 's1');
  assert.deepEqual([slot.status, slot.start, slot.pending ?? null], ['draft', at(60), null]);
});

test('clean up lists live runs only; Withdraw only while a run is in progress', () => {
  const state = wf.emptyState();
  const make = (id, status) => { const job = wf.createJob(state, { id, ownerEmail: `${id}@example.com`, expName: id, now: T0 }); job.status = status; return job; };
  make('done', 'approved').testingClosedAt = new Date(T0).toISOString();
  make('failing', 'failed');
  make('gpu', 'training');
  make('gone', 'cancelled');
  const byId = Object.fromEntries(wf.cleanupRecords(state, T0).map((record) => [record.id, record]));
  assert.equal(byId.gone, undefined, 'a withdrawn set leaves the list');
  assert.deepEqual([byId.done.canReset, byId.done.canWithdraw], [true, false]);
  assert.equal(byId.failing.canWithdraw, true);
  assert.equal(byId.gpu.canWithdraw, false);
});

test('clean up: a stale set is deleted for good, its future test slots go, and it is logged', () => {
  const now = Date.parse('2026-11-24T02:00:00Z');
  const state = wf.emptyState();
  const job = wf.createJob(state, { id: 'j1', ownerEmail: 'man@example.com', ownerName: 'man', expName: 'v1', now: now - 3 * 86_400_000 });
  job.status = 'approved';
  assert.equal(wf.cleanupRecords(state, now)[0].stale, 'Approved, no test slot');
  state.slots.push({ id: 's1', kind: 'test', status: 'published', assigneeEmail: 'man@example.com', start: new Date(now + 3600_000).toISOString(), end: new Date(now + 7200_000).toISOString() });
  assert.equal(wf.cleanupRecords(state, now)[0].stale, '');
  const training = wf.createJob(state, { id: 'j2', ownerEmail: 'other@example.com', expName: 'v2', now });
  training.status = 'training';
  assert.throws(() => wf.deleteJob(state, 'j2', now), /Training is running/);
  job.attempts.push({ attempt: 1, expName: 'v1', result: 'trained' });
  const { slotsRemoved } = wf.deleteJob(state, 'j1', now);
  // The record goes, the trained voice stays testable for super users.
  assert.deepEqual(wf.studioTrainedVoices(state), [{ expName: 'v1', label: 'My voice · man', ownerEmail: 'man@example.com' }]);
  assert.ok(wf.visibleVoices(state, { email: 'boss@x.com', superuser: true }).includes('v1'));
  wf.logCleanup(state, { actor: 'Boss@x.com', action: 'deleted', job, from: 'approved', now });
  assert.equal(slotsRemoved, 1);
  assert.equal(state.slots[0].status, 'cancelled');
  assert.deepEqual(state.jobs.map((item) => item.id), ['j2']);
  assert.equal(state.cleanupLog[0].actor, 'boss@x.com');
  assert.equal(state.cleanupLog[0].status, 'approved');
  assert.throws(() => wf.deleteJob(state, 'j1', now), /not found/);
});

test('latestTestSlotFor: the newest test slot, ended ones included, never cancelled or recording', () => {
  const state = wf.emptyState();
  const iso = (min) => new Date(T0 + min * MIN).toISOString();
  state.slots.push(
    { id: 'old', kind: 'test', status: 'published', assigneeEmail: 'a@ntu.edu.sg', start: iso(-120), end: iso(-100) },
    { id: 'rec', kind: 'recording', status: 'published', assigneeEmail: 'a@ntu.edu.sg', start: iso(60), end: iso(120) },
    { id: 'gone', kind: 'test', status: 'cancelled', assigneeEmail: 'a@ntu.edu.sg', start: iso(200), end: iso(220) },
  );
  assert.equal(wf.latestTestSlotFor(state, 'A@staff.main.ntu.edu.sg').id, 'old');
  assert.equal(wf.latestTestSlotFor(state, 'b@ntu.edu.sg'), null);
});

test('a slot finished early stops blocking another booking for that time', () => {
  const state = wf.emptyState();
  const at = (min) => new Date(T0 + min * MIN).toISOString();
  const nat = job(state, 'n1', 'nat@ntu.edu.sg', 0);
  nat.status = 'approved'; nat.approvedExpName = 'nat';
  wf.addSlot(state, { id: 's1', start: at(30), end: at(90), assigneeEmail: 'nat@ntu.edu.sg', now: T0 });
  wf.publishSlots(state, T0);
  assert.throws(() => wf.addSlot(state, { id: 's2', start: at(60), end: at(80), assigneeEmail: 'nat@ntu.edu.sg', now: T0 + 40 * MIN }), /already has a test slot/);
  wf.completeSlot(state, { slotId: 's1', email: 'nat@ntu.edu.sg', now: T0 + 45 * MIN });
  wf.addSlot(state, { id: 's2', start: at(60), end: at(80), assigneeEmail: 'nat@ntu.edu.sg', now: T0 + 50 * MIN });
  assert.equal(state.slots.length, 2);
});

test('feedback never ends a slot or closes testing, before, during or after slots (owner 2026-11-27)', () => {
  const state = wf.emptyState();
  const nat = job(state, 'n1', 'nat@ntu.edu.sg', 0);
  nat.status = 'approved'; nat.approvedExpName = 'nat';
  wf.addSlot(state, { id: 's1', start: new Date(T0 + 30 * MIN).toISOString(), end: new Date(T0 + 90 * MIN).toISOString(), assigneeEmail: 'nat@ntu.edu.sg', now: T0 });
  wf.addSlot(state, { id: 's2', start: new Date(T0 + 300 * MIN).toISOString(), end: new Date(T0 + 360 * MIN).toISOString(), assigneeEmail: 'nat@ntu.edu.sg', now: T0 });
  wf.publishSlots(state, T0);
  const asNat = (now) => wf.voiceAccess(state, { email: 'nat@ntu.edu.sg', voiceName: 'nat', now, superuser: false }).reason;
  wf.addFeedback(nat, { email: 'nat@ntu.edu.sg', rating: 3, now: T0 + 10 * MIN }); // in the warm-up
  wf.addFeedback(nat, { email: 'nat@ntu.edu.sg', rating: 4, now: T0 + 45 * MIN }); // in slot 1
  assert.equal(nat.feedback.length, 2, 'more feedback can be sent');
  assert.equal(nat.testingClosedAt, new Date(T0 + 10 * MIN).toISOString(), 'first feedback time is kept');
  assert.equal(wf.findSlot(state, 's1').completedAt, undefined, 'the slot keeps running');
  assert.equal(asNat(T0 + 46 * MIN), 'in-slot');
  assert.equal(asNat(T0 + 120 * MIN), 'on-demand', 'between slots: cold start on demand (owner 2026-11-30)');
  assert.equal(wf.gpuHolds(state, T0 + 280 * MIN)[0]?.slot.id, 's2', 'the next slot still warms');
  assert.equal(asNat(T0 + 310 * MIN), 'in-slot');
  assert.equal(asNat(T0 + 400 * MIN), 'slots-over', 'after the last slot');
  wf.addSlot(state, { id: 's3', start: new Date(T0 + 500 * MIN).toISOString(), end: new Date(T0 + 560 * MIN).toISOString(), assigneeEmail: 'nat@ntu.edu.sg', now: T0 + 400 * MIN });
  wf.publishSlots(state, T0 + 400 * MIN);
  assert.equal(asNat(T0 + 410 * MIN), 'on-demand', 'a slot added after the last opens testing again, before it too');
  assert.equal(asNat(T0 + 501 * MIN), 'in-slot');
});

test('a super user deletes one feedback entry; testingClosedAt follows what is left', () => {
  const state = wf.emptyState();
  const nat = job(state, 'n1', 'nat@ntu.edu.sg', 0);
  nat.status = 'approved';
  const first = new Date(T0 + 10 * MIN).toISOString();
  const second = new Date(T0 + 45 * MIN).toISOString();
  wf.addFeedback(nat, { email: 'nat@ntu.edu.sg', rating: 3, now: T0 + 10 * MIN });
  wf.addFeedback(nat, { email: 'nat@ntu.edu.sg', rating: 4, now: T0 + 45 * MIN });
  assert.equal(wf.deleteFeedback(nat, first).rating, 3);
  assert.deepEqual(nat.feedback.map((entry) => entry.at), [second]);
  assert.equal(nat.testingClosedAt, second, 'now the earliest remaining entry');
  wf.deleteFeedback(nat, second);
  assert.equal(nat.feedback.length, 0);
  assert.equal(nat.testingClosedAt, null, 'no feedback left: not tested');
  assert.throws(() => wf.deleteFeedback(nat, second), /no longer there/u);
});

test('withdraw takes the voice off the line and its test slots, keeps recording sessions, reopens recording', () => {
  const state = wf.emptyState();
  const sent = job(state, 'a1', 'a@ntu.edu.sg', 0);
  sent.status = 'approved';
  sent.approvedExpName = 'a1-voice';
  const at = (min) => new Date(T0 + min * MIN).toISOString();
  wf.addSlot(state, { id: 't1', kind: 'test', start: at(60), end: at(120), assigneeEmail: 'a@ntu.edu.sg', now: T0 });
  wf.addSlot(state, { id: 'r1', kind: 'recording', start: at(180), end: at(240), assigneeEmail: 'a@ntu.edu.sg', now: T0 });
  wf.publishSlots(state, T0);
  assert.equal(wf.recordingAccess(state, { email: 'a@ntu.edu.sg', now: T0, superuser: false }).allowed, false);
  const { withdrawn, slotsRemoved } = wf.withdrawPerson(state, 'a@ntu.edu.sg', T0);
  assert.equal(withdrawn.length, 1);
  assert.equal(slotsRemoved, 1, 'only the test slot goes');
  assert.equal(sent.status, 'cancelled');
  assert.deepEqual(state.slots.map((slot) => [slot.id, slot.status]), [['t1', 'cancelled'], ['r1', 'published']]);
  assert.equal(wf.recordingAccess(state, { email: 'a@ntu.edu.sg', now: T0, superuser: false }).reason, 'open');
  assert.throws(() => wf.withdrawPerson(state, 'a@ntu.edu.sg', T0), /Already withdrawn/u);
  const busy = job(state, 'b1', 'b@ntu.edu.sg', 0);
  busy.status = 'training';
  assert.throws(() => wf.withdrawPerson(state, 'b@ntu.edu.sg', T0), /Training is running/u);
});

test('reset a finished person: nothing withdrawn, recording opens, a new set is allowed, old test slot is not the new set\'s', () => {
  const state = wf.emptyState();
  const done = job(state, 'a1', 'a@ntu.edu.sg', 0);
  done.status = 'approved';
  done.approvedExpName = 'a1-voice';
  const at = (min) => new Date(T0 + min * MIN).toISOString();
  wf.addSlot(state, { id: 't1', kind: 'test', start: at(60), end: at(120), assigneeEmail: 'a@ntu.edu.sg', now: T0 });
  wf.publishSlots(state, T0);
  assert.equal(wf.hasSubmittedVoice(state, 'a@ntu.edu.sg'), true);
  assert.throws(() => wf.resetPerson(state, 'a@ntu.edu.sg', T0), /still on the line/u, 'a test slot still to come, no feedback yet');
  done.testingClosedAt = at(120);
  assert.equal(wf.cleanupRecords(state, T0).find((r) => r.id === 'a1').canReset, true, 'Clean up offers Reset');
  const { reset } = wf.resetPerson(state, 'a@ntu.edu.sg');
  assert.equal(reset.length, 1);
  assert.equal(done.status, 'approved', 'not withdrawn');
  assert.equal(state.slots[0].status, 'published', 'a slot that is over is untouched');
  assert.equal(wf.hasSubmittedVoice(state, 'a@ntu.edu.sg'), false);
  assert.equal(wf.recordingAccess(state, { email: 'a@ntu.edu.sg', now: T0 + 200 * MIN, superuser: false }).reason, 'open');
  assert.throws(() => wf.resetPerson(state, 'a@ntu.edu.sg'), /Nothing to reset/u);
  assert.deepEqual([wf.cleanupRecords(state, T0).find((r) => r.id === 'a1')].map((r) => [r.canReset, r.reset])[0], [false, true]);
  assert.equal(wf.latestTestSlotFor(state, 'a@ntu.edu.sg', at(200)), null, 'earlier run\'s slot is not the new set\'s');
  const busy = job(state, 'b1', 'b@ntu.edu.sg', 0);
  busy.status = 'review';
  assert.throws(() => wf.resetPerson(state, 'b@ntu.edu.sg'), /withdraw it instead/u);
});

test('new audio retrains a trained set on a fresh dataset and keeps the old voice', () => {
  const state = wf.emptyState();
  const a = job(state, 'a1', 'a@ntu.edu.sg', 0);
  wf.markTrainingStarted(a, { now: T0 });
  wf.markTrainingFinished(state, a, { ok: true, now: T0 + 30 * MIN });
  wf.reviewJob(a, { decision: 'approve', reviewer: 'su@ntu.edu.sg', now: T0 + 40 * MIN });
  wf.addFeedback(a, { email: 'a@ntu.edu.sg', rating: 3, comment: 'meh', now: T0 + 50 * MIN });
  assert.ok(a.testingClosedAt);

  assert.throws(() => wf.retrainWithNewAudio(a, { files: [{ name: 'x.wav' }], actor: 'su@ntu.edu.sg', now: T0 }), /Start the new upload/u);
  wf.startNewAudio(a, { sourceExpName: 'a_2', now: T0 + 60 * MIN });
  wf.retrainWithNewAudio(a, {
    files: [{ name: 'new.wav', bytes: 10 }], totalSeconds: 700, reasons: ['mispronounces'], notes: 'louder room', actor: 'su@ntu.edu.sg', now: T0 + 61 * MIN,
  });
  assert.equal(a.status, 'queued');
  assert.equal(a.attempt, 2);
  assert.equal(a.expName, 'a_2');
  assert.equal(a.sourceExpName, 'a_2', 'trains on the new recordings only');
  assert.deepEqual(a.files.map((file) => file.name), ['new.wav']);
  assert.equal(a.trainingConfig.gptEpochs, 23, 'focus follows the picked reason');
  assert.equal(a.trainingConfig.sovitsEpochs, wf.BASE_TRAINING_CONFIG.sovitsEpochs, 'recipe starts from base, not the old run');
  assert.equal(a.testingClosedAt, null, 'the new voice is tested afresh');
  assert.equal(a.pendingAudio, undefined);
  assert.equal(a.reviews.at(-1).decision, 'new audio');
  assert.equal(a.reviews.at(-1).previousSource, 'a1-voice');
  assert.deepEqual(wf.studioTrainedVoices(state).map((voice) => voice.expName), ['a1-voice'], 'old voice still listed');
  // Old feedback does not mark the new voice as tested.
  wf.addFeedback(a, { email: 'a@ntu.edu.sg', rating: 5, comment: 'better', now: T0 + 200 * MIN });
  wf.deleteFeedback(a, a.feedback.at(-1).at);
  assert.equal(a.testingClosedAt, null);

  // Only after training: not while it is queued/training again.
  assert.throws(() => wf.startNewAudio(a, { sourceExpName: 'a_3', now: T0 }), /only after training/u);
  // No focus picked: the base recipe plus explicit settings.
  a.status = 'failed';
  wf.startNewAudio(a, { sourceExpName: 'a_3', now: T0 });
  wf.retrainWithNewAudio(a, { files: [{ name: 'n.wav' }], overrides: { gptEpochs: 20 }, actor: 'su@ntu.edu.sg', now: T0 });
  assert.deepEqual(a.trainingConfig, { ...wf.BASE_TRAINING_CONFIG, gptEpochs: 20 });
});

test('shared super-user GPU: the last pick says who switched it (owner 2026-11-30)', () => {
  const state = wf.emptyState();
  state.superusers.push({ email: 'amy@ntu.edu.sg', name: 'Amy' }, { email: 'ben@ntu.edu.sg', name: '' });
  assert.deepEqual(wf.sharedGpuPickView(state, 'amy@ntu.edu.sg'), { pick: null });
  wf.recordSharedGpuPick(state, { email: 'amy@ntu.edu.sg', voiceName: 'x', now: T0 });
  assert.equal(wf.sharedGpuPickView(state, 'AMY@ntu.edu.sg').pick.byMe, true);
  wf.recordSharedGpuPick(state, { email: 'ben@ntu.edu.sg', voiceName: 'y', now: T0 + MIN });
  assert.deepEqual(wf.sharedGpuPickView(state, 'amy@ntu.edu.sg').pick, { voiceName: 'y', at: new Date(T0 + MIN).toISOString(), byMe: false, who: 'ben@ntu.edu.sg' });
  wf.recordSharedGpuPick(state, { email: 'amy@ntu.edu.sg', voiceName: 'x', now: T0 + 2 * MIN });
  assert.equal(wf.sharedGpuPickView(state, 'ben@ntu.edu.sg').pick.who, 'Amy');
});

test('two people sharing a test time each see their own slot as running', () => {
  const state = wf.emptyState();
  for (const [id, email] of [['a1', 'a@ntu.edu.sg'], ['b1', 'b@ntu.edu.sg']]) {
    const item = job(state, id, email, 0);
    item.status = 'approved'; item.approvedExpName = id;
    wf.addSlot(state, { id: `s-${id}`, start: new Date(T0 + 60 * MIN).toISOString(), end: new Date(T0 + 80 * MIN).toISOString(), assigneeEmail: email, now: T0 });
  }
  wf.publishSlots(state, T0);
  assert.equal(wf.activeSlotFor(state, 'a@ntu.edu.sg', T0 + 61 * MIN)?.id, 's-a1');
  assert.equal(wf.activeSlotFor(state, 'b@ntu.edu.sg', T0 + 61 * MIN)?.id, 's-b1');
  assert.equal(wf.activeSlotFor(state, 'b@ntu.edu.sg', T0 + 50 * MIN), null, 'warm-up is not the slot');
});

test('a run is finished once every voice is approved and its test slots are over (owner 2026-11-30)', () => {
  const state = wf.emptyState();
  const done = job(state, 'a1', 'a@ntu.edu.sg', 0);
  done.status = 'approved'; done.approvedExpName = 'a1-voice';
  const at = (min) => new Date(T0 + min * MIN).toISOString();
  // Owner 2026-12-04: approved with no test slot at all may be reset, with an "untested" warning.
  assert.equal(wf.runFinished(state, 'a@ntu.edu.sg', T0), true, 'approved, no slot: may be reset');
  assert.match(wf.trainAgainWarning(state, 'a@ntu.edu.sg', T0, 'A'), /not been tested/u);
  wf.addSlot(state, { id: 't1', start: at(60), end: at(80), assigneeEmail: 'a@ntu.edu.sg', now: T0 });
  wf.addSlot(state, { id: 't2', start: at(300), end: at(320), assigneeEmail: 'a@ntu.edu.sg', now: T0 });
  wf.publishSlots(state, T0);
  assert.equal(wf.runFinished(state, 'a@ntu.edu.sg', T0 + 100 * MIN), false, 'a second slot is still to come');
  assert.equal(wf.runFinished(state, 'a@ntu.edu.sg', T0 + 330 * MIN), true, 'both slots over, no feedback needed');
  // A slot added later (any time) puts them back on the line until it is over.
  wf.addSlot(state, { id: 't3', start: at(400), end: at(420), assigneeEmail: 'a@ntu.edu.sg', now: T0 + 330 * MIN });
  wf.publishSlots(state, T0 + 330 * MIN);
  assert.equal(wf.runFinished(state, 'a@ntu.edu.sg', T0 + 340 * MIN), false);
  assert.equal(wf.voiceAccess(state, { email: 'a@ntu.edu.sg', voiceName: 'a1-voice', now: T0 + 340 * MIN, superuser: false }).reason, 'on-demand', 'between slots');
  assert.throws(() => wf.resetPerson(state, 'a@ntu.edu.sg', T0 + 340 * MIN), /still on the line/u);
  const { reset } = wf.resetPerson(state, 'a@ntu.edu.sg', T0 + 430 * MIN);
  assert.equal(reset.length, 1);
  assert.equal(wf.voiceAccess(state, { email: 'a@ntu.edu.sg', voiceName: 'a1-voice', now: T0 + 431 * MIN, superuser: false }).reason, 'slots-over', 'the reset voice stays theirs; closed until a new slot or voice');
});

test('feedback with test slots still booked: reset allowed after a warning, and it cancels them (owner 2026-12-04)', () => {
  const state = wf.emptyState();
  const done = job(state, 'a1', 'a@ntu.edu.sg', 0);
  done.status = 'approved'; done.approvedExpName = 'a1-voice';
  const at = (min) => new Date(T0 + min * MIN).toISOString();
  wf.addSlot(state, { id: 't1', start: at(60), end: at(80), assigneeEmail: 'a@ntu.edu.sg', now: T0 });
  wf.addSlot(state, { id: 't2', start: at(300), end: at(320), assigneeEmail: 'a@ntu.edu.sg', now: T0 });
  wf.publishSlots(state, T0);
  assert.equal(wf.runFinished(state, 'a@ntu.edu.sg', T0 + 70 * MIN), false, 'in a slot, no feedback: still testing');
  wf.addFeedback(done, { email: 'a@ntu.edu.sg', rating: 4, now: T0 + 70 * MIN });
  assert.equal(wf.runFinished(state, 'a@ntu.edu.sg', T0 + 71 * MIN), true, 'feedback finishes it');
  assert.equal(wf.cleanupRecords(state, T0 + 71 * MIN)[0].canReset, true);
  assert.match(wf.trainAgainWarning(state, 'a@ntu.edu.sg', T0 + 71 * MIN, 'A'), /2 test slots booked/u);
  assert.throws(() => wf.assertTrainAgainConfirmed(state, 'a@ntu.edu.sg', T0 + 71 * MIN, false, 'A'), (e) => e.code === 'CONFIRM_TRAIN_AGAIN');
  wf.assertTrainAgainConfirmed(state, 'a@ntu.edu.sg', T0 + 71 * MIN, true, 'A');
  const { slotsCancelled } = wf.resetPerson(state, 'a@ntu.edu.sg', T0 + 71 * MIN);
  assert.equal(slotsCancelled, 2, 'the running slot and the next one go');
  assert.deepEqual(state.slots.map((slot) => slot.status), ['cancelled', 'cancelled']);
});

test('an unpublished draft test slot never blocks a reset; the reset removes it with a warning (owner 2026-12-04)', () => {
  const state = wf.emptyState();
  const done = job(state, 'a1', 'a@ntu.edu.sg', 0);
  done.status = 'approved'; done.approvedExpName = 'a1-voice';
  const at = (min) => new Date(T0 + min * MIN).toISOString();
  wf.addSlot(state, { id: 'd1', start: at(60), end: at(80), assigneeEmail: 'a@ntu.edu.sg', now: T0 });
  assert.equal(wf.runFinished(state, 'a@ntu.edu.sg', T0), true, 'a draft is not a booking');
  const warning = wf.trainAgainWarning(state, 'a@ntu.edu.sg', T0, 'A');
  assert.match(warning, /not been tested/u);
  assert.match(warning, /1 unpublished draft test slot for A will be removed/u);
  assert.doesNotMatch(warning, /booked/u);
  const { slotsCancelled } = wf.resetPerson(state, 'a@ntu.edu.sg', T0);
  assert.equal(slotsCancelled, 1);
  assert.equal(state.slots[0].status, 'cancelled');
});

test('a test slot is only booked for an approved voice with nothing newer in training or Quality check (owner 2026-12-04)', () => {
  const state = wf.emptyState();
  const at = (min) => new Date(T0 + min * MIN).toISOString();
  const set = job(state, 'a1', 'a@ntu.edu.sg', 0);
  const book = (id) => wf.addSlot(state, { id, start: at(60), end: at(80), assigneeEmail: 'a@ntu.edu.sg', now: T0 });
  assert.throws(() => book('q'), (e) => e.code === 'VOICE_NOT_APPROVED', 'queued');
  set.status = 'review';
  assert.throws(() => book('r'), (e) => e.code === 'VOICE_NOT_APPROVED', 'in Quality check');
  set.status = 'approved'; set.approvedExpName = 'a1-voice';
  book('ok');
  // A newer set in training blocks a new slot even with an older approved voice.
  job(state, 'a2', 'a@ntu.edu.sg', 1).status = 'training';
  assert.throws(() => wf.addSlot(state, { id: 'n', start: at(200), end: at(220), assigneeEmail: 'a@ntu.edu.sg', now: T0 }), /not approved/u);
  // Handing a slot to someone without an approved voice is refused too.
  assert.throws(() => wf.editSlot(state, 'ok', { assigneeEmail: 'b@ntu.edu.sg' }, T0), /not approved/u);
});

test('a lecturer tests all their voices (earlier runs too); a slot loads the newest approved one', () => {
  const state = wf.emptyState();
  const old = job(state, 'o1', 'a@ntu.edu.sg', 0);
  old.status = 'approved'; old.approvedExpName = 'old-voice'; old.recordingReopened = true;
  old.reviews.push({ decision: 'approve', at: new Date(T0).toISOString() });
  const fresh = job(state, 'n1', 'a@ntu.edu.sg', 1);
  fresh.status = 'approved'; fresh.approvedExpName = 'new-voice';
  fresh.reviews.push({ decision: 'approve', at: new Date(T0 + 10 * MIN).toISOString() });
  assert.deepEqual(wf.visibleVoices(state, { email: 'a@ntu.edu.sg', superuser: false }), ['new-voice', 'old-voice'], 'newest first');
  assert.equal(wf.preloadVoiceFor(state, { assigneeEmail: 'a@ntu.edu.sg' }), 'new-voice');
  for (const voiceName of ['new-voice', 'old-voice']) {
    assert.equal(wf.voiceAccess(state, { email: 'a@ntu.edu.sg', voiceName, now: T0 + 20 * MIN, superuser: false }).allowed, true, voiceName);
  }
});

test('each calendar publishes only its own drafts', () => {
  const state = wf.emptyState();
  approved(state, 'a@ntu.edu.sg');
  const at = (min) => new Date(T0 + min * MIN).toISOString();
  wf.addSlot(state, { id: 't1', start: at(60), end: at(80), assigneeEmail: 'a@ntu.edu.sg', now: T0 });
  wf.addSlot(state, { id: 'r1', kind: 'recording', start: at(60), end: at(120), assigneeEmail: 'r@gmail.com', assigneeName: 'R', now: T0 });
  assert.deepEqual(wf.publishSlots(state, T0, '', 'test').map((n) => n.kind), ['slotBooked']);
  assert.equal(state.slots.find((slot) => slot.id === 'r1').status, 'draft');
  assert.deepEqual(wf.publishSlots(state, T0, '', 'recording').map((n) => n.kind), ['recordingBooked']);
});
