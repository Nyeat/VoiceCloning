import test from 'node:test';
import assert from 'node:assert/strict';
import { createHandler, createStudioService } from './index.js';
import { generateKeyPairSync } from 'node:crypto';
import { createMemoryStore } from './store.js';
import * as wf from './workflow.js';
import { normalizeAccounts } from './accounts.js';
import { createLiveAuthGuard } from '../shared/liveAuth.js';

const SESSION_KEYS = (() => {
  const { privateKey } = generateKeyPairSync('ed25519');
  return { STUDIO_SESSION_PRIVATE_KEY: privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64') };
})();

const T0 = Date.parse('2026-11-20T01:00:00Z');
const MIN = 60_000;
// Sessions are checked against the real clock: without this they expire 30 days after T0.
Date.now = () => T0;

function harness({ realAuth = false, googleVerifier = null, callModel = undefined, preloadAnswer = null, voiceFailures = [], stored = {} } = {}) {
  const written = [];
  let now = T0;
  let ids = 0;
  const sent = [];
  const trained = new Set();
  let worker = { status: 'idle', expName: '' };
  const started = [];
  const preloaded = [];
  const released = [];
  const preloadedOwners = [];
  const shared = new Map();
  const store = createMemoryStore();
  const env = {
    STUDIO_SUPERUSERS: 'boss@ntu.edu.sg', STUDIO_PUBLIC_URL: 'https://studio.example', ...SESSION_KEYS,
    LIVE_AUTH_ENABLED: 'true', ENTRA_TENANT_ID: 'tenant', ENTRA_AUDIENCE: 'aud',
  };
  const service = createStudioService({
    store,
    accountStore: createMemoryStore(null, normalizeAccounts),
    env,
    clock: () => now,
    newId: () => `id${(ids += 1)}`,
    mailer: { send: async (to, message) => { sent.push({ to: [].concat(to), subject: message.subject }); return { status: 'sent' }; } },
    listVoices: async () => [...trained],
    modelsFor: async (name) => (trained.has(name) ? { gptKey: 'g', sovitsKey: 's' } : null),
    readWorker: async () => worker,
    startTraining: async (body) => { started.push(body); worker = { status: 'running', expName: body.expName }; return { sessionId: 'sess' }; },
    startGpu: async () => ({ started: true }),
    presign: async (key) => ({ url: `https://s3/${key}` }),
    head: async () => ({ size: 1000 }),
    readJson: async (key) => stored[key] ?? null,
    writeJson: async (key, value) => { written.push({ key, value }); },
    ...(callModel ? { callModel } : {}),
    sharedDictionary: {
      readObject: async (key) => {
        if (!shared.has(key)) throw Object.assign(new Error('missing'), { name: 'NoSuchKey' });
        return shared.get(key);
      },
      writeObject: async (key, body) => { shared.set(key, body); },
    },
    applyPronunciation: async () => ({ ready: true }),
    preloadVoice: async (name, ownerKey) => { preloaded.push(name); preloadedOwners.push(ownerKey); return preloadAnswer ? preloadAnswer(name) : undefined; },
    listVoiceFailures: async () => voiceFailures,
    releaseSlotGpu: async (ownerKey) => { released.push(ownerKey); },
  });
  const handler = createHandler({
    service,
    googleVerifier,
    authGuard: realAuth
      ? createLiveAuthGuard({ env, forceStudio: true, studioVerifier: { verify: async () => { throw new Error('not a Microsoft token'); } } })
      : { authorize: async (event) => ({ email: event.headers['x-user'], synthetic: false, passwordAccount: event.headers['x-password'] === '1' }) },
  });
  const call = async (user, method, path, body, extraHeaders = {}) => {
    const [route, query] = path.split('?');
    const res = await handler({
      rawPath: `/api/studio/${route}`,
      requestContext: { http: { method } },
      ...(query ? { queryStringParameters: Object.fromEntries(new URLSearchParams(query)) } : {}),
      headers: { 'x-user': user, ...extraHeaders },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.statusCode, body: JSON.parse(res.body) };
  };
  return {
    call, shared, sent, started, store, trained, preloaded, preloadedOwners, released, written,
    advance: (minutes) => { now += minutes * MIN; },
    finishWorker: (expName, status = 'complete') => { worker = { status, expName }; if (status === 'complete') trained.add(expName); },
  };
}

async function submit(h, user, label) {
  const created = await h.call(user, 'POST', 'submissions', { label, consent: { accepted: true, version: 'test-1' } });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const id = created.body.jobId;
  const presigned = await h.call(user, 'POST', `submissions/${id}/presign`, { files: [{ name: 'take 1.wav', type: 'audio/wav' }] });
  assert.equal(presigned.status, 200, JSON.stringify(presigned.body));
  const submitted = await h.call(user, 'POST', `submissions/${id}/submit`, withAudio(presigned.body.uploads.map((u) => u.key)));
  assert.equal(submitted.status, 200, JSON.stringify(submitted.body));
  return id;
}

// A submission needs at least 10 minutes of audio (owner 2026-11-25).
function withAudio(keys, seconds = 600) {
  return { keys, seconds: Object.fromEntries(keys.map((key) => [key, seconds])) };
}

test('full workflow: queue, train, review, retrain, approve, book, test, feedback', async () => {
  const h = harness();
  const alice = 'alice@ntu.edu.sg';
  const bob = 'bob@ntu.edu.sg';
  const boss = 'boss@ntu.edu.sg';

  // Recording sessions: a super user books each person's time (agreed in person); lecturers never book.
  const carol = 'carol@ntu.edu.sg';
  const at0 = (m) => new Date(T0 + m * MIN).toISOString();
  assert.equal((await h.call(carol, 'GET', 'me')).body.recording.reason, 'open', 'anyone not yet submitted may record without a session');
  // The person is optional (owner 2026-11-23: a blank session is free), but a given email must look like one.
  assert.equal((await h.call(boss, 'POST', 'admin/slots', { kind: 'recording', start: at0(-5), end: at0(100), assigneeEmail: 'asd' })).status, 400, 'bad email refused');
  for (const [email, name] of [[alice, 'Alice'], [bob, 'Bob']]) {
    assert.equal((await h.call(boss, 'POST', 'admin/slots', { kind: 'recording', start: at0(-5), end: at0(100), assigneeEmail: email, assigneeName: name })).status, 200);
  }
  await h.call(boss, 'POST', 'admin/slots/publish', {});
  assert.equal((await h.call(alice, 'GET', 'me')).body.recording.allowed, true);
  assert.equal((await h.call(alice, 'POST', 'slots/x/claim', { name: 'Alice' })).status, 404, 'lecturers cannot book');
  assert.ok(h.sent.some((m) => m.to.includes(alice) && /recording session/u.test(m.subject)));

  const a1 = await submit(h, alice, 'Lecture voice');
  assert.equal(h.started.length, 1, 'first job dispatched straight away');
  assert.equal(h.started[0].config.headless, true);
  assert.equal(h.started[0].config.notifyOwner, false);
  assert.ok(!h.sent.some((m) => m.to.includes(alice) && /received your recordings/u.test(m.subject)), 'no receipt email on submit');
  assert.equal((await h.call(bob, 'POST', 'submissions', { label: 'x' })).status, 400, 'consent is required');
  const b1 = await submit(h, bob, 'Bob');
  // One submission per person: Alice cannot send a second set while hers is in.
  const second = await h.call(alice, 'POST', 'submissions', { label: 'Second', consent: { accepted: true, version: 'test-1' } });
  assert.equal(second.status, 409);

  const overview = await h.call(boss, 'GET', 'admin/overview');
  assert.deepEqual(overview.body.queue, [b1]);
  const me = await h.call(bob, 'GET', 'me');
  assert.equal(me.body.role, 'lecturer');
  assert.equal(me.body.jobs.length, 1, 'bob sees only his own job');
  assert.ok(me.body.jobs[0].estimate.finishAt);

  // Lecturers cannot use admin routes.
  assert.equal((await h.call(alice, 'GET', 'admin/overview')).status, 403);

  // Training finishes -> review, super users emailed, next job dispatched.
  h.advance(31);
  h.finishWorker('alice');
  const tick = await h.call(boss, 'POST', 'admin/tick');
  assert.equal(tick.status, 200);
  const job1 = tick.body.jobs.find((j) => j.id === a1);
  assert.equal(job1.status, 'review');
  assert.ok(h.sent.some((m) => m.to.includes(boss) && /ready for review/u.test(m.subject)));
  assert.equal(h.started.at(-1).email, bob, 'bob\'s set next');
  assert.ok(!h.sent.some((m) => m.to.includes(alice) && /quality control/u.test(m.subject)), 'lecturer NOT emailed when training finishes');

  // Reject -> new voice name trained from the same recordings, queued at the back.
  const rejected = await h.call(boss, 'POST', `admin/jobs/${a1}/review`, { decision: 'reject', reasons: ['not-their-voice'] });
  assert.equal(rejected.status, 200, JSON.stringify(rejected.body));
  const retry = rejected.body.jobs.find((j) => j.id === a1);
  assert.ok(!h.sent.some((m) => m.to.includes(alice) && /retrain/iu.test(m.subject)), 'a reject emails the lecturer nothing');
  assert.equal(retry.status, 'queued');
  assert.equal(retry.sourceExpName, 'alice');
  assert.notEqual(retry.expName, 'alice');
  assert.equal(retry.trainingConfig.sovitsEpochs, 12);

  // Finish the remaining runs in order.
  for (let i = 0; i < 3; i += 1) {
    h.advance(31);
    h.finishWorker(h.started.at(-1).expName);
    await h.call(boss, 'POST', 'admin/tick');
  }
  const after = (await h.call(boss, 'GET', 'admin/overview')).body;
  assert.equal(after.jobs.find((j) => j.id === a1).status, 'review');
  assert.equal(h.started.find((s) => s.expName === retry.expName).config.sourceExpName, 'alice');

  // Approve -> lecturer emailed. Super user books ONE test time for both (one GPU each) and publishes.
  assert.equal(h.sent.filter((m) => m.to.includes(alice) && /passed quality control/u.test(m.subject)).length, 0, 'nothing before QC approves');
  assert.equal((await h.call(boss, 'POST', `admin/jobs/${a1}/review`, { decision: 'approve' })).status, 200);
  assert.equal(h.sent.filter((m) => m.to.includes(alice) && /passed quality control/u.test(m.subject)).length, 1, 'exactly one email on approve');
  assert.equal((await h.call(boss, 'POST', `admin/jobs/${b1}/review`, { decision: 'approve' })).status, 200);
  const at = (m) => new Date(T0 + m * MIN).toISOString();
  assert.equal((await h.call(boss, 'POST', 'admin/slots', { kind: 'test', start: at(300), end: at(320) })).status, 400, 'test slot needs a person');
  const added = await h.call(boss, 'POST', 'admin/slots', {
    kind: 'test', start: at(300), end: at(320), assignees: [{ email: alice, name: 'Alice' }, { email: bob, name: 'Bob' }],
  });
  assert.equal(added.status, 200, JSON.stringify(added.body));
  assert.equal(added.body.slots.filter((slot) => slot.kind === 'test').length, 2, 'one slot per person');
  const clash = await h.call(boss, 'POST', 'admin/slots', { kind: 'test', start: at(310), end: at(330), assigneeEmail: bob });
  assert.equal(clash.status, 409, 'bob cannot be in two slots at once');
  assert.equal(clash.body.code, 'SLOT_CLASH');
  assert.equal((await h.call(bob, 'GET', 'me')).body.mySlot, null, 'drafts are invisible to lecturers');
  const published = await h.call(boss, 'POST', 'admin/slots/publish', {});
  assert.equal(published.status, 200, JSON.stringify(published.body));
  assert.deepEqual(published.body.published.map((p) => [p.email, p.kind]).sort(), [[alice, 'slotBooked'], [bob, 'slotBooked']]);
  // Editing Alice's test slot keeps it a draft until published again; republishing emails the change.
  const aliceSlot = published.body.slots.find((slot) => slot.assigneeEmail === alice && slot.kind === 'test');
  assert.equal((await h.call(boss, 'PUT', `admin/slots/${aliceSlot.id}`, { start: at(290), end: at(310) })).status, 200);
  const republished = await h.call(boss, 'POST', 'admin/slots/publish', {});
  assert.ok(republished.body.published.some((p) => p.email === alice && p.kind === 'slotBooked'));
  // Recording is closed again once the session is over.
  assert.equal((await h.call(bob, 'GET', 'me')).body.recording.allowed, false);

  // Before her slot Alice may already test (cold start on her own GPU).
  const voice = retry.expName;
  assert.equal((await h.call(alice, 'GET', `voices/${voice}/access`)).body.reason, 'on-demand');
  assert.equal((await h.call(bob, 'GET', `voices/${voice}/access`)).status, 404);
  h.advance(290 - 124 - 10); // 10 min before Alice's slot: her GPU warms with her voice
  await h.call(boss, 'POST', 'admin/tick');
  assert.deepEqual([...h.preloaded].sort(), [voice, 'bob'].sort(), 'Alice and Bob share the time: both GPUs warm');
  assert.equal(new Set(h.preloadedOwners).size, 2, 'one reserved GPU each');
  assert.ok(h.preloadedOwners.every((owner) => /^reserved:studio-p-/u.test(owner)));
  assert.ok(h.sent.some((m) => m.to.includes(alice) && /starts soon/u.test(m.subject)), 'reminder as the GPU warms');
  h.advance(11);
  assert.equal((await h.call(boss, 'GET', `voices/${voice}/access`)).body.allowed, true);
  assert.equal((await h.call(alice, 'GET', `voices/${voice}/access`)).body.reason, 'in-slot');
  assert.equal((await h.call(alice, 'POST', `voices/${voice}/pronunciations`, { word: 'cohesin', soundsLike: 'koh hee sin' })).status, 200);
  assert.equal((await h.call(alice, 'POST', `voices/${voice}/pronunciations/apply`, {})).status, 200);

  // Feedback is stored for super users and changes nothing else (owner 2026-11-27):
  // her slot and GPU keep running, she keeps testing and may send more.
  const fed = await h.call(alice, 'POST', `submissions/${a1}/feedback`, { rating: 4, comment: 'Close!' });
  assert.equal(fed.status, 200, JSON.stringify(fed.body));
  assert.equal(h.released.length, 0, 'her GPU is not released');
  assert.ok(h.sent.some((m) => m.to.includes(boss) && /Feedback received/u.test(m.subject)));
  assert.equal((await h.call(alice, 'GET', `voices/${voice}/access`)).body.reason, 'in-slot');
  assert.equal((await h.call(alice, 'POST', `submissions/${a1}/feedback`, { rating: 5 })).status, 200, 'more feedback is fine');
  const final = (await h.call(boss, 'GET', 'admin/overview')).body;
  assert.equal(final.jobs.find((j) => j.id === a1).feedback[0].comment, 'Close!');
  assert.equal(final.jobs.find((j) => j.id === a1).feedback.length, 2);
});

test('super users can be added, renamed and removed by super users only', async () => {
  const h = harness();
  const boss = 'boss@ntu.edu.sg';
  assert.equal((await h.call('x@ntu.edu.sg', 'POST', 'admin/superusers', { email: 'y@ntu.edu.sg' })).status, 403);
  const added = await h.call(boss, 'POST', 'admin/superusers', { email: 'new@ntu.edu.sg', name: 'New' });
  assert.equal(added.status, 200);
  assert.equal((await h.call('new@ntu.edu.sg', 'GET', 'me')).body.role, 'superuser');
  assert.equal((await h.call('new@ntu.edu.sg', 'PUT', 'admin/superusers/new%40ntu.edu.sg', { name: 'Renamed' })).status, 200);
  assert.equal((await h.call('new@ntu.edu.sg', 'DELETE', 'admin/superusers/boss%40ntu.edu.sg', {})).status, 409);
  assert.equal((await h.call(boss, 'DELETE', 'admin/superusers/new%40ntu.edu.sg', {})).status, 200);
  assert.equal((await h.call('new@ntu.edu.sg', 'GET', 'me')).body.role, 'lecturer');
});

test('worker refusing a dispatch leaves the job queued', async () => {
  const h = harness();
  const store = createMemoryStore();
  const service = createStudioService({
    store, env: {}, clock: () => T0, newId: () => 'j',
    mailer: { send: async () => ({ status: 'skipped' }) },
    listVoices: async () => [], modelsFor: async () => null,
    readWorker: async () => ({ status: 'idle' }),
    startTraining: async () => { throw new Error('busy'); },
    startGpu: async () => ({}),
  });
  await (await import('./store.js')).updateState(store, (state) => {
    state.jobs.push({ id: 'j', ownerEmail: 'a@ntu.edu.sg', status: 'queued', queuedAt: new Date(T0).toISOString(), expName: 'a', sourceExpName: 'a', attempts: [], trainingConfig: {}, notifications: [], feedback: [], reviews: [] });
    return null;
  });
  await service.tick({ force: true });
  const job = store.snapshot().jobs[0];
  assert.equal(job.status, 'queued');
  assert.match(job.error, /busy/u);
  assert.ok(h);
});

test('email-only sign-in: a new address gets an account on the spot, no password needed', async () => {
  const h = harness({ realAuth: true });
  const first = await h.call('', 'POST', 'auth/login', { email: 'Dee.Lim@gmail.com' });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.created, true);
  assert.equal(first.body.email, 'dee.lim@gmail.com');
  assert.equal(first.body.name, 'dee lim');
  const me = await h.call('', 'GET', 'me', undefined, { 'x-vcs-entra-token': first.body.token });
  assert.equal(me.status, 200, JSON.stringify(me.body));
  assert.equal(me.body.role, 'lecturer');
  assert.equal(me.body.account, 'email');
  const again = await h.call('', 'POST', 'auth/login', { email: 'dee.lim@gmail.com' });
  assert.equal(again.status, 200);
  assert.equal(again.body.created, undefined);
  assert.equal((await h.call('', 'POST', 'auth/login', { email: 'not-an-email' })).status, 400);
  assert.equal((await h.call('', 'POST', 'auth/login', { email: 'x@ntu.edu.sg' })).status, 400, 'NTU uses Microsoft');
  assert.equal((await h.call('', 'POST', 'auth/register', { email: 'e@gmail.com', password: 'longenough' })).status, 401, 'no register route');
});

test('a super user address signs in with an emailed one-time code, never by email alone', async () => {
  const h = harness({ realAuth: true });
  const { updateState } = await import('./store.js');
  await updateState(h.store, (state) => { state.superusers.push({ email: 'boss@gmail.com', name: 'Boss' }); return null; });
  const asked = await h.call('', 'POST', 'auth/login', { email: 'Boss@gmail.com' });
  assert.equal(asked.status, 200, JSON.stringify(asked.body));
  assert.equal(asked.body.codeSent, true);
  assert.equal(asked.body.token, undefined, 'no session before the code');
  const mail = h.sent.filter((m) => m.to.includes('boss@gmail.com') && /sign-in code/u.test(m.subject));
  assert.equal(mail.length, 1);
  const code = mail[0].subject.match(/(\d{6})$/u)[1];
  await h.call('', 'POST', 'auth/login', { email: 'boss@gmail.com' });
  assert.equal(h.sent.filter((m) => /sign-in code/u.test(m.subject)).length, 1, 'no second email within a minute');
  const wrong = code === '000000' ? '111111' : '000000';
  assert.equal((await h.call('', 'POST', 'auth/login', { email: 'boss@gmail.com', code: wrong })).status, 400);
  const ok = await h.call('', 'POST', 'auth/login', { email: 'boss@gmail.com', code });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  const headers = { 'x-vcs-entra-token': ok.body.token };
  assert.equal((await h.call('', 'GET', 'me', undefined, headers)).body.role, 'superuser');
  assert.equal((await h.call('', 'GET', 'admin/overview', undefined, headers)).status, 200);
  assert.equal((await h.call('', 'POST', 'auth/login', { email: 'boss@gmail.com', code })).status, 400, 'a code works once');
});

test('a super user code stops working after five wrong tries', async () => {
  const h = harness({ realAuth: true });
  const { updateState } = await import('./store.js');
  await updateState(h.store, (state) => { state.superusers.push({ email: 'boss@gmail.com', name: 'Boss' }); return null; });
  await h.call('', 'POST', 'auth/login', { email: 'boss@gmail.com' });
  const code = h.sent.find((m) => /sign-in code/u.test(m.subject)).subject.match(/(\d{6})$/u)[1];
  const wrong = code === '000000' ? '111111' : '000000';
  for (let i = 0; i < 5; i += 1) await h.call('', 'POST', 'auth/login', { email: 'boss@gmail.com', code: wrong });
  assert.equal((await h.call('', 'POST', 'auth/login', { email: 'boss@gmail.com', code })).status, 400, 'locked after 5 tries');
});

test('a password identity is never a super user, even with a super user address', async () => {
  const h = harness();
  assert.equal((await h.call('boss@ntu.edu.sg', 'GET', 'me')).body.role, 'superuser');
  assert.equal((await h.call('boss@ntu.edu.sg', 'GET', 'me', undefined, { 'x-password': '1' })).body.role, 'lecturer');
  assert.equal((await h.call('boss@ntu.edu.sg', 'GET', 'admin/overview', undefined, { 'x-password': '1' })).status, 403);
});

test('super users record without the lecturer consent; lecturers still need it', async () => {
  const h = harness();
  const created = await h.call('boss@ntu.edu.sg', 'POST', 'submissions', { label: 'Reference' });
  assert.equal(created.status, 200, JSON.stringify(created.body));
});

test('a recording session is booked for a named person; they see only their own', async () => {
  const h = harness();
  const boss = 'boss@ntu.edu.sg';
  const at0 = (m) => new Date(T0 + m * MIN).toISOString();
  assert.equal((await h.call(boss, 'POST', 'admin/slots', { kind: 'recording', start: at0(60), end: at0(120), assigneeEmail: 'amy@gmail.com', assigneeName: 'Amy' })).status, 200);
  assert.equal((await h.call(boss, 'POST', 'admin/slots', { kind: 'recording', start: at0(60), end: at0(120), assigneeEmail: 'ben@gmail.com', assigneeName: 'Ben' })).status, 200, 'parallel sessions for different people');
  const published = await h.call(boss, 'POST', 'admin/slots/publish', {});
  assert.deepEqual(published.body.published.map((p) => p.kind), ['recordingBooked', 'recordingBooked']);
  const amy = (await h.call('amy@gmail.com', 'GET', 'me')).body;
  assert.equal(amy.recording.reason, 'open', 'before her session she may already record on her own');
  assert.equal(amy.recording.slot, undefined, 'sessions are not shown to lecturers');
  assert.equal(amy.sessions, undefined, 'no booking table for lecturers');
  h.advance(61);
  assert.equal((await h.call('amy@gmail.com', 'GET', 'me')).body.recording.allowed, true);
  assert.equal((await h.call('cat@gmail.com', 'GET', 'me')).body.recording.reason, 'open', 'someone with no session may still record on their own');
});

test('staff availability: first come hosts, the host confirms, others are emailed; delete restores', async () => {
  const h = harness();
  const boss = 'boss@ntu.edu.sg';
  const at0 = (m) => new Date(T0 + m * MIN).toISOString();
  await h.call(boss, 'POST', 'admin/superusers', { email: 'adam@ntu.edu.sg', name: 'Adam' });
  await h.call(boss, 'POST', 'admin/superusers', { email: 'teng@ntu.edu.sg', name: 'Teng Yu' });
  // Staff must be super users.
  assert.equal((await h.call(boss, 'POST', 'admin/slots', { kind: 'recording', start: at0(60), end: at0(120), hostNames: ['s'] })).status, 400);
  await h.call('adam@ntu.edu.sg', 'POST', 'admin/slots', { kind: 'recording', start: at0(60), end: at0(180), hostNames: ['Adam'] });
  await h.call('teng@ntu.edu.sg', 'POST', 'admin/slots', { kind: 'recording', start: at0(60), end: at0(120), hostNames: ['Teng Yu'] });
  await h.call('teng@ntu.edu.sg', 'POST', 'admin/slots', { kind: 'recording', start: at0(240), end: at0(300), hostNames: ['Teng Yu'] });
  await h.call(boss, 'POST', 'admin/slots/publish', {});
  // A lecturer booked 1-2: Adam marked the time first, so he hosts; Teng Yu's overlapping hour is overridden.
  const booked = await h.call(boss, 'POST', 'admin/slots', { kind: 'recording', start: at0(60), end: at0(120), assigneeEmail: 'lee@gmail.com', assigneeName: 'Dr Lee' });
  assert.equal(booked.status, 200, JSON.stringify(booked.body));
  const find = (body, test) => body.slots.find(test);
  const booking = find(booked.body, (slot) => slot.assigneeEmail === 'lee@gmail.com');
  const tengFree = find(booked.body, (slot) => slot.hostName === 'Teng Yu' && slot.start === at0(60));
  assert.deepEqual(booking.hostNames, ['Adam']);
  assert.equal(tengFree.overriddenBy.slotId, booking.id);
  assert.equal(find(booked.body, (slot) => slot.hostName === 'Teng Yu' && slot.start === at0(240)).overriddenBy, null);
  assert.equal(find(booked.body, (slot) => slot.hostName === 'Adam' && !slot.assigneeEmail).overriddenBy, null, 'the host keeps his own free time');
  assert.equal(booked.body.awaitingHost, 1);
  // Publish waits for Adam to confirm: nobody is emailed yet.
  assert.equal((await h.call(boss, 'POST', 'admin/slots/publish', {})).body.published.length, 0);
  // Adam confirming sends it at once: the lecturer is booked and Teng Yu is told to pick another time.
  const before = h.sent.length;
  assert.equal((await h.call(boss, 'PUT', `admin/slots/${booking.id}`, { confirmHost: true })).status, 403, 'only Adam confirms');
  assert.equal((await h.call('adam@ntu.edu.sg', 'DELETE', `admin/slots/${tengFree.id}`)).status, 403, "not Adam's free time");
  assert.equal((await h.call('adam@ntu.edu.sg', 'PUT', `admin/slots/${tengFree.id}`, { start: at0(70) })).status, 403);
  assert.equal((await h.call('teng@ntu.edu.sg', 'POST', 'admin/slots', { kind: 'recording', start: at0(300), end: at0(360), hostNames: ['Adam'] })).status, 403, "not someone else's free time");
  assert.equal((await h.call('adam@ntu.edu.sg', 'PUT', `admin/slots/${booking.id}`, { confirmHost: true })).status, 200);
  assert.deepEqual(h.sent.slice(before).map((m) => m.to).flat().sort(), ['lee@gmail.com', 'teng@ntu.edu.sg']);
  assert.equal((await h.call(boss, 'POST', 'admin/slots/publish', {})).body.published.length, 0, 'told once');
  // Deleting the booking gives Teng Yu his hour back, and he is told.
  await h.call(boss, 'DELETE', `admin/slots/${booking.id}`);
  assert.ok(h.sent.some((m) => m.to.includes('teng@ntu.edu.sg') && /free again/u.test(m.subject)));
});

test('staff availability: a booking with no free time under its host needs no confirming', async () => {
  const h = harness();
  const boss = 'boss@ntu.edu.sg';
  const at0 = (m) => new Date(T0 + m * MIN).toISOString();
  await h.call(boss, 'POST', 'admin/superusers', { email: 'teng@ntu.edu.sg', name: 'Teng Yu' });
  const booked = await h.call(boss, 'POST', 'admin/slots', { kind: 'recording', start: at0(60), end: at0(120), assigneeEmail: 'lee@gmail.com', hostNames: ['Teng Yu'] });
  assert.equal(booked.body.awaitingHost, 0);
  assert.deepEqual((await h.call(boss, 'POST', 'admin/slots/publish', {})).body.published.map((p) => p.email), ['lee@gmail.com']);
});

test('staff availability: free time marked after a hostless booking takes it, first come first', async () => {
  const h = harness();
  const boss = 'boss@ntu.edu.sg';
  const at0 = (m) => new Date(T0 + m * MIN).toISOString();
  await h.call(boss, 'POST', 'admin/superusers', { email: 'adam@ntu.edu.sg', name: 'Adam' });
  await h.call(boss, 'POST', 'admin/superusers', { email: 'teng@ntu.edu.sg', name: 'Teng Yu' });
  const booked = await h.call(boss, 'POST', 'admin/slots', { kind: 'recording', start: at0(60), end: at0(120), assigneeEmail: 'lee@gmail.com' });
  const booking = booked.body.slots.find((slot) => slot.assigneeEmail);
  assert.deepEqual(booking.hostNames, [], 'nobody free yet');
  await h.call('adam@ntu.edu.sg', 'POST', 'admin/slots', { kind: 'recording', start: at0(60), end: at0(120), hostNames: ['Adam'] });
  const after = await h.call('teng@ntu.edu.sg', 'POST', 'admin/slots', { kind: 'recording', start: at0(60), end: at0(120), hostNames: ['Teng Yu'] });
  const find = (test) => after.body.slots.find(test);
  assert.deepEqual(find((slot) => slot.id === booking.id).hostNames, ['Adam'], 'Adam marked it first');
  assert.equal(find((slot) => slot.hostName === 'Adam' && !slot.assigneeEmail).overriddenBy, null);
  assert.equal(find((slot) => slot.hostName === 'Teng Yu').overriddenBy.slotId, booking.id, 'Teng Yu is taken');
  assert.equal(after.body.awaitingHost, 1);
  const before = h.sent.length;
  await h.call('adam@ntu.edu.sg', 'PUT', `admin/slots/${booking.id}`, { confirmHost: true });
  assert.deepEqual(h.sent.slice(before).map((m) => m.to).flat().sort(), ['lee@gmail.com', 'teng@ntu.edu.sg']);
});

test('staff availability: undoing before Publish sends no "free again" email', async () => {
  const h = harness();
  const boss = 'boss@ntu.edu.sg';
  const at0 = (m) => new Date(T0 + m * MIN).toISOString();
  await h.call(boss, 'POST', 'admin/superusers', { email: 'adam@ntu.edu.sg', name: 'Adam' });
  await h.call(boss, 'POST', 'admin/superusers', { email: 'teng@ntu.edu.sg', name: 'Teng Yu' });
  await h.call('teng@ntu.edu.sg', 'POST', 'admin/slots', { kind: 'recording', start: at0(60), end: at0(120), hostNames: ['Teng Yu'] });
  await h.call('adam@ntu.edu.sg', 'POST', 'admin/slots', { kind: 'recording', start: at0(60), end: at0(120), hostNames: ['Adam'] });
  const booked = await h.call(boss, 'POST', 'admin/slots', { kind: 'recording', start: at0(60), end: at0(120), assigneeEmail: 'lee@gmail.com' });
  const booking = booked.body.slots.find((slot) => slot.assigneeEmail);
  await h.call(boss, 'DELETE', `admin/slots/${booking.id}`);
  assert.equal(h.sent.filter((m) => /availability/u.test(m.subject)).length, 0);
});

test('staff availability: the host can hand the booking to another free super user', async () => {
  const h = harness();
  const boss = 'boss@ntu.edu.sg';
  const at0 = (m) => new Date(T0 + m * MIN).toISOString();
  await h.call(boss, 'POST', 'admin/superusers', { email: 'adam@ntu.edu.sg', name: 'Adam' });
  await h.call(boss, 'POST', 'admin/superusers', { email: 'teng@ntu.edu.sg', name: 'Teng Yu' });
  await h.call('teng@ntu.edu.sg', 'POST', 'admin/slots', { kind: 'recording', start: at0(60), end: at0(120), hostNames: ['Teng Yu'] });
  await h.call('adam@ntu.edu.sg', 'POST', 'admin/slots', { kind: 'recording', start: at0(60), end: at0(120), hostNames: ['Adam'] });
  const booked = await h.call(boss, 'POST', 'admin/slots', { kind: 'recording', start: at0(60), end: at0(120), assigneeEmail: 'lee@gmail.com' });
  const booking = booked.body.slots.find((slot) => slot.assigneeEmail);
  assert.deepEqual(booking.hostNames, ['Teng Yu']);
  assert.equal((await h.call('adam@ntu.edu.sg', 'PUT', `admin/slots/${booking.id}`, { hostNames: ['Adam'] })).status, 403, 'only Teng Yu hands it on');
  assert.equal((await h.call('teng@ntu.edu.sg', 'PUT', `admin/slots/${booking.id}`, { hostNames: ['s'] })).status, 400, 'only super users');
  await h.call('teng@ntu.edu.sg', 'PUT', `admin/slots/${booking.id}`, { hostNames: ['Adam'] });
  const before = h.sent.length;
  await h.call('adam@ntu.edu.sg', 'PUT', `admin/slots/${booking.id}`, { confirmHost: true });
  assert.deepEqual(h.sent.slice(before).map((m) => m.to).flat().sort(), ['lee@gmail.com', 'teng@ntu.edu.sg']);
});

test('a super user can withdraw a stale upload', async () => {
  const h = harness();
  const boss = 'boss@ntu.edu.sg';
  const created = await h.call('amy@gmail.com', 'POST', 'submissions', { label: 'Half done', consent: { accepted: true, version: 'test-1' } });
  const id = created.body.jobId;
  const deleted = await h.call(boss, 'POST', `admin/jobs/${id}/cancel`, {});
  assert.equal(deleted.status, 200, JSON.stringify(deleted.body));
  assert.equal(deleted.body.jobs.find((job) => job.id === id)?.status, 'cancelled');
  assert.equal((await h.call('amy@gmail.com', 'GET', 'me')).body.recording.allowed, true, 'they can record and upload again');
  assert.equal((await h.call(boss, 'POST', `admin/jobs/${id}/cancel`, {})).status, 409, 'already deleted');
  assert.equal((await h.call(boss, 'POST', `admin/jobs/${id}/restore`, {})).status, 404, 'no restore any more');
  assert.ok(deleted.body.cleanupLog.length > 0, 'the withdraw is logged');
  const cleared = await h.call(boss, 'DELETE', 'admin/cleanup-log');
  assert.equal(cleared.status, 200);
  assert.deepEqual(cleared.body.cleanupLog, [], 'log cleared');
  assert.equal((await h.call('amy@gmail.com', 'DELETE', 'admin/cleanup-log')).status, 403, 'super users only');
});

test('starting a set twice before uploading reuses the same entry', async () => {
  const h = harness();
  const consent = { accepted: true, version: 'test-1' };
  const first = await h.call('amy@gmail.com', 'POST', 'submissions', { label: 'Amy', consent });
  const again = await h.call('amy@gmail.com', 'POST', 'submissions', { label: 'Amy Tan', consent });
  assert.equal(again.status, 200, JSON.stringify(again.body));
  assert.equal(again.body.jobId, first.body.jobId, 'double tap / retry keeps one entry');
  const other = await h.call('bob@gmail.com', 'POST', 'submissions', { label: 'Bob', consent });
  assert.notEqual(other.body.jobId, first.body.jobId, 'never someone else\'s entry');
  const { state } = await h.store.read();
  const amy = state.jobs.filter((job) => job.ownerEmail === 'amy@gmail.com');
  assert.equal(amy.length, 1);
  assert.equal(amy[0].label, 'Amy Tan', 'the latest details win');
});

test('feedback keeps the structured answers', async () => {
  const h = harness();
  const { updateState } = await import('./store.js');
  await updateState(h.store, (state) => {
    state.jobs.push({ id: 'j1', ownerEmail: 'amy@gmail.com', status: 'approved', approvedExpName: 'x-amy-1', expName: 'x-amy-1', sourceExpName: 'x-amy-1', attempts: [], trainingConfig: {}, notifications: [], feedback: [], reviews: [], files: [] });
    return null;
  });
  const saved = await h.call('amy@gmail.com', 'POST', 'submissions/j1/feedback', {
    rating: 3, likeness: 'mostly', issues: ['wrong-words', 'bogus'], words: 'cohesin, apoptosis', comment: 'A bit fast',
  });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  const entry = h.store.snapshot().jobs[0].feedback[0];
  assert.deepEqual([entry.likeness, entry.issues, entry.words, entry.comment], ['mostly', ['wrong-words'], 'cohesin, apoptosis', 'A bit fast']);
});

test('Google sign-in: verified Gmail gets a session; bad token and NTU addresses do not', async () => {
  const googleVerifier = { verify: async (credential) => {
    if (credential === 'good') return { email: 'gee@gmail.com', name: 'Gee' };
    if (credential === 'ntu') return { email: 'someone@ntu.edu.sg', name: 'N' };
    const error = new Error('Google sign-in token is not valid.'); error.code = 'bad_signature'; throw error;
  } };
  const h = harness({ realAuth: true, googleVerifier });
  const signedIn = await h.call('', 'POST', 'auth/google', { credential: 'good' });
  assert.equal(signedIn.status, 200, JSON.stringify(signedIn.body));
  assert.equal(signedIn.body.email, 'gee@gmail.com');
  const me = await h.call('', 'GET', 'me', undefined, { 'x-vcs-entra-token': signedIn.body.token });
  assert.equal(me.body.email, 'gee@gmail.com');
  assert.equal(me.body.role, 'lecturer');
  assert.equal(me.body.account, 'google');
  assert.equal((await h.call('', 'POST', 'auth/google', { credential: 'forged' })).status, 401);
  assert.equal((await h.call('', 'POST', 'auth/google', { credential: 'ntu' })).status, 400);
});

test('a Google-verified super user address is a super user', async () => {
  const googleVerifier = { verify: async () => ({ email: 'boss@gmail.com', name: 'Boss' }) };
  const h = harness({ realAuth: true, googleVerifier });
  const { store } = h;
  const { updateState } = await import('./store.js');
  await updateState(store, (state) => { state.superusers.push({ email: 'boss@gmail.com', name: 'Boss' }); return null; });
  const signedIn = await h.call('', 'POST', 'auth/google', { credential: 'good' });
  const me = await h.call('', 'GET', 'me', undefined, { 'x-vcs-entra-token': signedIn.body.token });
  assert.equal(me.body.role, 'superuser');
});

test('DELETE routes work with no body (CloudFront rejects a DELETE that has one)', async () => {
  const h = harness();
  const boss = 'boss@ntu.edu.sg';
  const at = (m) => new Date(T0 + m * MIN).toISOString();
  await h.call(boss, 'POST', 'admin/slots', { kind: 'recording', start: at(60), end: at(120), assigneeEmail: 'a@gmail.com', assigneeName: 'A' });
  const id = (await h.call(boss, 'POST', 'admin/slots/publish', {})).body.slots[0].id;
  const removed = await h.call(boss, 'DELETE', `admin/slots/${id}`);
  assert.equal(removed.status, 200, JSON.stringify(removed.body));
  assert.equal(removed.body.slots.length, 0);
  assert.ok(h.sent.some((m) => m.to.includes('a@gmail.com') && /cancelled/u.test(m.subject)));
  await h.call(boss, 'POST', 'admin/superusers', { email: 'two@ntu.edu.sg' });
  assert.equal((await h.call(boss, 'DELETE', 'admin/superusers/two%40ntu.edu.sg')).status, 200);
});

test('deleting or moving a test slot whose GPU is warming releases that GPU at once', async () => {
  const h = harness();
  const boss = 'boss@ntu.edu.sg';
  const { updateState } = await import('./store.js');
  await updateState(h.store, (state) => {
    state.jobs.push({ id: 'j1', ownerEmail: 'amy@gmail.com', status: 'approved', approvedExpName: 'x-amy-1', expName: 'x-amy-1', sourceExpName: 'x-amy-1', attempts: [], trainingConfig: {}, notifications: [], feedback: [], reviews: [{ at: new Date(T0).toISOString() }], files: [] });
    state.jobs.push({ id: 'j2', ownerEmail: 'ben@gmail.com', status: 'approved', approvedExpName: 'x-ben-1', expName: 'x-ben-1', sourceExpName: 'x-ben-1', attempts: [], trainingConfig: {}, notifications: [], feedback: [], reviews: [{ at: new Date(T0).toISOString() }], files: [] });
    return null;
  });
  const at = (m) => new Date(T0 + m * MIN).toISOString();
  const refused = await h.call(boss, 'POST', 'admin/slots', { kind: 'test', start: at(30), end: at(50), assigneeEmail: 'nobody@gmail.com' });
  assert.equal(refused.status, 400, 'no test slot without an approved voice');
  assert.equal(refused.body.code, 'VOICE_NOT_APPROVED');
  await h.call(boss, 'POST', 'admin/slots', { kind: 'test', start: at(45), end: at(65), assigneeEmail: 'amy@gmail.com' });
  await h.call(boss, 'POST', 'admin/slots', { kind: 'test', start: at(130), end: at(150), assigneeEmail: 'amy@gmail.com' });
  const slots = (await h.call(boss, 'POST', 'admin/slots/publish', {})).body.slots;
  assert.equal((await h.call(boss, 'PUT', `admin/slots/${slots[0].id}`, { assigneeEmail: 'nobody@gmail.com' })).status, 400, 'nor handed to someone unapproved');
  // Amy chatting with her approved voice keeps the fixed GPU on; others cannot.
  assert.equal((await h.call('nobody@gmail.com', 'POST', 'voices/x-amy-1/activity')).status, 404, 'someone else\'s voice is not even visible');
  const activity = await h.call('amy@gmail.com', 'POST', 'voices/x-amy-1/activity');
  assert.equal(activity.status, 200, JSON.stringify(activity.body));
  assert.equal(activity.body.demand, 'testing');
  h.advance(15); // 30 min before the first slot: Amy's GPU warms
  await h.call(boss, 'POST', 'admin/tick');
  assert.equal(h.preloaded.length, 1);
  assert.equal(h.released.length, 0);
  // Moving it to later is saved but held: the GPU keeps warming for the published time.
  const held = await h.call(boss, 'PUT', `admin/slots/${slots[0].id}`, { start: at(200), end: at(220) });
  assert.equal(held.status, 200);
  assert.equal(h.released.length, 0, 'nothing changes before Publish');
  assert.equal(held.body.draftCount, 1, 'the held change counts towards Publish');
  // Publish: the warming GPU is given back now.
  assert.equal((await h.call(boss, 'POST', 'admin/slots/publish', {})).status, 200);
  assert.equal(h.released.length, 1);
  assert.match(h.released[0], /^reserved:studio-p-/u);
  // Deleting a slot that never warmed releases nothing.
  assert.equal((await h.call(boss, 'DELETE', `admin/slots/${slots[1].id}`)).status, 200);
  assert.equal(h.released.length, 1);
  // Moving it back to soon (inside the 30 min warm-up): nothing until Publish,
  // then it warms on the publish itself, with no wait for the scheduled check.
  assert.equal((await h.call(boss, 'PUT', `admin/slots/${slots[0].id}`, { start: at(45), end: at(65) })).status, 200);
  assert.equal(h.preloaded.length, 1, 'not before Publish');
  assert.equal((await h.call(boss, 'POST', 'admin/slots/publish', {})).status, 200);
  assert.equal(h.preloaded.length, 2, 'warmed on the publish itself');
  // Discard: a held change is thrown away and nothing is left to publish.
  await h.call(boss, 'PUT', `admin/slots/${slots[0].id}`, { start: at(300), end: at(320) });
  const discarded = await h.call(boss, 'DELETE', `admin/slots/${slots[0].id}/pending`);
  assert.equal(discarded.status, 200);
  assert.equal(discarded.body.draftCount, 0);
  assert.equal(discarded.body.slots.find((slot) => slot.id === slots[0].id).start, at(45));
});

test('a super user can upload for someone: the voice is theirs to follow and test', async () => {
  const h = harness();
  const boss = 'boss@ntu.edu.sg';
  const lee = 'lee@gmail.com';
  assert.equal((await h.call('carol@gmail.com', 'POST', 'submissions', { label: 'x', forEmail: lee, consent: { accepted: true, version: 'v' } })).status, 403, 'only super users upload for others');
  const created = await h.call(boss, 'POST', 'submissions', { label: 'Lee voice', forEmail: 'Lee@Gmail.com', forName: 'Dr Lee' });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const id = created.body.jobId;
  const presigned = await h.call(boss, 'POST', `submissions/${id}/presign`, { files: [{ name: 'a.wav', type: 'audio/wav' }] });
  assert.equal(presigned.status, 200, 'the uploader finishes the upload');
  const submitted = await h.call(boss, 'POST', `submissions/${id}/submit`, withAudio(presigned.body.uploads.map((u) => u.key)));
  assert.equal(submitted.status, 200, JSON.stringify(submitted.body));
  const mine = submitted.body.jobs.find((job) => job.id === id);
  assert.equal(mine.forEmail, lee, 'the uploader sees who it is for');
  const theirs = (await h.call(lee, 'GET', 'me')).body.jobs;
  assert.equal(theirs.length, 1, 'the person sees it when they sign in');
  assert.ok(['queued', 'training'].includes(theirs[0].status), theirs[0].status);
  assert.ok(!h.sent.some((m) => m.to.includes(lee)), 'and is not emailed a receipt');
});

test('one voice, one run: no second voice for someone until their run is reset', async () => {
  const h = harness();
  const boss = 'boss@ntu.edu.sg';
  const lee = 'lee@gmail.com';
  const send = async () => {
    const created = await h.call(boss, 'POST', 'submissions', { label: 'Lee voice', forEmail: lee, forName: 'Dr Lee' });
    if (created.status !== 200) return created;
    const presigned = await h.call(boss, 'POST', `submissions/${created.body.jobId}/presign`, { files: [{ name: 'a.wav', type: 'audio/wav' }] });
    return h.call(boss, 'POST', `submissions/${created.body.jobId}/submit`, withAudio(presigned.body.uploads.map((u) => u.key)));
  };
  assert.equal((await send()).status, 200);
  const blocked = await send();
  assert.equal(blocked.status, 409, 'second voice while the first is on the line');
  assert.match(blocked.body.error || JSON.stringify(blocked.body), /already has a voice/u);
  const { updateState } = await import('./store.js');
  let firstId = '';
  await updateState(h.store, (state) => {
    const first = state.jobs.find((job) => job.ownerEmail === lee);
    first.status = 'approved';
    first.approvedExpName = first.expName;
    first.testingClosedAt = new Date(T0).toISOString();
    firstId = first.id;
    return null;
  });
  assert.equal((await h.call(boss, 'POST', `admin/jobs/${firstId}/reset-person`, {})).status, 200, 'reset the finished run');
  assert.equal((await h.call(lee, 'GET', 'me')).body.jobs.length, 0, 'their page starts fresh');
  assert.equal((await h.call(lee, 'GET', 'me')).body.recording.allowed, true, 'and can record again');
  assert.equal((await send()).status, 200, 'a new voice after the reset');
});

test('uploading a new voice for someone whose run is finished resets it; their page follows the new set', async () => {
  const h = harness();
  const boss = 'boss@ntu.edu.sg';
  const lee = 'lee@gmail.com';
  const send = async () => {
    const created = await h.call(boss, 'POST', 'submissions', { label: 'Lee voice', forEmail: lee, forName: 'Dr Lee' });
    if (created.status !== 200) return created;
    const presigned = await h.call(boss, 'POST', `submissions/${created.body.jobId}/presign`, { files: [{ name: 'a.wav', type: 'audio/wav' }] });
    return h.call(boss, 'POST', `submissions/${created.body.jobId}/submit`, withAudio(presigned.body.uploads.map((u) => u.key)));
  };
  assert.equal((await send()).status, 200);
  const { updateState } = await import('./store.js');
  const at = (m) => new Date(T0 + m * MIN).toISOString();
  await updateState(h.store, (state) => {
    const first = state.jobs.find((job) => job.ownerEmail === lee);
    first.status = 'approved';
    first.approvedExpName = first.expName;
    first.reviews.push({ decision: 'approve', expName: first.expName, at: at(1) });
    return null;
  });
  // A test slot still to come: refused (owner 2026-11-30: deny while on the line).
  await h.call(boss, 'POST', 'admin/slots', { kind: 'test', start: at(60), end: at(80), assigneeEmail: lee, assigneeName: 'Dr Lee' });
  await h.call(boss, 'POST', 'admin/slots/publish', {});
  const early = await send();
  assert.equal(early.status, 409, 'a test slot is still to come');
  assert.match(early.body.error, /test slot still to come/u);
  // Slot over (no feedback needed): the new upload resets the old run by itself.
  h.advance(90);
  const fresh = await send();
  assert.equal(fresh.status, 200, JSON.stringify(fresh.body));
  const page = (await h.call(lee, 'GET', 'me')).body;
  assert.equal(page.jobs.length, 1, 'only the new set on their page');
  assert.equal(page.jobs[0].status, 'queued');
  const overview = (await h.call(boss, 'GET', 'admin/overview')).body;
  assert.ok((overview.cleanupLog || []).some((entry) => entry.action === 'reset' && /new voice uploaded/u.test(entry.note)), 'logged in Clean up');
});

test('sessions and test slots that are over are not sent to the console', async () => {
  const h = harness();
  const boss = 'boss@ntu.edu.sg';
  const at = (m) => new Date(T0 + m * MIN).toISOString();
  await h.call(boss, 'POST', 'admin/slots', { kind: 'recording', start: at(10), end: at(70), assigneeEmail: 'r@gmail.com', assigneeName: 'R' });
  await h.call(boss, 'POST', 'admin/slots/publish', {});
  assert.equal((await h.call(boss, 'GET', 'admin/overview')).body.slots.length, 1, 'upcoming is shown');
  h.advance(30);
  assert.equal((await h.call(boss, 'GET', 'admin/overview')).body.slots.length, 1, 'running is shown');
  h.advance(45);
  assert.equal((await h.call(boss, 'GET', 'admin/overview')).body.slots.length, 0, 'over: gone');
});

test('Part 2: a submission saves the script read for each recording, for training to label with', async () => {
  const h = harness();
  const user = 'dana@ntu.edu.sg';
  const created = await h.call(user, 'POST', 'submissions', { label: 'Dana', specialty: 'GI bleeding', consent: { accepted: true, version: 'test-1' } });
  const id = created.body.jobId;
  const presigned = await h.call(user, 'POST', `submissions/${id}/presign`, { files: [{ name: 'reading.wav', type: 'audio/wav' }, { name: 'terms.wav', type: 'audio/wav' }] });
  const [reading, terms] = presigned.body.uploads.map((u) => u.key);
  const submitted = await h.call(user, 'POST', `submissions/${id}/submit`, {
    keys: [reading, terms],
    sources: { [reading]: 'recorded', [terms]: 'recorded' },
    seconds: { [reading]: 300, [terms]: 300 },
    knownText: { [terms]: 'Melaena means black, tarry stool.', 'training/datasets/other/raw/x.wav': 'Not this set.' },
  });
  assert.equal(submitted.status, 200, JSON.stringify(submitted.body));
  const saved = h.written.find((entry) => entry.key.endsWith('/known-text.json'));
  assert.ok(saved, 'known text written beside the raw audio');
  assert.match(saved.key, /^training\/datasets\/[^/]+\/known-text\.json$/u);
  assert.deepEqual(saved.value.files, { 'terms.wav': 'Melaena means black, tarry stool.' });
  assert.equal(saved.value.specialty, 'GI bleeding');
  assert.equal(submitted.body.jobs[0].specialty, 'GI bleeding');
});

test('Part 2: long scripts go to S3, not the submit body (the WAF refuses bodies over 8 KB)', async () => {
  const stored = {};
  const h = harness({ stored });
  const user = 'dana@ntu.edu.sg';
  const created = await h.call(user, 'POST', 'submissions', { label: 'Dana', consent: { accepted: true, version: 'test-1' } });
  const id = created.body.jobId;
  const presigned = await h.call(user, 'POST', `submissions/${id}/presign`, { files: [{ name: 'reading.wav', type: 'audio/wav' }] });
  const { knownTextUpload } = presigned.body;
  assert.match(knownTextUpload.key, /^training\/datasets\/[^/]+\/known-text\.upload\.json$/u);
  assert.equal(knownTextUpload.url, `https://s3/${knownTextUpload.key}`);
  const [reading] = presigned.body.uploads.map((u) => u.key);
  const script = 'The quick brown fox. '.repeat(1500);
  const missing = await h.call(user, 'POST', `submissions/${id}/submit`, { keys: [reading], seconds: { [reading]: 700 }, knownTextUploaded: true });
  assert.equal(missing.status, 400, 'a script that never reached storage is not silently dropped');
  stored[knownTextUpload.key] = { version: 1, knownText: { [reading]: script } };
  const body = { keys: [reading], seconds: { [reading]: 700 }, knownTextUploaded: true };
  assert.ok(JSON.stringify(body).length < 8 * 1024);
  const submitted = await h.call(user, 'POST', `submissions/${id}/submit`, body);
  assert.equal(submitted.status, 200, JSON.stringify(submitted.body));
  const saved = h.written.find((entry) => entry.key.endsWith('/known-text.json'));
  assert.equal(saved.value.files['reading.wav'], script.trim());
});

test('Part 2: a submission without known text writes no known-text file', async () => {
  const h = harness();
  await submit(h, 'erin@ntu.edu.sg', 'Erin');
  assert.equal(h.written.filter((entry) => entry.key.endsWith('/known-text.json')).length, 0);
});

test('Part 2: term list and scenario routes call the AI with validated input', async () => {
  const asked = [];
  const callModel = async (messages) => {
    asked.push(messages.at(-1).content);
    return asked.length === 1
      ? { terms: Array.from({ length: 50 }, (_, i) => `term ${i}`) }
      : { title: 'Ward round', paragraphs: ['We discuss term 1 and term 2 together today on the ward.'] };
  };
  const h = harness({ callModel });
  const list = await h.call('fay@ntu.edu.sg', 'POST', 'specialty/terms', { specialty: 'Cardiology', count: 50 });
  assert.equal(list.status, 200, JSON.stringify(list.body));
  assert.equal(list.body.terms.length, 50);
  assert.match(asked[0], /Cardiology/u);
  const scenario = await h.call('fay@ntu.edu.sg', 'POST', 'specialty/scenarios', { specialty: 'Cardiology', terms: ['term 1', 'term 2'] });
  assert.equal(scenario.status, 200, JSON.stringify(scenario.body));
  assert.equal(scenario.body.title, 'Ward round');
  assert.equal((await h.call('fay@ntu.edu.sg', 'POST', 'specialty/terms', { specialty: 'Cardiology', count: 7 })).status, 400);
});

test('Part 2: generating without an OpenAI key says it is not set up', async () => {
  const h = harness();
  const res = await h.call('gus@ntu.edu.sg', 'POST', 'specialty/terms', { specialty: 'Cardiology', count: 50 });
  assert.equal(res.status, 503);
  assert.match(res.body.error, /OpenAI key/u);
});

test('Part 2: AI generation is refused once a person has submitted, and counted per day', async () => {
  const callModel = async () => ({ terms: Array.from({ length: 50 }, (_, i) => `term ${i}`) });
  const h = harness({ callModel });
  const hana = 'hana@ntu.edu.sg';
  assert.equal((await h.call(hana, 'POST', 'specialty/terms', { specialty: 'GI', count: 50 })).status, 200);
  const { state } = await h.store.read();
  assert.equal(state.aiUsage[hana].terms, 1, 'the call is counted');
  await submit(h, hana, 'Hana');
  const refused = await h.call(hana, 'POST', 'specialty/terms', { specialty: 'GI', count: 50 });
  assert.equal(refused.status, 403);
});

// 2026-11-25: Nathanael's voice (trained on 29 s) could not speak, and his slot
// kept "warming" for an hour while GPUs restarted. Now the warm-up stops, his
// GPU is given back at once, and the super users are told why, once.
test('a slot whose voice cannot load stops warming, frees the GPU and reports to admins once', async () => {
  const failure = {
    modelKey: 'mk-nat6', voiceProfileId: 'cs-nat_6-v1', runName: 'cs-nat_6', failures: 2, failedAt: T0,
    stage: 'boot', reason: 'Training audio too short: the voice was trained on only 29 s of clean speech (at least 10 min is needed). Re-record and retrain.', action: 'rerecord',
  };
  const h = harness({
    preloadAnswer: () => ({ state: 'VOICE_FAILED', canStartConversation: false, message: 'This voice could not be loaded.', voiceFailure: failure }),
    voiceFailures: [failure],
  });
  const nat = 'nat@ntu.edu.sg';
  await h.store.write({
    schemaVersion: 1, superusers: [], history: [], lastTickAt: 0,
    jobs: [{ id: 'j1', ownerEmail: nat, ownerName: 'Nat', status: 'approved', expName: 'cs-nat_6', approvedExpName: 'cs-nat_6', attempts: [], files: [], feedback: [], notifications: [], reviews: [{ decision: 'approve', at: new Date(T0 - 3_600_000).toISOString() }], createdAt: new Date(T0 - 86_400_000).toISOString() }],
    slots: [{ id: 's1', kind: 'test', status: 'published', assigneeEmail: nat, assigneeName: 'Nat', start: new Date(T0 + 10 * MIN).toISOString(), end: new Date(T0 + 130 * MIN).toISOString() }],
  }, null);

  await h.call('boss@ntu.edu.sg', 'POST', 'admin/tick', {});
  let { state } = await h.store.read();
  assert.equal(state.slots[0].warm.state, 'VOICE_FAILED');
  assert.match(state.slots[0].warm.reason, /too short/u);
  assert.equal(state.slots[0].warm.action, 'rerecord');
  assert.ok(state.slots[0].gpuReleasedAt, 'GPU given back at once');
  assert.equal(h.released.length, 1);
  const reports = h.sent.filter((mail) => /could not be loaded/u.test(mail.subject));
  assert.equal(reports.length, 1);
  assert.deepEqual(reports[0].to, ['boss@ntu.edu.sg']);
  assert.equal(state.voiceFailures[0].ownerEmail, nat);
  // The slot is closed (it cannot happen) and they are told once, by email and on their page.
  assert.ok(state.slots[0].completedAt, 'slot closed');
  assert.equal(state.slots[0].closedReason, 'voice-failed');
  assert.equal(h.sent.filter((mail) => mail.subject === 'Your voice test cannot go ahead' && mail.to.includes(nat)).length, 1);
  const page = await h.call(nat, 'GET', 'me');
  assert.equal(page.body.voiceFailed.voiceName, 'cs-nat_6');

  // Next ticks: nothing is retried for that voice, nobody is emailed again.
  const asked = h.preloaded.length;
  h.advance(5);
  await h.call('boss@ntu.edu.sg', 'POST', 'admin/tick', {});
  ({ state } = await h.store.read());
  assert.equal(h.preloaded.length, asked, 'no more warm-up asks');
  assert.equal(h.sent.filter((mail) => /could not be loaded/u.test(mail.subject)).length, 1);
  assert.equal(h.sent.filter((mail) => mail.subject === 'Your voice test cannot go ahead').length, 1, 'lecturer told once');
  assert.equal(wf.gpuDemand(state, T0 + 20 * MIN), '', 'the failed slot keeps no GPU on');

  // The console shows it.
  const overview = await h.call('boss@ntu.edu.sg', 'GET', 'admin/overview');
  assert.equal(overview.body.voiceFailures[0].voiceName, 'cs-nat_6');
});

test('withdrawing a person gives their GPU back too', async () => {
  const h = harness();
  const nat = 'nat@ntu.edu.sg';
  await h.store.write({
    schemaVersion: 1, superusers: [], history: [], lastTickAt: 0,
    jobs: [{ id: 'j1', ownerEmail: nat, ownerName: 'Nat', status: 'approved', expName: 'cs-nat_6', approvedExpName: 'cs-nat_6', attempts: [], files: [], feedback: [], notifications: [], reviews: [], createdAt: new Date(T0).toISOString(), queuedAt: new Date(T0).toISOString() }],
    slots: [],
  }, null);
  const res = await h.call('boss@ntu.edu.sg', 'POST', 'admin/jobs/j1/cancel', {});
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(h.released.length, 1);
});

test('a submission under 10 minutes of audio is refused', async () => {
  const h = harness();
  const user = 'short@ntu.edu.sg';
  const created = await h.call(user, 'POST', 'submissions', { label: 'Short', consent: { accepted: true, version: 'test-1' } });
  const presigned = await h.call(user, 'POST', `submissions/${created.body.jobId}/presign`, { files: [{ name: 'a.wav', type: 'audio/wav' }] });
  const refused = await h.call(user, 'POST', `submissions/${created.body.jobId}/submit`, withAudio(presigned.body.uploads.map((u) => u.key), 29));
  assert.equal(refused.status, 400);
  assert.match(refused.body.error, /At least 10 minutes/u);
  const missing = await h.call(user, 'POST', `submissions/${created.body.jobId}/submit`, { keys: presigned.body.uploads.map((u) => u.key) });
  assert.equal(missing.status, 400);
});

// Lecturer page through a retest (2026-11-25): slot over without feedback ->
// feedback asked on their page; a retest booked -> that slot is shown instead;
// retest running -> testing; retest over -> feedback asked again.
test('lecturer page follows a retest: feedback after the slot, then the new slot', async () => {
  const h = harness();
  const boss = 'boss@ntu.edu.sg';
  const amy = 'amy@gmail.com';
  const { updateState } = await import('./store.js');
  await updateState(h.store, (state) => {
    state.jobs.push({ id: 'j1', ownerEmail: amy, status: 'approved', approvedExpName: 'x-amy-1', expName: 'x-amy-1', sourceExpName: 'x-amy-1', attempts: [], trainingConfig: {}, notifications: [], feedback: [], reviews: [{ at: new Date(T0).toISOString() }], files: [] });
    return null;
  });
  const at = (m) => new Date(T0 + m * MIN).toISOString();
  assert.equal((await h.call(boss, 'POST', 'admin/slots', { kind: 'test', start: at(10), end: at(30), assigneeEmail: amy })).status, 200);
  await h.call(boss, 'POST', 'admin/slots/publish', {});
  h.advance(20);
  let page = (await h.call(amy, 'GET', 'me')).body;
  assert.ok(page.activeSlot, 'in the slot: testing');
  h.advance(15);
  page = (await h.call(amy, 'GET', 'me')).body;
  assert.equal(page.activeSlot, null);
  assert.ok(page.testedSlot, 'slot over: the page asks for feedback');
  assert.equal(page.mySlot, null);
  const retest = await h.call(boss, 'POST', 'admin/slots', { kind: 'test', start: at(120), end: at(140), assigneeEmail: amy });
  assert.equal(retest.status, 200, JSON.stringify(retest.body));
  await h.call(boss, 'POST', 'admin/slots/publish', {});
  page = (await h.call(amy, 'GET', 'me')).body;
  assert.equal(page.mySlot.start, at(120), 'retest booked: shown as their next test time');
  h.advance(90);
  page = (await h.call(amy, 'GET', 'me')).body;
  assert.equal(page.activeSlot.start, at(120), 'retest running: testing again');
  h.advance(25);
  page = (await h.call(amy, 'GET', 'me')).body;
  assert.equal(page.activeSlot, null);
  assert.equal(page.testedSlot.start, at(120), 'retest over: feedback asked for this one');
});

test('super user uploads new audio for an approved set: retrains, status updates, old voice kept', async () => {
  const h = harness();
  const alice = 'alice@ntu.edu.sg';
  const boss = 'boss@ntu.edu.sg';
  const a1 = await submit(h, alice, 'Lecture voice');
  h.advance(31);
  h.finishWorker('alice');
  await h.call(boss, 'POST', 'admin/tick');
  assert.equal((await h.call(boss, 'POST', `admin/jobs/${a1}/review`, { decision: 'approve' })).status, 200);
  assert.equal((await h.call(alice, 'GET', 'me')).body.jobs[0].status, 'ready');

  assert.equal((await h.call(alice, 'POST', `admin/jobs/${a1}/new-audio`, { files: [{ name: 'n.wav' }] })).status, 403, 'super users only');
  assert.equal((await h.call(boss, 'POST', `admin/jobs/${a1}/new-audio`, { files: [{ name: 'n.txt' }] })).status, 400);
  // Never tested (no feedback, no slot): allowed, after the super user confirms (owner 2026-12-04).
  const unconfirmed = await h.call(boss, 'POST', `admin/jobs/${a1}/new-audio`, { files: [{ name: 'new take.wav', type: 'audio/wav' }] });
  assert.deepEqual([unconfirmed.status, unconfirmed.body.code], [409, 'CONFIRM_TRAIN_AGAIN']);
  const started = await h.call(boss, 'POST', `admin/jobs/${a1}/new-audio`, { files: [{ name: 'new take.wav', type: 'audio/wav' }], confirmed: true });
  assert.equal(started.status, 200, JSON.stringify(started.body));
  const keys = started.body.uploads.map((u) => u.key);
  assert.ok(keys[0].startsWith(`training/datasets/${started.body.voiceName}/raw/`));
  assert.notEqual(started.body.voiceName, 'alice', 'a fresh dataset folder, old recordings untouched');
  assert.equal((await h.call(boss, 'POST', `admin/jobs/${a1}/new-audio/submit`, { keys: ['training/datasets/alice/raw/x.wav'], seconds: {} })).status, 400, 'old folder refused');
  assert.equal((await h.call(boss, 'POST', `admin/jobs/${a1}/new-audio/submit`, withAudio(keys, 60))).status, 400, 'needs 10 minutes');

  const done = await h.call(boss, 'POST', `admin/jobs/${a1}/new-audio/submit`, { ...withAudio(keys), reasons: ['robotic'], knownText: { [keys[0]]: 'Melaena and haematochezia.' } });
  const script = h.written.find((w) => w.key === `training/datasets/${started.body.voiceName}/known-text.json`);
  assert.deepEqual(script?.value.files, { 'new_take.wav': 'Melaena and haematochezia.' }, 'a script sent with new audio labels its clips');
  assert.equal(done.status, 200, JSON.stringify(done.body));
  const job = done.body.jobs.find((j) => j.id === a1);
  assert.equal(job.status, 'training', 'dispatched straight away');
  assert.equal(h.started.at(-1).expName, started.body.voiceName);
  assert.equal(h.started.at(-1).config.sourceExpName, started.body.voiceName);
  assert.ok(!h.sent.some((m) => m.to.includes(alice) && /retrain/iu.test(m.subject)), 'new audio emails the lecturer nothing');
  const mine = (await h.call(alice, 'GET', 'me')).body.jobs[0];
  assert.equal(mine.status, 'training');
  assert.equal(mine.attempt, 2, 'their page shows Retraining');
  const voices = (await h.call(boss, 'GET', 'admin/overview')).body;
  assert.ok(JSON.stringify(voices).includes('"alice"'), 'old voice still listed');

  // Training the new audio lands back in QC.
  h.advance(31);
  h.finishWorker(started.body.voiceName);
  const tick = await h.call(boss, 'POST', 'admin/tick');
  assert.equal(tick.body.jobs.find((j) => j.id === a1).status, 'review');
});

test('a word fixed by anyone is in the shared dictionary for everyone; only staff remove other people\'s words', async () => {
  const [alice, bob, boss] = ['alice@ntu.edu.sg', 'bob@ntu.edu.sg', 'boss@ntu.edu.sg'];
  const h = harness();
  const saved = await h.call(alice, 'POST', 'pronunciations', { word: 'Ramipril', arpabet: 'r ae1 m ih p r ih l' });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  const seen = await h.call(bob, 'GET', 'pronunciations?search=rami');
  assert.equal(seen.body.entries[0].arpabet, 'R AE1 M IH0 P R IH0 L');
  assert.equal(seen.body.entries[0].canRemove, false);
  assert.equal(seen.body.entries[0].updatedBy, undefined, 'other lecturers do not see who');
  assert.equal((await h.call(bob, 'DELETE', 'pronunciations?word=ramipril')).status, 403);

  // Bob corrects it by ear; the exact sounds stay on file for training.
  assert.equal((await h.call(bob, 'POST', 'pronunciations', { word: 'ramipril', soundsLike: 'ram' })).status, 400);
  assert.equal((await h.call(bob, 'POST', 'pronunciations', { word: 'ramipril', soundsLike: 'ram ih pril' })).status, 200);
  const stored = JSON.parse(h.shared.get('pronunciation-dictionary/english/medical.json').toString());
  assert.equal(stored.entries.length, 1);
  assert.equal(stored.entries[0].arpabet, 'R AE1 M IH0 P R IH0 L');
  const staff = await h.call(boss, 'GET', 'pronunciations');
  assert.equal(staff.body.entries[0].soundsLike, 'ram ih pril');
  assert.equal(staff.body.entries[0].updatedBy, bob);
  assert.equal((await h.call(boss, 'DELETE', 'pronunciations?word=Ramipril')).body.totalWords, 0);
});
