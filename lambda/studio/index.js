// Voice Studio API (/api/studio/*): the recording portal (lecturers upload or
// record audio, which queues training) and the studio portal (super users
// review, book GPU slots and manage super users; lecturers test their approved
// voice inside their slot, tune its pronunciation and leave feedback).
//
// Who you are comes only from the verified Microsoft token; a super user is
// someone on the stored list or in STUDIO_SUPERUSERS. Everything else is a
// lecturer, who only ever sees their own jobs and voices.
import { createHash, randomInt, randomUUID } from 'crypto';
import path from 'path';
import { ok, err, preflight, parseJsonBody } from '../shared/cors.js';
import { createLiveAuthGuard } from '../shared/liveAuth.js';
import { generatePresignedPutUrl, headObject, getObject, uploadBuffer } from '../shared/s3.js';
import { sanitizeFilename } from '../shared/paths.js';
import { describeVoiceIdentity, nextVoiceName, normalizeEmail } from '../shared/voiceIdentity.js';
import { gpuGet, gpuPost, inferencePost } from '../shared/gpuWorker.js';
import { listTrainedVoiceNames, bestModelsForVoice } from '../shared/trainedVoices.js';
import * as wf from './workflow.js';
import { createS3StateStore, updateState } from './store.js';
import {
  ACCOUNTS_KEY, findAccount, normalizeAccounts, requiresMicrosoft, validateEmailSignIn,
} from './accounts.js';
import { createGoogleVerifier } from './googleToken.js';
import { signStudioSession, STUDIO_SESSION_DAYS } from '../shared/studioSession.js';
import { createMailer, emailConfigured, formatSgt, templates } from './mailer.js';
import { deleteShared, findShared, saveShared, searchShared } from '../pronunciation-dictionary/index.js';
import { sharedEntry, sharedView, validatePronunciation, voiceDictionaryKey } from './pronunciation.js';
import {
  chargeAiUse, createOpenAiCaller, generateTermList, knownTextFiles, validateScenarioRequest, validateTermsRequest, writeScenario,
} from './specialtyTerms.js';

const SIGN_IN_CODE_MINUTES = 10;
const SIGN_IN_CODE_TRIES = 5;
const codeHash = (email, code) => createHash('sha256').update(`studio-sign-in:${email}:${code}`).digest('hex');

// Voice Studio accepts any Microsoft account, so outside addresses get x- voice names.
const STUDIO_IDENTITY = Object.freeze({ allowExternal: true });
const AUDIO_EXTS = new Set(['.wav', '.mp3', '.ogg', '.flac', '.m4a']);
const MAX_FILES = 100;

// The reading scripts sent with a set go to S3 like the audio does: in the
// submit body they pass the CloudFront WAF's 8 KB body limit (a full standard
// script alone is ~25 KB) and the submit is refused with a bare 403.
const knownTextUploadKey = (expName) => `training/datasets/${expName}/known-text.upload.json`;
async function presignKnownText(service, expName) {
  const key = knownTextUploadKey(expName);
  const { url } = await service.presign(key, 'application/json');
  return { key, url };
}
// body.knownText is still read for a client from before the S3 upload.
async function sentKnownText(service, body, expName) {
  if (!body.knownTextUploaded) return body.knownText;
  const stored = await service.readJson(knownTextUploadKey(expName));
  if (!stored) throw wf.clientError(400, 'The reading scripts did not reach storage; please submit again');
  return stored.knownText;
}
const TICK_INTERVAL_MS = 45_000;
// A run the worker no longer reports is declared lost only after this long, so
// a worker restart mid-dispatch is not mistaken for a failure.
const LOST_RUN_GRACE_MS = 5 * 60_000;

const BUSY_WORKER_STATUSES = new Set(['waiting', 'running', 'queued', 'waiting-for-client']);

function workerBusy(state) {
  if (!state || typeof state !== 'object') return false;
  if (Number(state.queueDepth) > 0) return true;
  return BUSY_WORKER_STATUSES.has(String(state.status || '').toLowerCase());
}

async function defaultStartGpu() {
  const { startGpuInstance } = await import('../instance/index.js');
  return startGpuInstance();
}

// Gets a lecturer's voice ready for their test slot on a GPU of their own
// (ownerKey: studioPersonOwner), and keeps asking for it through the slot (each
// ask counts as use, so the GPU is never idled out or switched under them).
// Returns the coordinator's answer (state, canStartConversation, …).
async function defaultPreloadVoice(voiceName, ownerKey, ownerEmail = '') {
  const [{ createVoiceProfileResolver }, { prepareCoordinatedModel }, { buildVoiceProfileId }, { ensureVoiceProfileRecord }] = await Promise.all([
    import('../shared/voiceProfileRuntime.js'),
    import('../shared/modelCoordinator.js'),
    import('../shared/voiceIdentity.js'),
    import('../voice-profile/index.js'),
  ]);
  // A voice nobody has opened yet has no saved record; the warm-up would fail
  // with "Voice profile … not found" every tick (2026-11-23). Create it first.
  const ensured = await ensureVoiceProfileRecord(voiceName, { ownerEmail });
  if (ensured.error) throw new Error(ensured.error);
  const body = await createVoiceProfileResolver()({ voiceProfileId: buildVoiceProfileId(voiceName), text: 'Voice Studio slot warm-up.' });
  return prepareCoordinatedModel(body, { allowScale: true, source: 'models-select', ownerKey });
}

// A person's GPU once their slot is over with none following soon: released so
// it shuts down now rather than after the idle timer.
async function defaultReleaseSlotGpu(ownerKey) {
  const { releaseCoordinatedOwner } = await import('../shared/modelCoordinator.js');
  return releaseCoordinatedOwner(ownerKey);
}

async function defaultListVoiceFailures() {
  const { listVoiceFailures } = await import('../shared/modelCoordinator.js');
  return listVoiceFailures();
}

async function personOwner(email) {
  const { studioPersonOwner } = await import('../shared/modelCoordinator.js');
  return studioPersonOwner(email);
}

async function readJsonObject(key) {
  if (!(await headObject(key))) return null;
  return JSON.parse((await getObject(key)).toString('utf-8'));
}

export function createStudioService({
  store = createS3StateStore(),
  accountStore = createS3StateStore({ key: ACCOUNTS_KEY, normalize: normalizeAccounts }),
  mailer = createMailer(),
  env = process.env,
  clock = () => Date.now(),
  newId = () => randomUUID(),
  listVoices = () => listTrainedVoiceNames(),
  modelsFor = (name) => bestModelsForVoice(name),
  readWorker = () => gpuGet('/train/current'),
  startTraining = (body) => gpuPost('/train', body),
  startGpu = defaultStartGpu,
  presign = (key, type) => generatePresignedPutUrl(key, type),
  head = (key) => headObject(key),
  readJson = readJsonObject,
  writeJson = (key, value) => uploadBuffer(key, Buffer.from(JSON.stringify(value, null, 2)), 'application/json'),
  sharedDictionary = { readObject: getObject, writeObject: uploadBuffer },
  applyPronunciation = (voiceName) => inferencePost('/inference/start', { pronunciationVoice: voiceName }),
  preloadVoice = defaultPreloadVoice,
  releaseSlotGpu = defaultReleaseSlotGpu,
  // Voices the GPU coordinator marked as unable to speak (any site).
  listVoiceFailures = defaultListVoiceFailures,
  // Part 2 term lists and scenarios. OPENAI_API_KEY is a console-set secret on the Lambda.
  callModel = createOpenAiCaller({ apiKey: env.OPENAI_API_KEY || '', model: env.STUDIO_TERMS_MODEL || undefined }),
} = {}) {
  async function takenVoiceNames(state) {
    const trained = await listVoices();
    const studio = state.jobs.flatMap((job) => [job.expName, job.sourceExpName, job.pendingAudio?.sourceExpName, ...job.attempts.map((a) => a.expName)]);
    return [...new Set([...trained, ...studio].filter(Boolean))];
  }

  async function notify(jobId, kind, to, message) {
    const result = await mailer.send(to, message);
    try {
      await updateState(store, (state) => {
        const job = jobId ? wf.findJob(state, jobId) : null;
        if (!job) return { skipWrite: true };
        job.notifications.push({ kind, to: [].concat(to), status: result.status, error: result.error || '', at: new Date(clock()).toISOString() });
        job.notifications = job.notifications.slice(-30);
        return null;
      });
    } catch (error) {
      console.warn('[studio] could not record notification', error.message);
    }
    return result;
  }

  function superuserEmails(state) {
    return wf.listSuperusers(state, env).map((entry) => entry.email);
  }

  /**
   * Moves the training queue forward. Safe to call from any request and from
   * the scheduled idle check: every transition is claimed with a conditional
   * write, and the worker call happens only after the claim is saved.
   */
  async function tick({ force = false } = {}) {
    const now = clock();
    const { state: snapshot } = await store.read();
    if (!force && now - (snapshot.lastTickAt || 0) < TICK_INTERVAL_MS) {
      return { skipped: true, demand: wf.gpuDemand(snapshot, now) };
    }

    let worker = null;
    try {
      worker = await readWorker();
    } catch {
      worker = null;
    }

    const running = snapshot.jobs.find((job) => job.status === 'training');
    let finishedOk = null;
    if (running) {
      const mine = worker && worker.expName === running.expName;
      const status = String(worker?.status || '').toLowerCase();
      if (mine && status === 'complete') finishedOk = Boolean(await modelsFor(running.expName));
      else if (mine && ['error', 'stopped'].includes(status)) finishedOk = false;
      else if (worker && !mine && now - Date.parse(running.startedAt || 0) > LOST_RUN_GRACE_MS) {
        finishedOk = Boolean(await modelsFor(running.expName));
      }
    }

    const events = [];
    const { state } = await updateState(store, (draft) => {
      draft.lastTickAt = now;
      events.length = 0;
      const job = running ? wf.findJob(draft, running.id) : null;
      if (job && job.status === 'training' && finishedOk !== null) {
        const error = finishedOk ? '' : (worker?.expName === job.expName && worker?.error) || 'The training run was lost or produced no model';
        wf.markTrainingFinished(draft, job, { ok: finishedOk, error, now });
        events.push({ kind: finishedOk ? 'readyForReview' : 'trainingFailed', jobId: job.id });
      }
      return null;
    });

    for (const event of events) {
      const job = wf.findJob(state, event.jobId);
      // Only super users hear that training finished. The lecturer's first
      // email after training is the one Approve sends, once QC passes
      // (Dr Ng, 2026-12-09).
      await notify(job.id, event.kind, superuserEmails(state), templates[event.kind]({ job, env }));
    }

    // Dispatch the next job when the GPU is up and its trainer is free.
    const next = wf.nextJobToTrain(state, now);
    let dispatched = null;
    if (next && worker && !workerBusy(worker)) {
      const claim = await updateState(store, (draft) => {
        const job = wf.findJob(draft, next.id);
        if (!job || job.status !== 'queued' || wf.nextJobToTrain(draft, now)?.id !== job.id) return { skipWrite: true };
        wf.markTrainingStarted(job, { sessionId: '', now });
        return { claimed: true };
      });
      if (claim.result?.claimed) {
        const job = wf.findJob(claim.state, next.id);
        try {
          const response = await startTraining({
            expName: job.expName,
            email: job.ownerEmail,
            config: {
              ...job.trainingConfig,
              headless: true,
              notifyOwner: false,
              sourceExpName: job.sourceExpName,
            },
          });
          await updateState(store, (draft) => {
            const current = wf.findJob(draft, job.id);
            if (current) current.sessionId = response?.sessionId || '';
            return null;
          });
          dispatched = job.id;
        } catch (error) {
          // The worker refused (busy with a run from the training site, or
          // restarting): give the slot back and try again on the next tick.
          await updateState(store, (draft) => {
            const current = wf.findJob(draft, job.id);
            if (current?.status === 'training') {
              current.status = 'queued';
              current.startedAt = null;
              current.error = `Waiting for the GPU: ${error.message}`.slice(0, 300);
            }
            return null;
          });
        }
      }
    }

    // "Your test time starts soon" — sent once, as the GPU starts warming for it.
    for (const slot of wf.slotsToRemind(state, now)) {
      const claim = await updateState(store, (draft) => {
        const current = wf.findSlot(draft, slot.id);
        if (!current || current.reminderSentAt) return { skipWrite: true };
        current.reminderSentAt = new Date(now).toISOString();
        return { claimed: true };
      });
      if (claim.result?.claimed) await mailer.send(slot.assigneeEmail, templates.slotReminder({ slot, env }));
    }

    // Session reminders: recording (day before, then shortly before) and the
    // test slot's same-day email. Claimed first so it is sent once.
    for (const { slot, kind, key } of wf.sessionRemindersDue(state, now)) {
      // A test of a voice that cannot load is not happening: no reminder.
      if (wf.slotKind(slot) === 'test' && wf.personVoiceFailed(state, slot.assigneeEmail)) continue;
      const claim = await updateState(store, (draft) => {
        const current = wf.findSlot(draft, slot.id);
        if (!current || current.reminders?.[kind] === key || wf.reminderKey(current) !== key) return { skipWrite: true };
        current.reminders = { ...(current.reminders || {}), [kind]: key };
        return { claimed: true };
      });
      if (!claim.result?.claimed) continue;
      const message = wf.slotKind(slot) === 'recording'
        ? templates.recordingReminder({ slot, kind, env })
        : templates.testDayReminder({ slot, env });
      await mailer.send(slot.assigneeEmail, message);
    }

    // Each test slot holds a GPU of its person's own from 30 min before it to
    // its end (and across a short gap to their next): ask for their voice on
    // every tick, and keep the warm-up state on the slot for everyone to see.
    // Several people in one slot each get their own GPU, warmed in parallel.
    const preloaded = [];
    const voiceFailedPeople = [];
    const holds = wf.gpuHolds(state, now);
    await Promise.all(holds.map(async (hold) => {
      const voiceName = wf.preloadVoiceFor(state, hold.slot);
      if (!voiceName) return;
      // This voice cannot speak: reported, GPU given back, nothing more tried
      // (owner 2026-11-25). A newly approved voice for them warms as usual.
      if (wf.warmFailed(hold.slot, voiceName)) return;
      // Already known broken (another slot or site found it): no GPU is asked
      // for; the slot is closed below like one that found it itself.
      const known = (state.voiceFailures || []).find((entry) => entry.voiceName === voiceName);
      if (known) {
        await updateState(store, (draft) => {
          const current = wf.findSlot(draft, hold.slot.id);
          if (!current || wf.warmFailed(current, voiceName)) return { skipWrite: true };
          current.warm = wf.nextWarmState(current.warm, { state: 'VOICE_FAILED', voiceFailure: known }, now, voiceName);
          return null;
        });
        voiceFailedPeople.push(hold.slot.assigneeEmail);
        return;
      }
      let capacity = null;
      try {
        capacity = await preloadVoice(voiceName, await personOwner(hold.slot.assigneeEmail), hold.slot.assigneeEmail);
        preloaded.push(voiceName);
      } catch (error) {
        capacity = { state: 'ERROR', message: error.message };
        console.warn(`[studio] slot warm-up of ${voiceName} failed (retried next tick): ${error.message}`);
      }
      await updateState(store, (draft) => {
        const current = wf.findSlot(draft, hold.slot.id);
        if (!current) return { skipWrite: true };
        current.warm = wf.nextWarmState(current.warm, capacity, now, voiceName);
        if (current.warm.state === 'READY' && !current.preloadedAt) current.preloadedAt = new Date(now).toISOString();
        return null;
      });
      if (capacity?.state === 'VOICE_FAILED') voiceFailedPeople.push(hold.slot.assigneeEmail);
    }));

    // Their voice cannot load: stop and give their GPU back at once (also one
    // still booting), instead of keeping it warm for a voice that never speaks.
    for (const email of [...new Set(voiceFailedPeople)]) {
      try {
        await releaseSlotGpu(await personOwner(email));
        // Their slot is closed too (owner 2026-11-25): it cannot happen, so it
        // holds nothing and they are told once, by email and on their page.
        const closed = await updateState(store, (draft) => {
          const told = [];
          for (const slot of draft.slots.filter((item) => wf.sameNtuPerson(item.assigneeEmail, email) && wf.warmFailed(item))) {
            slot.gpuReleasedAt = slot.gpuReleasedAt || new Date(now).toISOString();
            if (!slot.completedAt && wf.slotEnd(slot) > now) {
              slot.completedAt = new Date(now).toISOString();
              slot.closedReason = 'voice-failed';
            }
            if (!slot.voiceFailedNotifiedAt) {
              slot.voiceFailedNotifiedAt = new Date(now).toISOString();
              told.push({ ...slot });
            }
          }
          return { told };
        });
        for (const slot of closed.result?.told || []) {
          await mailer.send(slot.assigneeEmail, templates.voiceFailedLecturer({ slot, env }))
            .catch((error) => console.warn('[studio] voice failure email to the lecturer failed', error.message));
        }
      } catch (error) {
        console.warn(`[studio] GPU release after a voice failure failed (retried next tick): ${error.message}`);
      }
    }

    await reportVoiceFailures(now);

    // A person's slot is over and none follows soon: give their GPU back (shuts down now).
    const finished = wf.slotsToRelease(state, now);
    for (const email of [...new Set(finished.map((slot) => slot.assigneeEmail))]) {
      try {
        await releaseSlotGpu(await personOwner(email));
        await updateState(store, (draft) => {
          for (const slot of finished.filter((item) => wf.sameNtuPerson(item.assigneeEmail, email))) {
            const current = wf.findSlot(draft, slot.id);
            if (current) current.gpuReleasedAt = new Date(now).toISOString();
          }
          return null;
        });
      } catch (error) {
        console.warn(`[studio] slot GPU release failed (retried next tick): ${error.message}`);
      }
    }

    const demand = wf.gpuDemand(state, now);
    let gpuStart = null;
    if (demand && !worker) {
      try {
        gpuStart = await startGpu();
      } catch (error) {
        gpuStart = { error: error.message };
      }
    }
    return { skipped: false, demand, dispatched, preloaded, workerReachable: Boolean(worker), gpuStart };
  }

  // Voices that cannot speak, from every site: kept for the console and emailed
  // to the super users once each (owner 2026-11-25: report errors to admins).
  async function reportVoiceFailures(now) {
    let failures = [];
    try {
      failures = await listVoiceFailures();
    } catch (error) {
      console.warn('[studio] could not read voice failures', error.message);
      return;
    }
    if (!failures?.length) return;
    const claim = await updateState(store, (draft) => {
      const fresh = wf.mergeVoiceFailures(draft, failures, now);
      for (const entry of fresh) entry.reportedAt = new Date(now).toISOString();
      return { fresh: fresh.map((entry) => ({ ...entry })) };
    });
    const fresh = claim.result?.fresh || [];
    if (fresh.length === 0) return;
    const { state } = await store.read();
    const to = superuserEmails(state);
    if (to.length === 0) return;
    for (const failure of fresh) {
      await mailer.send(to, templates.voiceFailed({ failure, env })).catch((error) => console.warn('[studio] voice failure email failed', error.message));
    }
  }

  // Gives one person's test GPU back now.
  async function releasePersonGpu(email) {
    await releaseSlotGpu(await personOwner(email));
  }

  return { store, accountStore, tick, takenVoiceNames, notify, superuserEmails, env, clock, newId, presign, head, readJson, writeJson, sharedDictionary, applyPronunciation, readWorker, mailer, listVoices, releaseSlotGpu: releasePersonGpu, callModel };
}

// ── HTTP ─────────────────────────────────────────────────────────────────

const ROUTE = /^\/api\/studio\/(.+?)\/?$/u;

function segmentsOf(routePath) {
  const match = String(routePath || '').match(ROUTE);
  if (!match) return [];
  return match[1].split('/').map((part) => {
    try {
      return decodeURIComponent(part);
    } catch {
      return '';
    }
  });
}

function respondError(error, event) {
  if (error?.statusCode) {
    const response = err(error.statusCode, error.message, event);
    if (error.code) {
      response.body = JSON.stringify({ error: error.message, code: error.code, ...(error.clash ? { clash: error.clash } : {}) });
    }
    return response;
  }
  console.error('[studio]', error);
  return err(500, error?.message || 'Voice Studio error', event);
}

export function createHandler({
  service = createStudioService(),
  authGuard = createLiveAuthGuard({ forceStudio: true }),
  googleVerifier = null,
} = {}) {
  const { store, env, clock, newId } = service;
  const google = googleVerifier || createGoogleVerifier({ clientId: env.STUDIO_GOOGLE_CLIENT_ID || '' });

  async function identify(event) {
    if (!authGuard) throw wf.clientError(503, 'Voice Studio sign-in is not configured');
    let identity;
    try {
      identity = await authGuard.authorize(event);
    } catch {
      throw wf.clientError(401, 'Please sign in again');
    }
    if (identity?.synthetic || !identity?.email) throw wf.clientError(403, 'A signed-in account is required');
    // Email-only sessions (and older password ones) are unverified addresses (owner 2026-11-30).
    const passwordAccount = identity.passwordAccount === true;
    const via = identity.via === 'google' ? 'google' : identity.via === 'email-code' || passwordAccount ? 'email' : 'microsoft';
    return { email: String(identity.email).trim().toLowerCase(), passwordAccount, via };
  }

  // One-time sign-in code for super-user addresses: 6 digits, 10 minutes, 5 tries,
  // stored only as a hash in the accounts document (never the console state).
  async function superuserCodeLogin(email, name, code) {
    const now = clock();
    const typed = String(code || '').replace(/\D/gu, '');
    if (!typed) {
      let fresh = '';
      await updateState(service.accountStore, (accounts) => {
        const current = accounts.codes[email];
        // A code sent under a minute ago still stands: do not flood the inbox.
        if (current && now - Date.parse(current.sentAt) < 60_000) return { skipWrite: true };
        fresh = String(randomInt(0, 1_000_000)).padStart(6, '0');
        accounts.codes[email] = { hash: codeHash(email, fresh), sentAt: new Date(now).toISOString(), expiresAt: new Date(now + SIGN_IN_CODE_MINUTES * 60_000).toISOString(), tries: 0 };
        return null;
      });
      if (fresh) {
        const result = await service.mailer.send(email, templates.signInCode({ code: fresh, minutes: SIGN_IN_CODE_MINUTES }));
        if (result.status !== 'sent') throw wf.clientError(503, 'We could not email your sign-in code. Please try again, or sign in with Microsoft.');
      }
      return { codeSent: true, email, minutes: SIGN_IN_CODE_MINUTES };
    }
    let outcome = 'none';
    await updateState(service.accountStore, (accounts) => {
      const current = accounts.codes[email];
      if (!current || Date.parse(current.expiresAt) <= now || current.tries >= SIGN_IN_CODE_TRIES) {
        outcome = 'expired';
        if (current) delete accounts.codes[email];
        return current ? null : { skipWrite: true };
      }
      if (codeHash(email, typed) === current.hash) {
        outcome = 'ok';
        delete accounts.codes[email];
      } else {
        outcome = 'wrong';
        current.tries += 1;
      }
      return null;
    });
    if (outcome === 'expired') throw wf.clientError(400, 'That code has expired. Press "Send a new code".');
    if (outcome !== 'ok') throw wf.clientError(400, 'That code is not right. Check the email and try again.');
    return session({ email, name, via: 'email-code' });
  }

  // Email-only sign-in (owner 2026-11-30): type an email and go in; a new address
  // gets an account on the spot. Nothing is verified, so these sessions are never
  // super users. A super-user address instead gets a one-time code emailed to it
  // (owner 2026-11-30: Gmail super users had no way in); entering it signs them in verified.
  async function emailLogin(body) {
    const { email, name } = validateEmailSignIn(body, env);
    const { state } = await store.read();
    if (wf.isSuperuser(state, email, env)) return superuserCodeLogin(email, name, body.code);
    let account = null;
    let created = false;
    await updateState(service.accountStore, (accounts) => {
      account = findAccount(accounts, email);
      if (!account) {
        account = { email, name, createdAt: new Date(clock()).toISOString() };
        accounts.accounts.push(account);
        created = true;
      }
      return null;
    });
    return { ...session({ email, name: account.name || name, via: 'email' }), ...(created ? { created: true } : {}) };
  }

  // Email + password addresses are not verified, so they are never super users.
  function superuserOf(state, email, passwordAccount) {
    return (!passwordAccount || wf.passwordSuperuserAllowed(email, env)) && wf.isSuperuser(state, email, env);
  }

  function requireSuperuser(state, email, passwordAccount) {
    if (!superuserOf(state, email, passwordAccount)) throw wf.clientError(403, 'Super users only');
  }

  // "Sign in with Google": the address is verified by Google, so no password.
  async function googleLogin(body) {
    let verified;
    try {
      verified = await google.verify(body.credential);
    } catch (error) {
      throw wf.clientError(error.code === 'misconfigured' ? 503 : 401, error.message || 'Google sign-in failed');
    }
    if (requiresMicrosoft(verified.email, env)) throw wf.clientError(400, 'Please sign in with a Gmail account');
    const { state: accounts } = await service.accountStore.read();
    const name = verified.name || findAccount(accounts, verified.email)?.name || verified.email.split('@')[0];
    return session({ email: verified.email, name, via: 'google' });
  }

  function session({ email, name, via }) {
    const now = clock();
    try {
      return { token: signStudioSession({ email, name, via }, { env, now }), email, name, expiresAt: new Date(now + STUDIO_SESSION_DAYS * 86400_000).toISOString() };
    } catch (error) {
      throw wf.clientError(503, error.message);
    }
  }

  async function releaseGpuOf(personEmail) {
    if (!personEmail) return;
    try {
      await service.releaseSlotGpu(personEmail);
    } catch (error) {
      console.warn(`[studio] GPU release for a changed slot failed (it idles off instead): ${error.message}`);
    }
  }

  function ownJob(state, id, email) {
    const job = wf.findJob(state, id);
    // The person it is for, or the super user who uploaded it on their behalf.
    if (!job || !(wf.sameNtuPerson(job.ownerEmail, email) || (job.submittedBy && wf.sameNtuPerson(job.submittedBy, email)))) {
      throw wf.clientError(404, 'Recording set not found');
    }
    return job;
  }

  // A test slot added, moved or published inside its warm-up window starts
  // warming now, not at the next scheduled check (up to 5 min later). Only
  // then: no extra tick (and its emails) for anything else.
  async function warmNow() {
    try {
      const { state } = await store.read();
      if (!wf.gpuHolds(state, clock()).some((hold) => !hold.slot.warm)) return null;
      return await service.tick({ force: true });
    } catch (error) {
      console.warn('[studio] warm-up tick failed', error.message);
      return null;
    }
  }

  async function maybeTick() {
    try {
      return await service.tick();
    } catch (error) {
      console.warn('[studio] tick failed', error.message);
      return null;
    }
  }

  async function lecturerView(state, email, passwordAccount = false, via = 'google') {
    const now = clock();
    const superuser = superuserOf(state, email, passwordAccount);
    const estimates = new Map(wf.estimateQueue(state, { now, env }).map((entry) => [entry.jobId, entry]));
    const jobs = state.jobs
      // A reset run (recordingReopened) is over for them: their page starts fresh.
      .filter((job) => (wf.sameNtuPerson(job.ownerEmail, email) || (job.submittedBy && wf.sameNtuPerson(job.submittedBy, email))) && job.status !== 'cancelled' && !job.recordingReopened)
      .map((job) => wf.lecturerJob(job, estimates.get(job.id)))
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    return {
      email,
      role: superuser ? 'superuser' : 'lecturer',
      account: via,
      jobs,
      queueLength: wf.orderQueue(state.jobs.filter((job) => !job.fixture)).length + (state.jobs.some((job) => job.status === 'training' && !job.fixture) ? 1 : 0),
      trainingMinutes: wf.trainingMinutes(state, env),
      // Every voice of theirs, newest first (earlier runs too), with its name.
      voices: wf.visibleVoices(state, { email, superuser: false }).map((voiceName) => ({
        voiceName,
        label: state.jobs.find((job) => job.approvedExpName === voiceName)?.label || '',
        access: wf.voiceAccess(state, { email, voiceName, now, superuser: false }),
      })),
      // Whether recording is open now (sessions never change it).
      recording: wf.recordingAccess(state, { email, superuser }),
      // Sent a set before but every one was withdrawn: the page says to ask the team.
      withdrawnOnly: !jobs.some((job) => job.queuedAt) && wf.everSubmittedVoice(state, email),
      // GPU test slot (allocated by a super user after QC).
      mySlot: wf.upcomingSlotFor(state, email, now, 'test'),
      // Their last test slot that is over, so the page can say they have tested.
      testedSlot: (() => {
        const slot = wf.lastTestedSlotFor(state, email, now);
        return slot ? { id: slot.id, start: slot.start, end: slot.end, completedAt: slot.completedAt || null } : null;
      })(),
      // Their own slot running now. Not wf.currentSlot: that is the first slot of
      // anyone at this time, so a second person sharing the time got none.
      activeSlot: wf.activeSlotFor(state, email, now),
      // Their voice could not be loaded on a GPU: the page says so (and that the
      // team has been told) instead of offering a test that cannot work.
      voiceFailed: (() => {
        const failure = wf.personVoiceFailed(state, email);
        return failure ? { voiceName: failure.voiceName, action: failure.action || 'retrain', failedAt: failure.failedAt || null } : null;
      })(),
      now: new Date(now).toISOString(),
    };
  }

  async function adminView(fullState, viewer) {
    const state = wf.viewFor(fullState, viewer, env);
    const now = clock();
    let worker = null;
    try {
      worker = await service.readWorker();
    } catch {
      worker = null;
    }
    // Everyone a super user can book or upload for (not super users): signed-up
    // accounts plus anyone who already has a voice or a booking.
    let signedUp = [];
    try {
      signedUp = (await service.accountStore.read()).state?.accounts || [];
    } catch {
      signedUp = [];
    }
    const users = new Map();
    const addUser = (email, name, isAccount = false) => {
      const key = String(email || '').trim().toLowerCase();
      if (!key || wf.isSuperuser(fullState, key, env)) return;
      const current = users.get(key);
      users.set(key, { email: key, name: current?.name || String(name || '').trim(), signedUp: Boolean(current?.signedUp || isAccount) });
    };
    signedUp.forEach((account) => addUser(account.email, account.name, true));
    state.jobs.forEach((job) => addUser(job.ownerEmail, job.ownerName));
    state.slots.forEach((slot) => addUser(slot.assigneeEmail, slot.assigneeName));
    const estimates = new Map(wf.estimateQueue(state, { now, gpuRunning: Boolean(worker), env }).map((entry) => [entry.jobId, entry]));
    const unpublished = state.slots.filter((slot) => (slot.status === 'draft' && !wf.awaitsHost(state, slot)) || slot.pending);
    return {
      jobs: state.jobs
        .filter((job) => job.status !== 'uploading' || now - Date.parse(job.createdAt) < 24 * 3600_000)
        .map((job) => ({ ...wf.publicJob(job, estimates.get(job.id)), testSlot: wf.latestTestSlotFor(state, job.ownerEmail, job.createdAt),
          canReset: !job.recordingReopened && ['approved', 'scheduled'].includes(job.status) && wf.runFinished(state, job.ownerEmail, now),
          testingFinished: wf.runFinished(state, job.ownerEmail, now),
          trainAgainWarning: wf.trainAgainWarning(state, job.ownerEmail, now, job.ownerName || job.ownerEmail) }))
        .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))),
      queue: wf.orderQueue(state.jobs).map((job) => job.id),
      slots: state.slots
        // Only what is still to come or running: a session or test slot that is
        // over (or a test the lecturer finished early) is not shown anywhere.
        .filter((slot) => slot.status !== 'cancelled' && wf.slotEnd(slot) > now)
        .sort((a, b) => a.start.localeCompare(b.start)),
      draftCount: unpublished.length,
      draftCounts: {
        recording: unpublished.filter((slot) => wf.slotKind(slot) === 'recording').length,
        test: unpublished.filter((slot) => wf.slotKind(slot) === 'test').length,
      },
      // Bookings waiting for their host to confirm (Publish leaves them as drafts).
      awaitingHost: state.slots.filter((slot) => wf.awaitsHost(state, slot)).length,
      people: [...new Map(state.jobs.filter((job) => job.status !== 'uploading').map((job) => [job.ownerEmail, {
        email: job.ownerEmail,
        name: job.ownerName,
        approvedVoices: state.jobs.filter((other) => other.ownerEmail === job.ownerEmail && ['approved', 'scheduled'].includes(other.status)).map((other) => other.approvedExpName),
      }])).values()],
      users: [...users.values()].sort((a, b) => (a.name || a.email).localeCompare(b.name || b.email)),
      // Test slots holding a GPU now (one per person).
      currentSlots: wf.gpuHolds(state, now).map((hold) => ({ ...hold.slot, phase: hold.phase })),
      // Voices that could not be loaded on a GPU (any site), newest first, with why.
      voiceFailures: [...(state.voiceFailures || [])].reverse().slice(0, 20),
      superusers: wf.listSuperusers(state, env),
      // Tools > Clean up: every set (old unfinished uploads too) and the log.
      records: wf.cleanupRecords(state, now),
      cleanupLog: [...(state.cleanupLog || [])].reverse().slice(0, 50),
      trainingMinutes: wf.trainingMinutes(state, env),
      maxAttempts: wf.MAX_TRAINING_ATTEMPTS,
      rejectReasons: wf.REJECT_REASONS,
      feedbackIssues: wf.FEEDBACK_ISSUES,
      feedbackLikeness: wf.FEEDBACK_LIKENESS,
      emailConfigured: emailConfigured(env),
      worker: worker
        ? { reachable: true, status: worker.status || 'idle', expName: worker.expName || '', busy: workerBusy(worker) }
        : { reachable: false },
      now: new Date(now).toISOString(),
    };
  }

  async function voiceAccessFor(email, voiceName, passwordAccount = false) {
    const { state } = await store.read();
    const superuser = superuserOf(state, email, passwordAccount);
    const visible = wf.visibleVoices(state, { email, superuser });
    if (!visible.includes(voiceName)) {
      throw wf.clientError(404, 'Voice not found');
    }
    return { state, superuser, access: wf.voiceAccess(state, { email, voiceName, now: clock(), superuser }) };
  }

  async function chargeAiGeneration(email, passwordAccount, kind) {
    await updateState(store, (state) => {
      const superuser = superuserOf(state, email, passwordAccount);
      if (!wf.recordingAccess(state, { email, superuser }).allowed) {
        throw wf.clientError(403, 'Your recordings are already submitted, so there is nothing to generate.');
      }
      chargeAiUse(state, { email, kind, now: clock() });
      return null;
    });
  }

  // Records that a voice is being tried on this site (at most once a minute)
  // and ticks, so a stopped GPU starts now rather than on the 5-min schedule.
  async function recordTestActivity(field, now) {
    await updateState(store, (state) => {
      if (now - Date.parse(state[field] || 0) < 60_000) return { skipWrite: true };
      state[field] = new Date(now).toISOString();
      return null;
    });
    const result = await service.tick({ force: true }).catch((error) => ({ error: error.message }));
    return { recorded: true, demand: result?.demand || '', gpuStart: result?.gpuStart || null };
  }

  return async function studioHandler(event) {
    const method = event.requestContext?.http?.method || 'GET';
    if (method === 'OPTIONS') return preflight(event);
    const parts = segmentsOf(event.rawPath);
    let body = {};
    if (['POST', 'PUT', 'DELETE'].includes(method)) {
      try {
        body = parseJsonBody(event) || {};
      } catch {
        return err(400, 'Invalid JSON body', event);
      }
    }

    try {
      // "Sign in with Google": the only route without a token.
      // Sign-in routes: the only ones without a token.
      if (method === 'POST' && parts.length === 2 && parts[0] === 'auth' && ['google', 'login'].includes(parts[1])) {
        const handlers = { google: googleLogin, login: emailLogin };
        return ok(await handlers[parts[1]](body), {}, event);
      }
      const { email, passwordAccount, via } = await identify(event);
      const now = clock();
      const route = `${method} ${parts.map((part, index) => (index > 0 && part !== 'publish' && ['submissions', 'jobs', 'voices', 'superusers', 'slots'].includes(parts[index - 1]) ? ':id' : part)).join('/')}`;

      // ── Lecturer (and everyone) ──
      if (route === 'GET me') {
        await maybeTick();
        const { state } = await store.read();
        return ok(await lecturerView(state, email, passwordAccount, via), {}, event);
      }

      if (route === 'POST submissions') {
        // A super user may upload on someone's behalf (forEmail): the voice is
        // theirs, so when they sign in they see its status and can test it.
        const forEmail = normalizeEmail(body.forEmail);
        const owner = forEmail || email;
        const identity = describeVoiceIdentity(owner, STUDIO_IDENTITY);
        if (!identity.valid) throw wf.clientError(400, identity.error);
        const { result } = await updateState(store, async (state) => {
          const superuser = superuserOf(state, email, passwordAccount);
          if (forEmail && !superuser) throw wf.clientError(403, 'Only super users can upload for someone else');
          // Super users record their own reference voices and do not sign the lecturer consent.
          if (!superuser && (body.consent?.accepted !== true || !String(body.consent?.version || '').trim())) {
            throw wf.clientError(400, 'Please read and accept the consent form first');
          }
          const access = wf.recordingAccess(state, { email, superuser });
          if (!access.allowed) throw wf.clientError(409, 'Your recordings are already submitted. We email you as your voice moves along.');
          // One submission per person (same rule as booking): once it is in, what comes next is training.
          if (!superuser && wf.hasSubmittedVoice(state, email)) {
            throw wf.clientError(409, 'Your recordings are already submitted. We email you as your voice moves along.');
          }
          // One voice, one run per person (owner 2026-11-24). A finished run (approved,
          // test slots over) is reset when the new set is sent (owner 2026-11-30);
          // one still in progress refuses a second voice.
          if (forEmail && wf.hasSubmittedVoice(state, owner)) {
            if (!wf.runFinished(state, owner, now)) {
              throw wf.clientError(409, `${body.forName || owner} already has a voice on the line (training, quality check, or testing not finished: no feedback yet and a test slot still to come). Wait until it is finished, or Withdraw it.`);
            }
            // Finished by feedback with slots still booked: the upload cancels them (owner 2026-12-04).
            wf.assertTrainAgainConfirmed(state, owner, now, body.confirmed, body.forName || owner);
          }
          // A set started but never sent (a double tap, or a retry after a failed upload)
          // is picked up again instead of adding a second empty entry for the same person.
          const submittedBy = forEmail ? normalizeEmail(email) : '';
          const unsent = state.jobs.find((job) => job.status === 'uploading' && !(job.files || []).length
            && wf.sameNtuPerson(job.ownerEmail, owner) && normalizeEmail(job.submittedBy || '') === submittedBy);
          if (unsent) {
            const fresh = wf.createJob({ jobs: [] }, {
              id: unsent.id, ownerEmail: owner, ownerName: forEmail ? body.forName : body.name, expName: unsent.expName, label: body.label, specialty: body.specialty,
              consent: superuser ? null : body.consent, trainingConfig: superuser ? body.trainingConfig : null, now,
            });
            Object.assign(unsent, { ...fresh, sourceExpName: unsent.sourceExpName, ...(submittedBy ? { submittedBy } : {}) });
            if (!fresh.specialty) delete unsent.specialty;
            return { job: unsent };
          }
          const open = state.jobs.filter((job) => wf.sameNtuPerson(job.ownerEmail, owner) && ['uploading', 'queued'].includes(job.status));
          if (open.length >= 5) throw wf.clientError(429, `${forEmail || 'You'} already ${forEmail ? 'has' : 'have'} 5 recording sets waiting. Please wait for them to train.`);
          const expName = nextVoiceName(owner, await service.takenVoiceNames(state), STUDIO_IDENTITY);
          if (!expName) throw wf.clientError(409, 'Too many voices for this person; remove one first');
          const job = wf.createJob(state, {
            id: newId(), ownerEmail: owner, ownerName: forEmail ? body.forName : body.name, expName, label: body.label, specialty: body.specialty,
            consent: superuser ? null : body.consent, trainingConfig: superuser ? body.trainingConfig : null, now,
          });
          if (forEmail) job.submittedBy = normalizeEmail(email);
          return { job };
        });
        return ok({ job: wf.lecturerJob(result.job, null), jobId: result.job.id }, {}, event);
      }

      if (route === 'POST submissions/:id/presign') {
        const { state } = await store.read();
        const job = ownJob(state, parts[1], email);
        if (job.status !== 'uploading') throw wf.clientError(409, 'This recording set was already submitted');
        const files = Array.isArray(body.files) ? body.files : [];
        if (files.length === 0) throw wf.clientError(400, 'files array is required');
        if (files.length > MAX_FILES) throw wf.clientError(400, `At most ${MAX_FILES} files per recording set`);
        const uploads = [];
        for (const file of files) {
          const ext = path.extname(String(file?.name || '')).toLowerCase();
          if (!AUDIO_EXTS.has(ext)) throw wf.clientError(400, `"${file?.name}" is not a supported audio file (WAV, MP3, M4A, FLAC or OGG)`);
          const safeName = sanitizeFilename(file.name, 'recording');
          const key = `training/datasets/${job.sourceExpName}/raw/${safeName}`;
          const { url } = await service.presign(key, file.type || 'audio/wav');
          uploads.push({ name: file.name, filename: safeName, key, url });
        }
        return ok({ uploads, knownTextUpload: await presignKnownText(service, job.sourceExpName) }, {}, event);
      }

      if (route === 'POST submissions/:id/submit') {
        const { state: snapshot } = await store.read();
        const job = ownJob(snapshot, parts[1], email);
        const prefix = `training/datasets/${job.sourceExpName}/raw/`;
        const keys = Array.isArray(body.keys) ? body.keys.map(String) : [];
        if (keys.length === 0) throw wf.clientError(400, 'Upload at least one audio file');
        if (keys.some((key) => !key.startsWith(prefix) || key.slice(prefix.length).includes('/'))) {
          throw wf.clientError(400, 'Files must belong to this recording set');
        }
        const sources = body.sources && typeof body.sources === 'object' ? body.sources : {};
        const files = [];
        for (const key of keys) {
          const found = await service.head(key);
          if (found) files.push({ name: key.slice(prefix.length), bytes: Number(found.ContentLength || found.size || 0), source: sources[key] === 'recorded' ? 'recorded' : 'upload' });
        }
        if (files.length === 0) throw wf.clientError(400, 'None of the files reached storage; please upload again');
        // Minimum recording length (owner 2026-11-25: at least 10 min), counted
        // over the files that reached storage.
        const seconds = body.seconds && typeof body.seconds === 'object' ? body.seconds : {};
        const totalSeconds = wf.assertEnoughAudio(Object.fromEntries(files.map((file) => [file.name, seconds[`${prefix}${file.name}`]])));
        // Part 2 readings come with the script they read; training labels those clips with it
        // instead of the speech recogniser's guess at the medical terms.
        const known = knownTextFiles(await sentKnownText(service, body, job.sourceExpName), { prefix, keys: files.map((file) => `${prefix}${file.name}`) });
        if (Object.keys(known).length > 0) {
          await service.writeJson(`training/datasets/${job.sourceExpName}/known-text.json`, { version: 1, specialty: job.specialty || '', files: known });
        }
        const { result: sent } = await updateState(store, (state) => {
          const sending = ownJob(state, parts[1], email);
          let releaseFor = '';
          // Two sets started side by side: only one may go on the line (a super user's own reference sets are exempt).
          const ownReference = superuserOf(state, email, passwordAccount) && !sending.submittedBy;
          if (!ownReference && wf.hasSubmittedVoice(state, sending.ownerEmail, sending.id)) {
            // A super user's upload for someone whose run is finished starts their new
            // voice: the old run is reset here, so their page and the line follow the
            // new set (training, quality check, test slot). Otherwise refused.
            if (!sending.submittedBy || !wf.runFinished(state, sending.ownerEmail, now)) {
              throw wf.clientError(409, 'This person already has a voice on the line (training, quality check, or a test slot still to come). Wait until it is finished, or Withdraw it.');
            }
            const { reset, slotsCancelled } = wf.resetPerson(state, sending.ownerEmail, now);
            const note = ['new voice uploaded for them', slotsCancelled && `${slotsCancelled} test slot${slotsCancelled === 1 ? '' : 's'} cancelled`].filter(Boolean).join('; ');
            for (const item of reset) wf.logCleanup(state, { actor: email, action: 'reset', job: item, from: item.status, note, now });
            if (slotsCancelled) releaseFor = sending.ownerEmail;
          }
          wf.submitJob(sending, { files, now });
          sending.totalSeconds = Math.round(totalSeconds);
          return { releaseFor };
        });
        // Their cancelled test slots no longer hold a GPU.
        if (sent?.releaseFor) await releaseGpuOf(sent.releaseFor);
        await service.tick({ force: true }).catch((error) => console.warn('[studio] tick after submit failed', error.message));
        // No receipt email (owner 2026-12-10): the lecturer's only email is the
        // QC-approve one; the page itself shows the estimated finish.
        return ok(await lecturerView((await store.read()).state, email, passwordAccount, via), {}, event);
      }

      // Part 2: an AI-written term list for a specialty, then scenarios that use the terms.
      // Paid API: only for someone who may record now, within a daily allowance.
      if (route === 'POST specialty/terms') {
        const request = validateTermsRequest(body);
        await chargeAiGeneration(email, passwordAccount, 'terms');
        return ok({ terms: await generateTermList(request, { callModel: service.callModel }) }, {}, event);
      }

      if (route === 'POST specialty/scenarios') {
        const request = validateScenarioRequest(body);
        await chargeAiGeneration(email, passwordAccount, 'scenarios');
        return ok(await writeScenario(request, { callModel: service.callModel }), {}, event);
      }

      if (route === 'POST submissions/:id/cancel') {
        await updateState(store, (state) => {
          const job = ownJob(state, parts[1], email);
          if (!['uploading', 'queued'].includes(job.status)) throw wf.clientError(409, 'Only a recording set that has not started training can be withdrawn');
          wf.cancelJob(job);
          return null;
        });
        const { state } = await store.read();
        return ok(await lecturerView(state, email, passwordAccount, via), {}, event);
      }

      // The lecturer's feedback is only saved (owner 2026-11-27): it never ends
      // a slot, closes testing or gives their GPU back, and they may send more.
      if (route === 'POST submissions/:id/feedback') {
        const { result } = await updateState(store, (state) => {
          const job = ownJob(state, parts[1], email);
          if (!['scheduled', 'approved'].includes(job.status)) throw wf.clientError(409, 'Feedback opens once your voice is ready to test');
          wf.addFeedback(job, {
            email, rating: body.rating, comment: body.comment, likeness: body.likeness, issues: body.issues, words: body.words, now,
          });
          return { jobId: job.id };
        });
        const { state } = await store.read();
        const job = wf.findJob(state, result.jobId);
        await service.notify(job.id, 'feedbackReceived', service.superuserEmails(state), templates.feedbackReceived({ job, env }));
        return ok({ saved: true, ...(await lecturerView(state, email, passwordAccount, via)) }, {}, event);
      }

      if (route === 'GET voices/:id/access') {
        const { access, superuser } = await voiceAccessFor(email, parts[1], passwordAccount);
        return ok({ voiceName: parts[1], superuser, ...access }, {}, event);
      }

      // A lecturer is using their voice (chat, a reading, the page opening):
      // keeps the GPU that serves live chat on for 30 min, and starts it if off.
      if (route === 'POST voices/:id/activity') {
        const { access } = await voiceAccessFor(email, parts[1], passwordAccount);
        if (!access.allowed) throw wf.clientError(403, 'This voice is not open for testing');
        return ok(await recordTestActivity('lastLecturerTestAt', now), {}, event);
      }

      // The shared dictionary: one word, said the same by every voice on every
      // site. Anyone signed in may add or correct a word; removing one that
      // somebody else added is for staff.
      if (route === 'GET pronunciations' || route === 'POST pronunciations' || route === 'DELETE pronunciations') {
        const { state } = await store.read();
        const viewer = { email, superuser: superuserOf(state, email, passwordAccount) };
        const storage = service.sharedDictionary;
        const search = String(event.queryStringParameters?.search || '');
        if (method === 'POST') {
          const existing = await findShared(validatePronunciation(body).word, storage);
          await saveShared(sharedEntry(body, { email, at: new Date(now).toISOString(), existing }), storage);
        } else if (method === 'DELETE') {
          const existing = await findShared(event.queryStringParameters?.word, storage);
          if (!existing) throw wf.clientError(404, 'That word is not in the shared dictionary');
          if (!sharedView(existing, viewer).canRemove) throw wf.clientError(403, 'Only staff can remove a word somebody else added. You can still correct it.');
          await deleteShared(existing.word, storage);
        }
        const found = await searchShared(search, { ...storage, limit: 60 });
        return ok({ ...found, entries: found.entries.map((entry) => sharedView(entry, viewer)) }, {}, event);
      }

      if (route === 'GET voices/:id/pronunciations') {
        await voiceAccessFor(email, parts[1], passwordAccount);
        const stored = await service.readJson(voiceDictionaryKey(parts[1]));
        return ok({ voiceName: parts[1], entries: Array.isArray(stored?.entries) ? stored.entries : [] }, {}, event);
      }

      if (route === 'POST voices/:id/pronunciations' || route === 'DELETE voices/:id/pronunciations') {
        await voiceAccessFor(email, parts[1], passwordAccount);
        const stored = await service.readJson(voiceDictionaryKey(parts[1]));
        const entries = Array.isArray(stored?.entries) ? stored.entries : [];
        // DELETE sends the word in the query string (CloudFront rejects a DELETE with a body).
        const word = String(body.word || event.queryStringParameters?.word || '').trim().toLowerCase();
        let next = entries.filter((entry) => String(entry.word || '').toLowerCase() !== word);
        if (method === 'POST') {
          const entry = validatePronunciation(body);
          next = [...entries.filter((item) => String(item.word || '').toLowerCase() !== entry.word.toLowerCase()), {
            ...entry, updatedBy: email, updatedAt: new Date(now).toISOString(),
          }].sort((a, b) => a.word.localeCompare(b.word));
          if (next.length > 500) throw wf.clientError(400, 'A voice can hold at most 500 pronunciations');
        } else if (!word || next.length === entries.length) {
          throw wf.clientError(404, 'That word is not in this voice\'s library');
        }
        await service.writeJson(voiceDictionaryKey(parts[1]), { schemaVersion: 1, voiceName: parts[1], entries: next });
        return ok({ voiceName: parts[1], entries: next }, {}, event);
      }

      if (route === 'POST voices/:id/pronunciations/apply') {
        const { access } = await voiceAccessFor(email, parts[1], passwordAccount);
        if (!access.allowed) throw wf.clientError(409, 'The GPU is not yours right now; changes apply when your slot starts');
        const result = await service.applyPronunciation(parts[1]);
        return ok({ applied: true, restarted: Boolean(result?.restarted), ready: result?.ready !== false }, {}, event);
      }

      // ── Super users ──
      if (parts[0] === 'admin') {
        const { state: snapshot } = await store.read();
        requireSuperuser(snapshot, email, passwordAccount);

        if (route === 'GET admin/overview') {
          await maybeTick();
          const { state } = await store.read();
          return ok(await adminView(state, email), {}, event);
        }

        if (route === 'POST admin/tick') {
          const result = await service.tick({ force: true });
          const { state } = await store.read();
          return ok({ tick: result, ...(await adminView(state, email)) }, {}, event);
        }

        if (route === 'POST admin/jobs/:id/review') {
          const decision = body.decision === 'approve' ? 'approve' : body.decision === 'reject' ? 'reject' : '';
          if (!decision) throw wf.clientError(400, 'decision must be approve or reject');
          await updateState(store, async (state) => {
            const job = wf.findJob(state, parts[2]);
            if (!job) throw wf.clientError(404, 'Job not found');
            const nextExpName = decision === 'reject' ? nextVoiceName(job.ownerEmail, await service.takenVoiceNames(state), STUDIO_IDENTITY) : '';
            wf.reviewJob(job, {
              decision, reasons: body.reasons, notes: body.notes, overrides: body.overrides || {}, reviewer: email, nextExpName, now,
            });
            return null;
          });
          if (decision === 'reject') await maybeTick();
          const { state } = await store.read();
          if (decision === 'approve') {
            const job = wf.findJob(state, parts[2]);
            const slot = wf.upcomingSlotFor(state, job.ownerEmail, clock());
            await service.notify(job.id, 'voiceApproved', job.ownerEmail, templates.voiceApproved({ job, slot, env }));
          }
          // A reject emails nobody: the lecturer's page shows "Retraining", and
          // super users get "ready for review" when the retrain finishes. The
          // lecturer's only email is the one Approve sends (Dr Ng, 2026-12-09).
          return ok(await adminView((await store.read()).state, email), {}, event);
        }

        // Test slots may name several people at once (one slot, and one GPU, each).
        if (route === 'POST admin/slots') {
          const people = body.kind !== 'recording' && Array.isArray(body.assignees) && body.assignees.length > 0
            ? body.assignees.slice(0, 20)
            : [{ email: body.assigneeEmail, name: body.assigneeName }];
          await updateState(store, (state) => {
            if (body.kind !== 'recording') for (const person of people) wf.assertVoiceApproved(state, person?.email);
            wf.assertMayChange(state, { actorEmail: email, staff: wf.listSuperusers(state, env), add: { kind: body.kind, assigneeEmail: body.assigneeEmail, hostNames: body.hostNames || (body.hostName ? [body.hostName] : []) } });
            for (const person of people) {
              wf.addSlot(state, {
                id: newId(), kind: body.kind, start: body.start, end: body.end, assigneeEmail: person?.email, assigneeName: person?.name, hostName: body.hostName, hostNames: body.hostNames, actor: email, now, staff: wf.listSuperusers(state, env),
              });
            }
            return null;
          });
          await warmNow();
          return ok(await adminView((await store.read()).state, email), {}, event);
        }

        // Editing or deleting a test slot also cancels its GPU: one already
        // warming for it is released now instead of idling until it times out.
        // Staff whose overridden time was given back after they were told it was taken.
        const sendFreeAgain = async (notices) => {
          const sent = [];
          for (const item of notices || []) {
            const message = templates.availabilityRestored({ slot: item.slot, by: item.by, name: item.name, env });
            sent.push({ email: item.email, kind: 'availabilityRestored', ...(await service.mailer.send(item.email, message)) });
          }
          return sent;
        };

        // Published slots: the people booked or moved, and staff whose free time a booking took.
        const sendSlotNotices = async (toNotify = [], overridden = []) => {
          const sent = [];
          for (const item of toNotify) {
            const message = templates[item.kind]({ slot: item.slot, moved: item.moved, env });
            sent.push({ email: item.email, kind: item.kind, ...(await service.mailer.send(item.email, message)) });
          }
          for (const item of overridden) {
            const message = templates.availabilityOverridden({ slot: item.slot, by: item.by, name: item.name, env });
            sent.push({ email: item.email, kind: 'availabilityOverridden', ...(await service.mailer.send(item.email, message)) });
          }
          return sent;
        };

        if (route === 'PUT admin/slots/:id') {
          const { result } = await updateState(store, (state) => {
            const before = { ...wf.findSlot(state, parts[2]) };
            // Handing a test slot to someone else: they too need an approved voice.
            if (before.id && wf.slotKind(before) === 'test' && body.assigneeEmail !== undefined
              && !wf.sameNtuPerson(body.assigneeEmail, before.assigneeEmail)) wf.assertVoiceApproved(state, body.assigneeEmail);
            wf.assertMayChange(state, { actorEmail: email, staff: wf.listSuperusers(state, env), slotId: parts[2], hostNames: body.hostNames, confirm: body.confirmHost === true });
            // The host confirming a booking sends it out at once (owner 2026-11-24): the
            // lecturer is emailed, and so is everyone whose free time it takes.
            if (body.confirmHost === true) {
              wf.confirmHost(state, parts[2], now);
              const toNotify = wf.publishSlots(state, now, parts[2]);
              return { release: '', freeAgain: wf.freeAgainNotices(state, env, now), toNotify, overridden: wf.overrideNotices(state, env, now) };
            }
            wf.editSlot(state, parts[2], {
              start: body.start, end: body.end, assigneeEmail: body.assigneeEmail, assigneeName: body.assigneeName, hostName: body.hostName, hostNames: body.hostNames,
            }, now, wf.listSuperusers(state, env));
            return { release: wf.gpuToRelease(state, before, now), freeAgain: wf.freeAgainNotices(state, env, now) };
          });
          await releaseGpuOf(result.release);
          await sendFreeAgain(result.freeAgain);
          await sendSlotNotices(result.toNotify, result.overridden);
          await warmNow();
          return ok(await adminView((await store.read()).state, email), {}, event);
        }

        // Throw away a published test slot's unpublished changes.
        if (route === 'DELETE admin/slots/:id/pending') {
          await updateState(store, (state) => {
            wf.assertMayChange(state, { actorEmail: email, staff: wf.listSuperusers(state, env), slotId: parts[2] });
            wf.discardPending(state, parts[2]);
            return null;
          });
          return ok(await adminView((await store.read()).state, email), {}, event);
        }

        if (route === 'DELETE admin/slots/:id') {
          const { result } = await updateState(store, (state) => {
            wf.assertMayChange(state, { actorEmail: email, staff: wf.listSuperusers(state, env), slotId: parts[2], remove: true });
            const removed = wf.removeSlot(state, parts[2]);
            return { removed, release: wf.gpuToRelease(state, removed.slot, now), freeAgain: wf.freeAgainNotices(state, env, now) };
          });
          await releaseGpuOf(result.release);
          await sendFreeAgain(result.freeAgain);
          const told = result.removed.notify;
          if (told) {
            const template = wf.slotKind(result.removed.slot) === 'recording' ? templates.recordingCancelled : templates.slotCancelled;
            await service.mailer.send(told.assigneeEmail, template({ slot: told, env }));
          }
          return ok(await adminView((await store.read()).state, email), {}, event);
        }

        if (route === 'POST admin/slots/publish') {
          // Each calendar publishes only its own drafts: nobody is emailed about a
          // session that the page they pressed Publish on does not show.
          const kind = ['recording', 'test'].includes(body.kind) ? body.kind : '';
          const { result } = await updateState(store, (state) => {
            // Held edits of published test slots take effect only now; a GPU
            // already warming for the old time or person is given back.
            const before = wf.applyPendingEdits(state, now, '', kind);
            const toNotify = wf.publishSlots(state, now, '', kind);
            const release = [...new Set(before.map((slot) => wf.gpuToRelease(state, slot, now)).filter(Boolean))];
            // Staff whose availability a now-published booking took: pick another time.
            return { toNotify, release, overridden: wf.overrideNotices(state, env, now), freeAgain: wf.freeAgainNotices(state, env, now) };
          });
          for (const person of result.release) await releaseGpuOf(person);
          const sent = await sendSlotNotices(result.toNotify, result.overridden);
          sent.push(...(await sendFreeAgain(result.freeAgain)));
          await warmNow();
          return ok({ ...(await adminView((await store.read()).state, email)), published: sent }, {}, event);
        }

        if (route === 'POST admin/jobs/:id/retry') {
          await updateState(store, async (state) => {
            const job = wf.findJob(state, parts[2]);
            if (!job) throw wf.clientError(404, 'Job not found');
            wf.requeueFailedJob(job, { nextExpName: nextVoiceName(job.ownerEmail, await service.takenVoiceNames(state), STUDIO_IDENTITY), now });
            return null;
          });
          await maybeTick();
          return ok(await adminView((await store.read()).state, email), {}, event);
        }

        // New audio for a trained set (owner 2026-12-02): reserve a fresh dataset
        // folder (the next voice name) and presign the files into it. Old
        // recordings and trained voices are untouched.
        if (route === 'POST admin/jobs/:id/new-audio') {
          const files = Array.isArray(body.files) ? body.files : [];
          if (files.length === 0) throw wf.clientError(400, 'files array is required');
          if (files.length > MAX_FILES) throw wf.clientError(400, `At most ${MAX_FILES} files per recording set`);
          for (const file of files) {
            if (!AUDIO_EXTS.has(path.extname(String(file?.name || '')).toLowerCase())) {
              throw wf.clientError(400, `"${file?.name}" is not a supported audio file (WAV, MP3, M4A, FLAC or OGG)`);
            }
          }
          const { result } = await updateState(store, async (state) => {
            const job = wf.findJob(state, parts[2]);
            if (!job) throw wf.clientError(404, 'Job not found');
            // An approved voice trains again only once testing is finished; booked test slots are cancelled at submit.
            wf.assertMayRetrainApproved(state, job, now);
            if (['approved', 'scheduled'].includes(job.status)) wf.assertTrainAgainConfirmed(state, job.ownerEmail, now, body.confirmed, job.ownerName || job.ownerEmail);
            const sourceExpName = nextVoiceName(job.ownerEmail, await service.takenVoiceNames(state), STUDIO_IDENTITY);
            return wf.startNewAudio(job, { sourceExpName, now });
          });
          const uploads = [];
          for (const file of files) {
            const safeName = sanitizeFilename(file.name, 'recording');
            const key = `training/datasets/${result.sourceExpName}/raw/${safeName}`;
            const { url } = await service.presign(key, file.type || 'audio/wav');
            uploads.push({ name: file.name, filename: safeName, key, url });
          }
          return ok({ uploads, voiceName: result.sourceExpName, knownTextUpload: await presignKnownText(service, result.sourceExpName) }, {}, event);
        }

        if (route === 'POST admin/jobs/:id/new-audio/submit') {
          const { state: snapshot } = await store.read();
          const pending = wf.findJob(snapshot, parts[2]);
          if (!pending) throw wf.clientError(404, 'Job not found');
          if (!pending.pendingAudio?.sourceExpName) throw wf.clientError(409, 'Start the new upload again');
          const prefix = `training/datasets/${pending.pendingAudio.sourceExpName}/raw/`;
          const keys = Array.isArray(body.keys) ? body.keys.map(String) : [];
          if (keys.length === 0) throw wf.clientError(400, 'Upload at least one audio file');
          if (keys.some((key) => !key.startsWith(prefix) || key.slice(prefix.length).includes('/'))) {
            throw wf.clientError(400, 'Files must belong to this upload');
          }
          const files = [];
          for (const key of keys) {
            const found = await service.head(key);
            if (found) files.push({ name: key.slice(prefix.length), bytes: Number(found.ContentLength || found.size || 0), source: 'upload' });
          }
          if (files.length === 0) throw wf.clientError(400, 'None of the files reached storage; please upload again');
          const seconds = body.seconds && typeof body.seconds === 'object' ? body.seconds : {};
          const totalSeconds = wf.assertEnoughAudio(Object.fromEntries(files.map((file) => [file.name, seconds[`${prefix}${file.name}`]])));
          // A script read in a file labels its clips (as Part 2 does on the record page).
          const known = knownTextFiles(await sentKnownText(service, body, pending.pendingAudio.sourceExpName), { prefix, keys: files.map((file) => `${prefix}${file.name}`) });
          if (Object.keys(known).length > 0) {
            await service.writeJson(`training/datasets/${pending.pendingAudio.sourceExpName}/known-text.json`, { version: 1, specialty: pending.specialty || '', files: known });
          }
          const { result: retrained } = await updateState(store, (state) => {
            const job = wf.findJob(state, parts[2]);
            if (!job) throw wf.clientError(404, 'Job not found');
            if (job.pendingAudio?.sourceExpName !== pending.pendingAudio.sourceExpName) throw wf.clientError(409, 'Another upload was started for this set; upload again');
            const wasApproved = ['approved', 'scheduled'].includes(job.status);
            wf.assertMayRetrainApproved(state, job, now);
            wf.retrainWithNewAudio(job, {
              files, totalSeconds, reasons: body.reasons, notes: body.notes, overrides: body.overrides || {}, actor: email, now,
            });
            // Agreed at the upload's start: their test slots go while the new version trains.
            const slotsCancelled = wasApproved ? wf.cancelTestSlots(state, job.ownerEmail, now) : 0;
            if (slotsCancelled) wf.logCleanup(state, { actor: email, action: 'slots-cancelled', job, note: `${slotsCancelled} test slot${slotsCancelled === 1 ? '' : 's'} cancelled for new audio`, now });
            return { releaseFor: slotsCancelled ? job.ownerEmail : '' };
          });
          if (retrained?.releaseFor) await releaseGpuOf(retrained.releaseFor);
          await service.tick({ force: true }).catch((error) => console.warn('[studio] tick after new audio failed', error.message));
          // No lecturer email: as with a reject, they hear again only on Approve.
          return ok(await adminView((await store.read()).state, email), {}, event);
        }

        // Withdraw = the person's voice: sets + test slots go, recording page reopens (no undo).
        if (route === 'POST admin/jobs/:id/cancel') {
          const { result } = await updateState(store, (state) => {
            const job = wf.findJob(state, parts[2]);
            if (!job) throw wf.clientError(404, 'Job not found');
            const { withdrawn, slotsRemoved } = wf.withdrawPerson(state, job.ownerEmail, now);
            const note = slotsRemoved ? `${slotsRemoved} test slot${slotsRemoved === 1 ? '' : 's'} cancelled` : '';
            for (const entry of withdrawn) wf.logCleanup(state, { actor: email, action: 'withdrawn', job: entry.job, from: entry.from, note, now });
            return { jobId: job.id, ownerEmail: job.ownerEmail };
          });
          // Their test slots are gone, so their GPU goes too (also one still starting).
          await releaseGpuOf(result.ownerEmail);
          if (body.email === true) {
            const job = wf.findJob((await store.read()).state, result.jobId);
            await service.notify(job.id, 'newRecordingsNeeded', job.ownerEmail, templates.newRecordingsNeeded({ job, notes: body.notes, env, reset: true }));
          }
          return ok(await adminView((await store.read()).state, email), {}, event);
        }

        // The tester is in use (a chat message, a reading, the page opening):
        // keeps the chat service on for 30 min after, and starts it if it is off.
        if (route === 'POST admin/test-activity') {
          return ok(await recordTestActivity('lastSuperuserTestAt', now), {}, event);
        }

        // Super users share one GPU, which holds one voice at a time. The last
        // voice a super user picked, so a tester whose voice was switched away
        // says who switched it (owner 2026-11-30) instead of silently switching back.
        if (route === 'GET admin/shared-gpu') {
          const { state } = await store.read();
          return ok(wf.sharedGpuPickView(state, email), {}, event);
        }
        if (route === 'POST admin/shared-gpu') {
          const voiceName = String(body.voiceName || '').trim();
          if (!voiceName) throw wf.clientError(400, 'voiceName is required');
          await updateState(store, (state) => {
            wf.recordSharedGpuPick(state, { email, voiceName, now });
            return null;
          });
          return ok(wf.sharedGpuPickView((await store.read()).state, email), {}, event);
        }

        if (route === 'POST admin/test-email') {
          const result = await service.mailer.send(email, {
            subject: 'Voice Studio test email',
            text: 'This is a test from Voice Studio. If you can read it, email is working.',
            html: '<p>This is a test from Voice Studio. If you can read it, email is working.</p>',
          });
          return ok({ to: email, ...result }, {}, event);
        }

        // Tools > Clean up: empty the log of withdraws, resets and deletes.
        if (route === 'DELETE admin/cleanup-log') {
          await updateState(store, (state) => {
            state.cleanupLog = [];
            return null;
          });
          return ok(await adminView((await store.read()).state, email), {}, event);
        }

        // Tools > Clean up: a stale set's record goes for good (files stay in storage).
        if (route === 'DELETE admin/jobs/:id') {
          await updateState(store, (state) => {
            const from = wf.findJob(state, parts[2])?.status || '';
            const { job, slotsRemoved } = wf.deleteJob(state, parts[2], now);
            wf.logCleanup(state, { actor: email, action: 'deleted', job, from, note: slotsRemoved ? `${slotsRemoved} test slot${slotsRemoved === 1 ? '' : 's'} removed` : '', now });
            return null;
          });
          return ok(await adminView((await store.read()).state, email), {}, event);
        }

        // Remove one feedback entry; the time comes in the query string (CloudFront rejects a DELETE body).
        if (route === 'DELETE admin/jobs/:id/feedback') {
          const at = String(event.queryStringParameters?.at || body.at || '');
          await updateState(store, (state) => {
            const job = wf.findJob(state, parts[2]);
            if (!job) throw wf.clientError(404, 'Job not found');
            const removed = wf.deleteFeedback(job, at);
            wf.logCleanup(state, { actor: email, action: 'feedback-deleted', job, note: `${removed.rating}/5, sent ${formatSgt(removed.at)}`, now });
            return null;
          });
          return ok(await adminView((await store.read()).state, email), {}, event);
        }

        // Reset a finished person so they can record another voice (nothing withdrawn).
        if (route === 'POST admin/jobs/:id/reset-person') {
          const { result } = await updateState(store, (state) => {
            const job = wf.findJob(state, parts[2]);
            if (!job) throw wf.clientError(404, 'Job not found');
            wf.assertTrainAgainConfirmed(state, job.ownerEmail, now, body.confirmed, job.ownerName || job.ownerEmail);
            const { reset, slotsCancelled } = wf.resetPerson(state, job.ownerEmail, now);
            const note = ['new run for another voice', slotsCancelled && `${slotsCancelled} test slot${slotsCancelled === 1 ? '' : 's'} cancelled`].filter(Boolean).join('; ');
            for (const item of reset) wf.logCleanup(state, { actor: email, action: 'reset', job: item, from: item.status, note, now });
            return { jobId: job.id, ownerEmail: job.ownerEmail };
          });
          await releaseGpuOf(result.ownerEmail);
          if (body.email === true) {
            const job = wf.findJob((await store.read()).state, result.jobId);
            await service.notify(job.id, 'newRecordingsNeeded', job.ownerEmail, templates.newRecordingsNeeded({ job, notes: body.notes, env, reset: true }));
          }
          return ok(await adminView((await store.read()).state, email), {}, event);
        }

        if (route === 'POST admin/jobs/:id/request-recordings') {
          const { result } = await updateState(store, (state) => {
            const job = wf.findJob(state, parts[2]);
            if (!job) throw wf.clientError(404, 'Job not found');
            if (!['review', 'failed'].includes(job.status)) throw wf.clientError(409, 'Only a voice in review or a failed run can be sent back');
            job.reviews.push({ attempt: job.attempt, expName: job.expName, decision: 'new-recordings', reasons: [], notes: String(body.notes || '').slice(0, 1000), reviewer: email, at: new Date(now).toISOString() });
            // Recording again is a withdraw (owner 2026-11-24): sets and test slots go, recording page opens.
            const { withdrawn, slotsRemoved } = wf.withdrawPerson(state, job.ownerEmail, now);
            const note = ['asked for new recordings', slotsRemoved && `${slotsRemoved} test slot${slotsRemoved === 1 ? '' : 's'} cancelled`].filter(Boolean).join('; ');
            for (const entry of withdrawn) wf.logCleanup(state, { actor: email, action: 'withdrawn', job: entry.job, from: entry.from, note, now });
            return { jobId: job.id, ownerEmail: job.ownerEmail };
          });
          await releaseGpuOf(result.ownerEmail);
          const { state } = await store.read();
          const job = wf.findJob(state, result.jobId);
          await service.notify(job.id, 'newRecordingsNeeded', job.ownerEmail, templates.newRecordingsNeeded({ job, notes: body.notes, env }));
          return ok(await adminView((await store.read()).state, email), {}, event);
        }

        if (route === 'POST admin/superusers') {
          await updateState(store, (state) => {
            wf.addSuperuser(state, { email: body.email, name: body.name }, email, now);
            return null;
          });
          const added = String(body.email || '').trim().toLowerCase();
          await service.mailer.send(added, templates.superuserAdded({ email: added, actor: email, env }));
          return ok(await adminView((await store.read()).state, email), {}, event);
        }

        if (route === 'PUT admin/superusers/:id') {
          await updateState(store, (state) => {
            wf.updateSuperuser(state, parts[2], { name: body.name }, env);
            return null;
          });
          return ok(await adminView((await store.read()).state, email), {}, event);
        }

        if (route === 'DELETE admin/superusers/:id') {
          await updateState(store, (state) => {
            wf.removeSuperuser(state, parts[2], email, env);
            return null;
          });
          return ok(await adminView((await store.read()).state, email), {}, event);
        }
      }

      return err(404, 'Not found', event);
    } catch (error) {
      return respondError(error, event);
    }
  };
}

let defaultHandler = null;
export async function handler(event, context) {
  if (!defaultHandler) defaultHandler = createHandler();
  return defaultHandler(event, context);
}

// ── Hooks used by other routes ───────────────────────────────────────────

let defaultService = null;
function sharedService() {
  if (!defaultService) defaultService = createStudioService();
  return defaultService;
}

/** Scheduled idle check: advance the queue; report whether the GPU must stay on. */
export async function studioTick(options = {}) {
  if (!process.env.S3_BUCKET) return { demand: '', skipped: true };
  return sharedService().tick(options);
}

/** Voice-profile /mine?scope=studio: which voices this person may use right now. */
export async function studioVoiceScope(email, {
  store = sharedService().store, env = process.env, now = Date.now(), passwordAccount = false,
} = {}) {
  const { state } = await store.read();
  const superuser = (!passwordAccount || wf.passwordSuperuserAllowed(email, env)) && wf.isSuperuser(state, email, env);
  const names = wf.visibleVoices(state, { email, superuser })
    .filter((voiceName) => wf.voiceAccess(state, { email, voiceName, now, superuser }).allowed);
  // Who each studio voice really belongs to, so a profile created while a super
  // user reviews it is still recorded under the lecturer.
  const owners = {};
  // Readable names: "<voice label> · <lecturer> (try n)".
  const labels = {};
  for (const voice of wf.studioTrainedVoices(state)) {
    labels[voice.expName] = voice.label;
    owners[voice.expName] = voice.ownerEmail;
  }
  for (const job of state.jobs) {
    for (const name of [job.expName, job.approvedExpName, ...job.attempts.map((attempt) => attempt.expName)]) {
      if (name) owners[name] = job.ownerEmail;
    }
  }
  const voiceNames = [...new Set(names)];
  // Super users may test any trained voice of any user (studio or training
  // site) at any time, on their own QC GPU (a slot has its own).
  const allVoices = superuser;
  return {
    superuser, allVoices, voiceNames, labels, owners: Object.fromEntries(voiceNames.map((name) => [name, owners[name] || ''])), studioOwners: owners,
  };
}

/** Readable names for every trained Voice Studio voice: "<label> · <person> (try n)". */
export async function studioVoiceLabels({ store = sharedService().store } = {}) {
  if (!process.env.S3_BUCKET) return {};
  const { state } = await store.read();
  return Object.fromEntries(wf.studioTrainedVoices(state).map((voice) => [voice.expName, voice.label]));
}
