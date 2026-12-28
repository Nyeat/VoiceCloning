# Active TODO

- [ ] Voice test follow-ups (doc QWACA15i5uGRaZTZYMBqTX): listen for likeness; re-score ramipril, keratinocytes, oesophageal,
  lichenified, emollient, apixaban with Whisper large-v3; full edited Chow set from Natasa (Standard script + non-empty [Edit] 03);
  try a slower pace; approve or withdraw the test voices _2 to _7 in Quality check.
- [ ] Security: a staging launch-template start-up token was printed in a session log on 2026-12-24. Rotate it (`scripts/set-staging-prime-auth.ps1`; check with the admin).
- [ ] Still wrong with every sound tried (model limit; respell in the script or check by ear): ramipril, levetiracetam, empagliflozin, tazobactam, melaena, ipratropium, flucloxacillin.
- [ ] Delete lab leftovers after the user confirms: S3 echolect-staging/lab/, the 2026-12-28 files in echolect-staging/deploy-temp/ (not codex-relay-health.conf), `/opt/lab` on the fixed staging GPU.
- [ ] Test signed-in Studio pages on the live sites (publish per calendar, staff upload, shared Pronunciation page).
- [ ] Security: staging coordinator auth tokens were printed in a session log on 2026-12-28. Rotate with `scripts/rotate-staging-coordinator-auth.ps1`.
- [ ] Delete the stopped staging instances voice-gpu-staging-image-builder and voice-gpu-staging-canary-v46 (needs an admin: the role can only stop them).
- [ ] Live-check 473318c form reset (needs a real submit) and f90cfa3 (switch voice while a GPU is starting: popup stays open).
- [ ] Live-test baac8f9 + f46d53e (deployed dev + staging 2026-12-09/10) on staging: submit + train a set -> lecturer gets no email;
  reject -> none; approve -> exactly one (staff guide + test plan updated 2026-12-09).
- [ ] Live-check 12-02 on staging: Part 1 + Part 2 ("My own script") -> read -> submit -> known-text.json has both files; reader full-screen
  auto-scroll + page change starts at top (phone + desktop); restored 33e975d features still there.

- [ ] Live-test "Retrain on new audio" (2026-12-02, deployed dev + staging) on a real approved set: upload >= 10 min, pick a
  focus -> set shows Training/Retraining for lecturer + console, old version still under Trained versions, new one lands in QC.

- [ ] Live-check 33e975d on staging (deployed 2026-11-30; test plan rows 4A.12, 4B.7-8, 6A.13-15, 6C.6, 6E.4-5): lecturer after last slot sees "Testing is closed";
  reader Full screen on phone + desktop; two super users on different voices -> "Switched by another super user".

- [ ] Check 7834f4a on staging: mic picker switches device on phone + desktop; user dropdown books a not-yet-signed-up
  email (staff test plan has both checks + the lecturer test-slot screenshot since 2026-11-30).

- [ ] Staff run the Voice Studio test plan on staging (https://claude.ai/artifact/AQCfdwukkjcN1LWG8FDzk8, 2026-11-30);
  fix what fails. Email-only sign-in (deployed 4b7df5a) is unverified by design: revisit before real lecturers use it.

- [ ] Live-test the broken-voice path (28eca7d): book a slot for a voice that cannot speak -> after 2 failures the
  slot shows "Voice not loaded" (super user) / "reported to the team" (lecturer), GPU released, one admin email, banner.
- [ ] Worker (next AMI): boot warm-up should report a failed claimed voice instead of exit 1 (no restart loop, no
  Dean fallback on a studio GPU), and log GPT-SoVITS's 400 reason.
- [ ] Slide-text cleanup (2026-11-24, deployed): paste a real slide into the TTS page + studio tester and listen.
- [ ] Lecturer one-time recording page (2026-11-24, deployed): live-test as a lecturer: send a set -> status page only; retrain ->
  "Retraining" + retrain email; feedback -> "session finished"; Withdraw -> recording page again (sessions kept);
  a booked session changes nothing on their page.
- [ ] Live-test Reset for a new voice (2851d39 deployed): only after approved + tested; from set page and Clean up; their
  page starts at recording; upload-for a 2nd voice is refused while one is in progress; Clear log.
- [ ] Check on a phone (6d039c8 deployed): long names/emails wrap, GPU popup shows within ~1 s.
- [ ] Live-test feedback-closes-nothing (11-27, e1c42cd deployed): feedback in slot 1 keeps the tester and GPU on,
  slot 2 still warms and unlocks, on-demand testing works after the last slot.
- [ ] Live GPU check (staging): slot warms 30 min before; a GPU switching off -> new one starts at once with the popup.
- [ ] Email (2026-11-25): sends via SES from "LKCMedicine Voice Studio" <no-reply@lkcmedicine.org> (DKIM-verified
  domain; live on dev + staging, in .env.deployment*). Gmail gets it in the inbox. NTU mailboxes get NOTHING from SES
  (QC emails to all 8 super users: Send 8-9, Delivery 2, Bounce 0; code already emails every super user). Needs NTU IT:
  message trace/quarantine for amazonses.com mail, allow it. To send as lkc-digitallearning@ntu.edu.sg again, NTU IT must
  also add SES DKIM CNAMEs for ntu.edu.sg (DMARC p=quarantine). Still to do: Super users > Send test email from Gmail.
- [ ] Staff availability, account based (2026-11-24, b05c5ff deployed): live-test signed in as each of
  two super users: both free 3-4 (A first) -> book 3-4 -> A's column red, B hatched -> A confirms or hands to B ->
  Publish emails lecturer + the other; delete -> "free again" email. Old slots named non-super users ("s") stay.
- [ ] Voice Studio redesign (2026-11-23, DEPLOYED; email-only sign-in meanwhile, 11-30): owner creates a Google OAuth web client
  (origins https://d271zk8d8curic.cloudfront.net + https://d1zffrwq7b2rri.cloudfront.net), set VITE_GOOGLE_CLIENT_ID
  (client/env/*/studio.env) + STUDIO_GOOGLE_CLIENT_ID (lambda/.env.deployment*), redeploy studio client + Lambdas. Then live-test: book recording session ->
  reminders, two people in one 20-min test slot get two GPUs at -20 min, feedback releases the GPU.


- [ ] Live test 7d1b06f: book a test slot ~25 min ahead; super user tests at the same time on a separate GPU (no lock,
  instant voice switch); slot GPU warms 20 min early, wait timer survives reload; "I'm done testing" -> tested page
  and slot GPU released (coordinator log "release" for reserved:studio-slot).
- [ ] Retrain Francisco (x-ltyfishes-d450cb) with noise removal off and A/B the same sentence in Live Fast vs the old voice.


- [ ] Live-test 8277664 on staging: super user tests a voice WITH a profile (ASG 0->1, GPU popup); book a real test slot ~25 min ahead and watch warm-up (slot.warm, lecturer ETA card, console banner), keep-alive through the slot, release after; back-to-back < 1 h keeps the GPU.



- [ ] Voice Studio (0ef8c18 live dev+staging): super-user read-aloud on a real voice; publish a real recording session (with Run by) and book it as a normal account.

- [ ] Voice Studio Google sign-in (55a67fd deployed 2026-11-21, button hidden): create a Google OAuth web client (origin
  https://d271zk8d8curic.cloudfront.net), set VITE_GOOGLE_CLIENT_ID (client/env/*/studio.env) + STUDIO_GOOGLE_CLIENT_ID
  (studio Lambda env), redeploy studio client. Then browser-check the new sign-in page.

- [ ] Voice Studio (2026-11-21, d1b5ff9, all deployed): switch training + studio email to the lkcmedicine Office 365
  mailbox (admin reportedly enabled SMTP AUTH; see BUGS) — EMAIL_HOST=smtp.office365.com, then test-send to an
  @assoc.main address. Browser-check the calendars, continuous recorder on a real
  mic (30 min take), and fixtures (@voice-studio.test, reseeded 11-21, password with the owner) on https://d271zk8d8curic.cloudfront.net.
- [ ] Voice Studio (2026-11-20): Entra redirect URIs done (verified 15:xx SGT). Next: signed-in end-to-end run on
  https://d271zk8d8curic.cloudfront.net (publish recording session -> pick -> record in session -> queue -> review ->
  allocate test slot -> preload/reminder -> test -> feedback). Canary LT v43 on a fresh boot. SMTP mailbox pending.
  Any Microsoft account (incl. Gmail-made) is live: test one real personal-account sign-in end to end.
- [ ] Live-test the admin TTS single-GPU rule (deployed 2026-11-20): on staging TTS pick two voices in turn; same GPU switches (log `reassign`, no `scale`).
- [ ] Live-check 64d34f7 (deployed 2026-11-20): enter training site -> one GPU only even when picking another voice; it switches to that voice once up; fixed GPU stays on while clicking around Test your voice; naming a voice shows in Your voices.
- [ ] Admin cleanup (role lacks the permissions): terminate stopped i-0f6c399842bd8cc38 and i-0d4172699706f7121 (v42 test GPU) with their 500 GB disks; delete LT versions 1-40; delete 24 orphan 500 GB snapshots of deleted staging images incl. snap-03997dabc64f1d8c0 (v40), list in CHANGELOG 2026-11-20; KEEP snap-08ec74499a13176f7 (dev backup).
- [ ] Update dev GPUs to HEAD the next time they run (stopped during the 2026-11-20 audit).
- [ ] Coordinator review (2026-11-16), in priority order (max raised to 3): class-start
  bursts need scheduled prewarm or deficit-based batch scale-out; per-GPU idle scale-in built (d1a0b35; terminate permission granted
  2026-11-23); add the fixed staging GPU as a permanent inference worker (check VRAM beside
  training); let lectures send text while STARTING; server-side owner check for cloned-voice synthesis; live-prove
  the six-request/three-GPU burst (scale-from-0 seen live 2026-11-17); delete the other inert ASG policies/alarms.
- [ ] Boot-warm gate (2026-11-19) releases ~2 min late on the current AMI: add SG ingress tcp 3103 on
  sg-03a2f3dddf4eff21c from coordinator SG sg-0acbdd24318784b70 (auto-mode blocked Claude), or rebake the AMI
  so workers report residencySource. Re-check a scale-from-0 releases at warm completion.
- [ ] NTU IT: shared mailbox with SMTP AUTH (or Graph Mail.Send) for training emails; then set EMAIL_HOST=smtp.office365.com etc. on both training GPUs.
- [ ] Admin: add https://d3k2rz0hqm8nxi.cloudfront.net as SPA redirect URI on Entra app 9b5c52c0 (Faculty).
- [ ] Live-check per-GPU scale-in now the terminate permission is granted (2026-11-23): leave one owned GPU idle
  30 min while another is busy; coordinator log `"decision":"scale-in","method":"terminate"` removes only the idle one.
- [ ] npm audit on the GPU box: gpu-worker 1 critical/3 high, inference worker 1 critical/1 high, gateway 1 critical.
- [ ] Owner decision: should a visible open tab count as using its voice (heartbeat) or only messages/selections
  (current)? Two tabs with different voices currently take turns on one GPU.
- [ ] Live-test GPU_PAUSED on Dev (set on the Dev main Lambda, check every site shows the off screen, unset);
  add it to lambda/.env.deployment* only if it should persist (deploys merge those files over live env).
- [ ] Decide whether Test your voice should stop marking the tested voice as the system-wide active profile
  (`makeActive: !canEditInstructions`); it can change other sites' default voice.

- [ ] Training site (2026-11-16): Entra redirect URIs, domain DNS, cert and alias done; SSO verified on
  voicecloning.lkcmedicine.org, staging and dev CloudFront (all reach consent). Staging TRAINING_PUBLIC_URL now the
  domain. Still: add GPU_GATEWAY_ACTIVITY_URL to lambda/.env.deployment + redeploy dev Lambda; browser-verify
  consent, new nav + guided tour, staging GPU auto-start, train, busy banner, email link, test-tab chat on dev and
  staging (needs owner to accept consent).

- [ ] Optional, admin only (role lacks `wafv2:UpdateWebACL`; the client now refuses >8 KB bodies with "shorten or split", so not required): on ACLs `CreatedByCloudFront-2dd08c01` and `-17f1c03d` set
  CommonRuleSet `SizeRestrictions_BODY` to Count (it blocked 19 real Live Fast requests in 30 days: long text
  returns a bare 403) and add per-IP rate rules: 100/5 min on non-GET GPU control/write routes, 600/5 min on
  unsigned `/api/live/tts-sentence` + `/api/inference`. Then attach an ACL to lectures, faculty and MC.
- [ ] Admin (role lacks `elasticloadbalancing:ModifyListener`): set both ALB listener default actions to fixed
  403 and delete catch-all rule 49000; rotate `ALB_ORIGIN_VERIFY_VALUE` (CloudFront ALB origin header + Lambda env
  together) if it is ever exposed.

- [ ] LT v41 boot verified 2026-11-03 (healthy, public TTS/Full WAVs). Still: why every Live Full chunk ships best-effort on strict ASR (cs-tengyu-liu_5: clipped short words, "gee eye").

- [ ] Ask an administrator to delete 23 orphaned snapshots of AMIs deregistered 2026-10-30 (this role lacks ec2:DeleteSnapshot): snap-0033266cb4284b077 snap-01705fe56e5820cfb snap-019f3b254fe5cca77 snap-02325155ee8b9bac9 snap-0269523316a8f28e1 snap-0284c31e29b9a811c snap-03294c2113d36f9e4 snap-0340c7ba971a2ede0 snap-03d6503d31f330f51 snap-03db3732dab6cf943 snap-049b7193518fa02d5 snap-05689108d35bdb3c8 snap-05804d36233bae64b snap-05cd6c0e0122baba3 snap-0720c257d4f6cbacb snap-07d4f07c2a95dc071 snap-07e032a2802f68b42 snap-09cf487a09a2c82f3 snap-09e8ce11759096db6 snap-0b12245cada7a5d60 snap-0e37f8fcaf1d039b3 snap-0f20340f7a02e3f89 snap-0f87846585a15e652.

- [ ] Model bake-off: ten models (incl. Fish Drama 3, S2-Pro) deployed and smoke-tested on one Seoul L40S. Audiobook and Singapore (Tong Yee) comparisons are generated and scored with Whisper WER + resemblyzer (2026-10-26); blind-listen them, re-run the audiobook in-house voice after its reference repair, then add 2-3 more target speakers before ranking. Raon needs an authoritative vocabulary/checkpoint fix. See repo docs/voice-model-evaluation.md.

- [ ] Live MC: read-aloud test with a real human voice (names, long sentence with pauses, short "yes")
  and compare transcript bubbles word for word; tune noise/pause defaults from it.

- [ ] Live MC (staging): run a real human microphone session in Chrome/Edge in both turn-based and
  continuous modes (headphones for continuous). Scripted and fake-mic browser turns pass (2026-10-06).

- [ ] Ask an administrator for `cloudtrail:LookupEvents` (or a CloudTrail Lake query) to attribute the
  staging ASG instance stops recorded in BUGS.md. Until then the churn cannot be traced: the Lambda
  scheduler/idle-stop touches only the fixed `i-0f0da8be59367f7a8`, and no repo script stops ASG
  instances.

- [ ] Same-model burst fix DEPLOYED 2026-11-03 (with the `#owner` release fix); live-verify it. The code now
  uses a scoped fleet admission lease plus expiring request reservations, distributes waiting work,
  enforces two queued per worker, and automatically retries queue-full/timeout responses. Rerun the
  exact six-request/three-GPU case and a larger super-overflow burst; require no idle-capacity scale.

- [ ] Isolate the frontend-specific automatic speech retry beyond the backend retry window. Staging
  lecture copy and automatic clearing now pass against real reassignment/scale-out, and one answer
  became playable without reprompt; Faculty Alice also played during cloned-GPU contention. Still
  force a long enough capacity failure to observe the 15-second client retry itself, and verify the
  same on Faculty with a cloned voice. Dev TTS/GI `SIMULATED` browser coverage remains pending.

- [ ] Revoke or refresh the temporary AWS session credentials exposed in the debugging conversation,
  then replace the user-level `VCS_AWS_*` values. Never record the replacement values in the vault,
  repository, terminal transcript, or progress report.

- [ ] Delete orphaned temporary snapshot `snap-08ec74499a13176f7` with an identity that has
  `ec2:DeleteSnapshot`. The associated temporary AMI is deregistered; the live manual Dev GPU is
  independent and must remain available for explicit two-target tests.

- [ ] Finish authenticated faculty publishing proof with at least two real lecture categories and
  two trained profiles. One-category storage/runtime proof now passes: staging and Dev both expose
  `gi-bleeding -> deanvoice-v1`, mirrored artifacts match, and both GPUs synthesize the exact pair.
  Still prove lecturer ownership in-browser and category isolation. Standard-voice GPU bypass passed
  live with Faculty Alice during cloned-worker saturation.
- [ ] Add per-model burst planning on top of the implemented lecture binding. Use
  confirmed conversations, admitted/queued work, and expiring reservations to calculate
  each model's slot deficit and batch-launch the required two-slot GPUs with headroom,
  limits, cooldown, and scale-down hysteresis. Keep scheduled per-voice event prewarming
  until immediate-burst and ramp tests pass with at least two real lectures/profiles.
- [ ] In an authenticated lectures browser, verify the deployed lecture-click capacity notices:
  absent voice blocks with the up-to-15-minute alternative, busy resident voice remains usable
  with `BUSY_STARTING`, and the warning clears after capacity is ready. Direct coordinator canaries,
  client tests, deployed bundle readback, scale-out, fresh-v38 boot, and scale-down all pass.
- [ ] Browser-time first and second authenticated staging GI/Live Fast replies after the
  canonical-cache rollout. Worker/fresh-boot evidence proves the reload mismatch is removed,
  but public end-to-end timing is still needed to quantify OpenAI/WebSocket overhead.
- [ ] Browser-refresh one active Full and Full Queue job on staging and Dev, record the
  session ID before/after, and prove only one new S3 session exists. Unit/build and live-bundle
  readback plus terminal-SSE tests pass, but the end-to-end browser check remains pending.
- [ ] Browser-time representative staging Full requests after the warm-medium ASR fix and compare
  Dev with identical model, references, settings, text, and retry outcomes. The formerly problematic
  text took 18 seconds directly on staging; do not reduce 3→5 without a controlled quality comparison.
- [ ] Add backend idempotency or a distributed active-request lease if duplicate prevention
  must cover separate tabs/devices or cleared session storage; current recovery is per tab.
- [ ] In a fresh Dev browser session, load `dea-voice-version2-v1`, preview the selected
  primary, and confirm the UI transcript is “a lot of technology that involves patients'
  data.” Then run a controlled synthesis/listening comparison; profile/config/manifest
  integrity is verified, but audible pronunciation improvement is not.
- [ ] Restore Dev single-file transcription support. `/api/transcribe` currently returns 500
  because `/home/ubuntu/gpt-sovits-v2pro/tools/asr/transcribe_single.py` is absent; this did
  not cause the saved prompt mismatch but blocked an independent ASR check of the reference.
- [ ] Isolate the reported Dev pronunciation/gibberish regression before retaining or
  reverting the quality work. Current live comparison is confounded: Dev uses
  `dea-voice-version2-v1`, staging uses `deanvoice-v1`. On Dev, hold weights, rank-1
  primary/aux references, text, inference settings, and seeds constant; compare the old
  rank-ordered auxiliaries against diversity selection, then verifier off/on. Training
  filtering requires same-input old/new retrains. Do not promote these changes to staging.
- [ ] Browser-reproduce staging Full generation while switching tabs: completed RIFF/WAVE
  output should enter history without a false “still being finalized” error, and the GPU
  badge should fall when the inference `/models` route is unavailable rather than following
  the fixed training worker.
- [ ] Run one new dev training job on representative clean/noisy recordings; inspect
  `clip-scores.json` and `training-quality-report.json`, confirm the gate retains enough
  speech, then compare old/new reference sets and cloned audio blind. This deployment
  has structural/test evidence only, not audible-quality evidence.
- [ ] Collect human-labeled dev phoneme crops with controls and use
  `python/calibrate_phoneme_thresholds.py` on a training split; validate the selected
  thresholds on a held-out split before changing the deployed defaults.
- [ ] Browser-verify the deployed faculty SSO on `https://faculty.lkcmedicine.org`: a real
  staff/associate account signs in and can use text and cloned voice; a student-domain account
  is rejected; faculty `PROFILE`/`SIGNIN`/session/turn rows appear only in
  `vcs-staging-lecturers`; and a lectures login still writes only to `vcs-staging-transcripts`.
  Everything else shipped on 2026-08-18 (table, its resource-based write grant, the CloudFront
  site header and the missing `/api/live/session/*` behavior, gateway, Lambda, client) — see
  `docs/staging-architecture.md`. Check the table, not the HTTP response: a failed sign-in
  write still returns `recorded: true`.
- [ ] Ask an administrator to terminate stopped standalone verifier canary
  `i-0e4ef8844a120d069`; the internship role is denied termination.
- [ ] Ask an administrator to terminate stopped staging AMI builder
  `i-0f6c399842bd8cc38`; the internship role is denied termination.
- [ ] Synchronize the rotated `LIVE_AUTH_LOADTEST_SECRET` to the fixed live gateway
  during its next running window. Lambda and LT v26 match and a direct public prime
  returned HTTP 200 RIFF; the fixed gateway stopped before its `.env` could be updated.

- [ ] Browser-verify deployed dev login from a newly opened tab and `/admin` with an
  allowlisted Microsoft account: confirm the first render (without refresh) visually matches
  D25 rather than faculty, then check the home button, graph
  sort/filter, cohort counts, detailed evidence, prefetched S3 Events, and mobile layout.

- [ ] Verify the live conservative support model: a pause/transcript scroll must not affect a
  concept, two rewinds must produce only `possible_support`, and two delayed “even simpler”
  requests must produce `support_recommended` and further evidence must rise with diminishing returns. Verify supervisor Reset. Future:
  add learner confirmation, knowledge checks, and a separate learner-controlled persistent
  explanation-style preference. Do not deploy analytics to staging.
- [ ] Verify the supervisor cohort ranking with at least two identified test learners: only one
  row per learner/concept may count, maximum-score learners drive primary rank, percentages use
  the displayed identified-learner denominator, and the ranking never affects chatbot replies.
- [ ] Add a liveness-only health endpoint for the fixed staging SSE progress relay
  and point `vcs-staging-tg-3003` at it; preserve S3 cross-host progress polling and
  verify synthesis still routes only to `vcs-stg-opt-3103`.
- [ ] Bake `resemblyzer` into a canary staging inference AMI, verify the speaker gate
  becomes active, benchmark its latency/quality cost, then promote through a reviewed
  launch-template version. Do not hand-patch ephemeral ASG instances.
- [ ] Future: evaluate a versioned alias plus scheduled provisioned concurrency only
  if eager 512 MB initialization is still insufficient. Current reruns passed 100/100
  and 150/150. It will not fix GPU admission retries or network/transit outliers.
- [ ] Reduce 150-user first-audio tails. First-turn p95 included 9.75 seconds of
  capacity-retry sleep, while the maximum slept 19.75 seconds across 12 retries.
  Publish occupied/total slots, no-capacity responses, and pending admissions every
  10 seconds; scale on capacity pressure rather than only minute-averaged occupancy.
  Compare shorter jittered retries with a centralized fair queue, requiring bounded
  FIFO waiting and no retry storm/starvation. For a known 150-user simultaneous event,
  prewarm more than the current 50-GPU rehearsal floor and do not depend on reactive
  launch. Test the same three-turn workload as both an immediate burst and a 30-60
  second arrival ramp, reporting p50/p95/max, retries, pending demand, errors, and
  GPU-hours. Separately trace the two requests that spent 9.50-16.55 seconds outside
  Lambda.
- [ ] Before the 2026-08-04 event, re-read LT v20/default, the verified 13:30/16:00
  actions, occupancy alarms/actions, and gateway health. The 13:30 action begins GPU
  launch; it is not an admission-ready timestamp. Run
  `ensure-staging-live-gateway.ps1 -Apply`, then
  `wait-staging-event-ready.ps1 -ExpectedCapacity 50` before users enter. The final
  browser-equivalent keepalive runs completed 100/100 and 150/150 on both 50 and
  fully primed 60 GPUs. Do not use three slots: its warm gate passed only 39/50
  targets. Still run the 60-minute soak and one target-loss rehearsal.
- [ ] Ask an administrator to apply and read back the optional 300-second ALB idle
  timeout with `scripts/set-staging-alb-idle-timeout.ps1 -Apply`; this role is denied
  `elasticloadbalancing:ModifyLoadBalancerAttributes`. Keep the 15-second client/
  harness keepalive regardless.
- [ ] Verify the fixed GPU's 07:00 and 19:00 SGT boundary transitions. Matching ASG
  recurring actions were read back, but the fixed GPU's invoker remains uninspectable.
- [ ] Ask an administrator to grant the staging Lambda execution role
  `autoscaling:DescribeAutoScalingGroups` and `autoscaling:UpdateAutoScalingGroup`
  scoped to `vcs-staging-gpu-inference`, then apply
  `scripts/set-staging-lifecycle-coupling.ps1 -Apply` for manual stop/termination coupling.
- [ ] Rotate the internal voice-profile authentication value across Lambda, the fixed
  worker, and the inference launch image; an older deploy command exposed the current
  value in console output. The deploy script now prints deployment metadata only.
- [ ] Ask an administrator to deregister stopped validator `i-015de451bff24a73b`
  from `vcs-stg-opt-3103` and terminate it, and terminate stopped v15 validator
  `i-0eb2ca68edb88d6d7`; fresh 2026-08-01 attempts confirmed both permissions denied.
- [ ] After the event, prototype durable multi-user training orchestration. Compare a
  queue-backed training ASG/AWS Batch with SageMaker Training Jobs using the same
  v2ProPlus pipeline; require per-job S3 isolation, leases/idempotency, checkpoints,
  cancellation, progress, quotas, cost/startup measurements, and explicit model
  activation before choosing.
- [ ] Improve scale-out detection latency. The live one-minute 70% occupied-slot
  alarm saw 73% at 07:00 but alarmed only at 07:03:48. Build a real fleet-wide custom
  high-resolution occupied/total metric every 10 seconds and test three consecutive
  samples against false scale-outs and GPU-hours; changing the standard metric's
  alarm period alone cannot create 10-second source data.
- [ ] Run a controlled staging A/B for early-sentence voice with comparable
  multi-sentence answers. Record OpenAI first token/text done, TTS start, first audio,
  profile resolution, worker round trip, and p50/p95. The current Node complete-flow
  harness waits for full text, so adapt it or use browser instrumentation; current
  browser checks are functional smoke evidence only.
- [ ] Design a dedicated warm target group/hidden public route. Exercise each exact
  new target through the public stack, then promote it to the production target
  group; current ALB health preceded public-prime completion by about two minutes,
  and a target's public request can be routed to another target.
- [ ] Audit the exact CloudFront TTS behavior/origin before testing a 60-second origin
  response timeout, and benchmark gp3 reads/model phases on one canary before paying
  for Fast Snapshot Restore. Neither change is yet justified as a latency baseline.
- [ ] Make Live Full horizontally correct before increasing its concurrency: add a
  distributed session lease/fencing token, conditional manifest revisions,
  idempotency keys, durable resumable progress, and worker-loss/concurrent-edit tests.
  Evaluate chunk-level parallelism only afterward because it can increase cost and
  produce cross-GPU voice/prosody/loudness inconsistencies.
- [ ] In two signed-in staging browsers, verify one conversation keeps the same exact voice
  revision while another browser loads or overwrites a profile between Fast chunks.

- [ ] Browser-test the deployed Live Full chunk generation library: regenerate one chunk at least three times, listen to every archived take, restore the oldest, and confirm the displaced current take returns to the library while textarea/chunk preview/final playback/download use the restored version without synthesis. Verify histories remain independent across chunks and insert/delete clear them.

- [ ] In the deployed pronunciation UI, save and load `stereochemistry` with synthesis spelling `stereo chemistry`, then compare no-alias vs alias audio in Fast and Full at sentence start/middle/end. Confirm spacing improves clarity without an unnatural pause and inspect ASR/full-span phoneme logs; delete or revise the alias if listening is worse.
- [ ] If alias tokens must synthesize from custom phonemes rather than GPT-SoVITS defaults,
  design an explicit per-alias-token ARPAbet schema. Do not guess boundaries in one flat
  ARPAbet sequence or globally override common alias words.

- [ ] Browser-test the deployed Live Fast TTS and Fast Queue saved-output gain at -6/0/+3/+6 dB, including saved-config restore and multi-clip queued playback; confirm clipping stays below the -1 dBFS ceiling.

- [ ] Load DeanVoice after the 2026-07-24 worker restart, then listen-label the saved calibration WAVs and extend held-out checks to `glycoprotein`, `glycolipids`, `structural`, and controls at sentence start/middle/end. Compare timestamp vs `speech_end` crop-family logs and measure false approvals before changing any threshold; endpoint crops are deployed, but real-audio performance is not yet verified.
- [ ] Browser-test Full/Queue saved-output gain at -6/0/+3/+6 dB, confirm previews/queued chunks/final download match and stay unclipped, verify best-effort badges/reasons survive initial generation and regeneration, and test leading/trailing/consecutive boundary breaks in Full, Full Queue, Fast TTS, and Fast Queue.

- [ ] Deploy the 2026-07-20 SSML break parity changes to the inference worker and frontend, then browser-listen to `hello <break time="7000ms"/> hello` through Live Fast TTS, Live Fast Queue, initial Live Full generation, and a Live Full sentence regeneration; confirm roughly seven seconds of silence, no spoken markup, and one editable Full review card containing both words plus the break tag.
- [ ] Deploy the ARPAbet-only/global-uniqueness change to Lambda and the inference worker, build/deploy the frontend, then save or import one entry to rewrite all category files without readable-only legacy records.
- [ ] Run one full `v2ProPlus` training pass and verify the new 9-step SSE flow, especially `Extract Speaker Verification`.
- [ ] Verify `training/runs/<expName>/metadata.json` is uploaded to S3 after a real training run.
- [ ] Validate strict frontend reference filtering and visible scores against `gpu-worker/scripts/score_clips.py` on real clips.
- [ ] Browser-test Live Fast saved config list/load/update/delete/sample generation on a real trained model; confirm the sentence limit defaults to 1, Max chunk words defaults to Auto/280 characters, saved 10–100-word values override the character heuristic and restore, sub-eight-word chunks absorb at most one neighbour within the hard limit, and both normal phoneme-rejected takes re-seed before best-effort output; catastrophic babble may add at most two more takes.
- [ ] Browser-test Live Full metadata-only defaulting, save/load/update/delete/sample, and Full Inference generation using Live Fast rank #1 refs on a real trained model.
- [ ] Browser-test Live Full/Queue on a real GPU: verify 3→5 retries and per-sentence best-effort never abort on an audio-usable take, timing+waveform-forgiven technical words are actually audible, revised text persists in the wider editor, normalized previews/full WAV refresh, dropdown/model-ready state does not flap, warm GPU return bypasses the slow overlay, two concurrent browsers receive 409, and an abandoned session does not leave a false another-user banner.
- [ ] Deploy the scoped three-outcome phoneme verifier plus the Live Fast integration, then on the real GPU listen-test Whisper-mismatched and explicitly strict ARPAbet terms in both Fast and Full. Calibrate pass thresholds (`PHONEME_MIN_CTC_LOG_PROB`, `PHONEME_MIN_SIMILARITY`), conservative reject thresholds, and crop paddings from structured `[phoneme]` logs; also verify completed/regenerated WAVs no longer hit the metadata-readiness retry limit. Model download/token validation and a CUDA forward-pass smoke test are complete (1263.3 MiB peak on L4).
- [ ] Deploy and browser-test Live Full's hard 170-character Auto boundary, two-sentence target, fit-bounded short-context exception, safe oversized-sentence continuation, and per-chunk insert/delete actions; use the Opus/Sol/Terra script to confirm newlines/numbers/acronyms do not create heading-only cards, insert chunks at the start/middle/end, delete a middle chunk, and confirm every rebuilt/downloaded WAV, review index, preview, and S3 result is correct.
- [ ] Browser-test Live Full chatbot queued replies with a real microphone/WebSocket/GPU reply and verify each phrase uses Live Full route/config while the first completed phrase plays immediately.
- [ ] Decide whether generated config sample WAVs should be uploaded and persisted, instead of only saving sample metadata.
- [ ] Reconcile current deployment/source-of-truth docs now that older handoff files were renamed with `(Outdated)`.
- [ ] Decide whether repo-managed deployment should also check in `gpu-worker.service` and `live-gateway.service`; only `systemd/gpu-inference-worker.service` is currently present in the repo.
- [ ] Live-test held slot edits (2026-11-25, a47877a DEPLOYED dev + staging): move a published test slot, Save -> lecturer
  page/GPU unchanged, "Changes not published" shown; Publish -> "moved" email, warms for the new time; Discard -> back.
