# Voice Cloning Project Handoff

Last updated: 2026-12-28

## Current State
- 12-28 DEPLOYED dev + staging: shared dictionary live in ~3 s without restart, 230k-word fallback, per-calendar Publish, forgotten staff tab frees its GPU (CHANGELOG 12-28). LT v46 default (v45 rollback). Next: listen to ramipril, levetiracetam, empagliflozin.
- 12-24 evening DEPLOYED dev + staging: medical pronunciation fix (852 shared words, dictionary loaded on every engine start), checker hang fix, LT v45. WER 14.6 -> 7.0, terms 58 -> 88%; scripts/editing no clear effect (CHANGELOG 12-24 evening). Next: listen; re-score 6 tuned words.
- 12-17 DEPLOYED studio client 4be83ef (Play again) + 66154f3 (chat auto-reconnect; GPU popup only on real STARTING/WARMING) (CHANGELOG 12-17).
- 12-16 DEPLOYED dev+staging 274bc10: Studio scripts via S3 (WAF 8 KB) + unsent audio in IndexedDB; next: live test (CHANGELOG 12-16).
- 11-17..11-21 (CHANGELOG): training login redesign, GPU wait popups, coordinator overflow/dwell/boot retry, scale-in 30 min
  (fixed GPU idle-off 40), GPU_PAUSED, LT v42 default (v41 rollback); training site GPU belongs to the starting account (7b8c964).
- 11-20/21 Voice Studio live (10cd835..07b0494/4227e31, CHANGELOG 11-21): sessions->queue->QC->test slots, email sign-in,
  lecturer page, VoiceTestBench, reminders, console stages/withdraw/reset, fixtures only for STUDIO_FIXTURE_VIEWERS; GPU slot
  holds + super-user lockout (shared/studioGpuGuard); coordinator owners reserved:studio (hard) / held:studio (soft).
- 11-23 Voice Studio redesign + staff availability, upload for anyone (93835dd, 32f6e35; CHANGELOG 11-23).
- 11-24 6d039c8 DEPLOYED dev+staging: account-based availability, one-time recording page, QC test tab, slide-text cleanup, Tools > Clean up, GPU warm-up 30 min, slot moves warm at once, line map follows real test slots, retest after feedback, email via SES (blocked: needs admin; CHANGELOG 11-24). Withdraw = person's voice (sets, test slots; recording sessions stay), no Restore (66cb319 DEPLOYED); Reset for a new voice + one run per person + re-record = withdraw (68dce37 DEPLOYED); Reset only after approved+tested, Clear log (7ba19c3 DEPLOYED); sessions = staff + emails only, Reset in Clean up, retrain email (429476c + ac981d3 DEPLOYED, CHANGELOG 11-24).
- 11-25 ALL DEPLOYED at d2cdb84: held slot edits, SES sender, broken voices -> VOICE_FAILED after 2 failures, one person one
  GPU, >= 10 min audio, feedback after slot, no stale clips. Staging GPU hand-edit backup /home/ubuntu/hand-edits-backup-20261125/.
- 11-26/27 7894c30, e1c42cd DEPLOYED: multiple test slots; feedback closes nothing; staff guide re-shot (CHANGELOG 11-26/27).
- 11-30 4b7df5a + 1ddab62 (emails) DEPLOYED dev + staging: lecturers sign in by typing an email only (no password,
  no Google); super-user addresses refused (Microsoft). Staff test plan: https://claude.ai/artifact/AQCfdwukkjcN1LWG8FDzk8. Next: staff run it.
- 11-30 DEPLOYED dev + staging at 33e975d: full-screen reader, shared super-user GPU notice, testing closed after last slot,
  slot min-left + early-test start time, shared-time slot fix,
  upload-for resets a finished run, test before/between/during slots, all-voices tester. Docs (staff guide + test plan) match 33e975d.
  Studio mobile pass (both roles) DEPLOYED studio client dev + staging; checked 320/375/768 px (CHANGELOG 11-30).
  11-30 later DEPLOYED Lambda + studio client dev + staging, committed: feedback delete, email-typo hint, Clean up = Reset/Withdraw
  only, line map = real stage first, code super users list voices, no inference GPU from training, slot move keeps GPU if next slot < 60 min.
- 12-02 DEPLOYED: Retrain on new audio (bdbef10), own Part 2 script, per-file scripts, reader auto-scroll. Dev branch had
  drifted behind staging, rolling back 8 studio commits ~2 h; merged + redeployed (CHANGELOG 12-02). Check `git log HEAD..origin/codex/staging-multi-user-scaling` first.
- 12-07 d2a0579 DEPLOYED, NOT pushed (no duplicate send rows). Open: withdraw staging dup b19b031b, push, revoke committed Gmail pw (CHANGELOG 12-07).
- One tree: Dev `separate-containers-new` = Staging `codex/staging-multi-user-scaling` (same commit); runtime
  config owns the differences (Staging hides advanced settings, Dev does not autoscale, Dev has no Faculty).
- Staging = sole authoring surface (Faculty); publish mirrors only the voice snapshot + category to Dev.
- ElevenLabs stock voices bypass the cloned-voice coordinator.
## Verification Status (read this first)
PROVEN LIVE, 2026-08-31:
- Routing to a GPU already holding the voice; two concurrent requests fill its two slots without
  scaling. Selecting a voice/lecture prepares it on TTS, Faculty and lectures.
- An idle GPU holding another voice is switched, not scaled past — including inside its 30s grace.
- Three concurrent same-voice requests: two route, the third QUEUES and is still served (~8.6s,
  `queuedAdmission: true`), and exactly one overflow GPU is prepared
  (route -> route -> queue -> post-admission scale).
- Concurrent different-voice selections during an in-flight switch neither scale nor thrash.
- Dev routing-only simulation message, then a real reassign and a real WAV on the fixed GPU.

PROVEN LIVE/DEPLOYED, 2026-09-01:
- A real lecture request saturated the resident voice, scaled desired capacity 1 -> 2 exactly once,
  and the new worker later reached `READY`; repeated prepare polls did not scale again.
- The coordinator clears completed boots and distinguishes pending scale-out from reassignment copy.
  Faculty and lectures retry only the generated reply's speech every 15 seconds for at most 20 minutes;
  success clears stale wait banners. A signed-in browser turn confirmed the copy tracks reassignment
  versus scale-out and clears automatically at READY; one answer became playable without reprompt,
  although the frontend retry was not isolated from the backend's shorter retry window.
- Concurrent Dean/Nathanael RIFFs routed separately with zero queue wait; Live Full cancellation
  cleared its slot, and scale-in reduced 5 -> 1 newest-first, leaving the oldest baseline worker.

FAILED LIVE ON THE CURRENT DEPLOYMENT — do not call it fixed yet:
- Distributed queueing/ceiling under a simultaneous burst. Six requests with three matching READY
  GPUs stacked five onto the oldest worker, briefly exceeded the configured queue ceiling, returned
  one capacity-starting response, and unnecessarily scaled 4 -> 5 while two matching GPUs were idle.

DEPLOYED SINCE (2026-11-03 onward): the scoped lease + request rows (6 requests pack 2/2/2, queues spread,
depth 2). The burst above has not been re-run live on it.

CONTRADICTION: lecture badge `cs-nathanael-ng` vs `client/env/staging/gi.env` `deanvoice-v1`; settle after a faculty publish.
## Deployment State
- Deployed 2026-09-01: staging coordinator, Faculty and lecture bundles for truthful completed-boot,
  scale/reassignment, automatic-retry and stale-banner behavior. Prior changes are in CHANGELOG.
- Local tests: Lambda 335/335, coordinator 54/54, client 499/499, inference worker 259/259 and
  gateway 180/180; default/Live Fast/GI builds pass. `lambda/model-coordinator` needs
  its own `npm install`, or the Lambda suite fails on a missing `@aws-sdk/client-lambda`.
- No worker/AMI change needed: the worker's `SYNTHESIS_MAX_QUEUE_DEPTH` is 100, so the coordinator
  ceiling binds. Current image: LT v45 (docs/deployment.md).
- Staging manual capacity and shutdown controls: see current state above and docs/deployment.md.

## Queue and Scaling Contract
- RISK (2026-11-20): all sites share one GPU pool; TTS/training-site fast switches can take a lecture GPU (DECISIONS).
- Selecting a voice PREPARES it. TTS, Faculty and lecture opening run one preflight: route to a
  resident free slot, else reassign a truly idle worker, else scale.
- Guard 1 (fleet in motion): never scale on selection while any live reassignment, pending boot or
  non-READY worker exists. Per-model short-circuits cannot see a DIFFERENT model transition — the
  blind spot behind the incident.
- Guard 2 (promised worker): a worker already committed to a reassignment is not offered to another
  selection, or concurrent selections all target the same idle-looking GPU and thrash it.
- Guard 3: the 30s anti-thrash grace may DELAY a switch, never justify scaling; if the grace alone
  blocks a reassignment, defer.
- Switching/warming reserves a worker but claims no slot and does not enter the queue.
- One Fast or Full request = one slot; a two-slot GPU runs two and the next matching request queues.
  Occupying the last slot does not itself scale — overflow needs a real queued/rejected request or
  explicit event prewarm.
- Queueing IS distributed: least-loaded matching worker, bounded by `MODEL_MAX_QUEUED_PER_WORKER` (2).
  Past the ceiling, retryable 503 `MODEL_QUEUE_FULL`, scaling only if no boot is already pending.
- A short fleet-wide lease plus request reservations prevents independent Lambdas from selecting the
  same stale snapshot. The lease is released before synthesis; only occupancy remains reserved.
- No GPU has the model: reassign an idle GPU and return retry, or scale if none is safely
  reassignable; the HTTP request is never held through a cold start.
- Routing packs older matching capacity so newer overflow GPUs go idle and scale in. Not round-robin.
- Event mode: minimum resident workers for the event voice cannot be reassigned. Scale-in stays
  independent of model selection.

## Operating Rules
- Read user-level `VCS_AWS_*`, map only to process `AWS_*`, assume the project role, verify account
  identity before AWS writes. Never print or persist credentials.
- Lambda deployment merges tracked environment files into live variables; never replace the map.
- Keep project-memory edits byte-identical between the vault and `docs/Voice Cloning Internship`.
- Preserve unrelated source changes and the user's dirty working tree.

## Next Session
1. Retry Nat (cs-nathanael-ng_5) in Voice Studio and confirm it slices his 25-min WAV; live-test the broken-voice path
   (TODO); then repeat the six-request three-GPU and super-overflow tests with no idle-capacity scale.
2. Isolate the deployed frontend retry path with a synthesis failure lasting beyond the backend retry
   window; require one answer bubble, automatic speech, and no stale banner or second prompt.
3. Faculty publishing: start the Dev GPU, publish two profiles across two lecture categories, confirm
   Dev and Staging resolve the same pair, then settle the `gi.env` vs lecture-badge contradiction.
4. Open Dev GI after starting its GPU; ask an administrator for CloudTrail attribution and orphan cleanup.
Also open (BUGS.md): the Faculty full-screen "Starting the GPU" modal blocks authoring while capacity warms.
