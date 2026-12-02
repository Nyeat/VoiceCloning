// Voice Studio email. Same SMTP settings as the training worker (EMAIL_HOST,
// EMAIL_PORT, EMAIL_USER, EMAIL_PASS, EMAIL_FROM). With no mailbox configured
// nothing is sent and the event is recorded as "skipped": every message is also
// visible in the portals, so the workflow never depends on email arriving.

const SGT = 'Asia/Singapore';

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/gu, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#039;' }[c]));
}

export function formatSgt(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return `${new Intl.DateTimeFormat('en-SG', {
    timeZone: SGT, weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit',
  }).format(date)} SGT`;
}

export function formatSgtRange(start, end) {
  const endTime = new Intl.DateTimeFormat('en-SG', { timeZone: SGT, hour: 'numeric', minute: '2-digit' }).format(new Date(end));
  return `${formatSgt(start).replace(/ SGT$/u, '')} – ${endTime} SGT`;
}

function httpsBase(value) {
  const base = String(value || '').trim().replace(/\/+$/u, '');
  return /^https:\/\//iu.test(base) ? base : '';
}

export function studioLinks(env = process.env) {
  return {
    record: httpsBase(env.STUDIO_RECORD_URL),
    studio: httpsBase(env.STUDIO_PUBLIC_URL),
  };
}

function layout(title, paragraphs, link) {
  const text = [...paragraphs, ...(link ? ['', `${link.label}: ${link.url}`] : [])].join('\n');
  const html = `<div style="font-family:Segoe UI,Arial,sans-serif;font-size:14px;color:#0f172a;line-height:1.55">`
    + `<p style="font-size:16px;font-weight:600">${escapeHtml(title)}</p>`
    + paragraphs.map((p) => `<p>${escapeHtml(p)}</p>`).join('')
    + (link ? `<p><a href="${escapeHtml(link.url)}" style="display:inline-block;background:#1d4ed8;color:#fff;padding:10px 18px;border-radius:8px;text-decoration:none">${escapeHtml(link.label)}</a></p>` : '')
    + '<p style="color:#64748b;font-size:12px">LKCMedicine Voice Cloning · sign in with your email (NTU staff: Microsoft) to open the link.</p></div>';
  return { text, html };
}

export const templates = {
  submissionReceived({ job, estimate, minutes, env }) {
    const { record } = studioLinks(env);
    const eta = estimate?.finishAt ? formatSgt(estimate.finishAt) : '';
    return {
      subject: `We received your recordings: ${job.label}`,
      ...layout('Your recordings are in the training queue', [
        `Thank you — we received ${job.files.length} audio file(s) for "${job.label}".`,
        eta
          ? `Estimated training finish: ${eta} (position ${estimate.position || 1} in the queue; each voice takes about ${minutes} minutes).`
          : `Each voice takes about ${minutes} minutes to train; yours will start as soon as the GPU is free.`,
        'After training, our team checks the quality by listening to it. Quality control is done by people and can take longer than the training itself, so please allow extra time.',
        'We will email you when your voice moves into quality control, and again once it passes, with a reserved time to test it.',
      ], record ? { label: 'See your submission', url: record } : null),
    };
  },
  // Quality check sent it back: it trains again on the same recordings.
  // newAudio: a super user replaced the recordings (owner 2026-12-02).
  retraining({ job, estimate, env, newAudio = false }) {
    const { studio } = studioLinks(env);
    return {
      subject: `Your voice is being retrained: ${job.label}`,
      ...layout('We are retraining your voice', [
        `Our team listened to your voice "${job.label}" and wants it closer to you, so it is being trained again on ${newAudio ? 'new recordings' : 'the same recordings'}. You do not need to do anything.`,
        estimate?.finishAt ? `It should finish around ${formatSgt(estimate.finishAt)} SGT, then goes back to quality control.` : 'When it finishes it goes back to quality control.',
        'We email you once it passes, with a reserved time to test your voice.',
      ], studio ? { label: 'See its progress', url: studio } : null),
    };
  },
  inQualityCheck({ job, env }) {
    const { studio } = studioLinks(env);
    return {
      subject: `Your voice is in quality control: ${job.label}`,
      ...layout('Training is done — your voice is in quality control', [
        `Your voice "${job.label}" has finished training. Our team is now listening to it to check the quality.`,
        'This is done by people, so it can take longer than training did. If something is not right we retrain it, which adds a little time.',
        'We will email you once it passes, with a reserved time to test your voice.',
      ], studio ? { label: 'See its progress', url: studio } : null),
    };
  },
  recordingReminder({ slot, kind, env }) {
    const { studio } = studioLinks(env);
    const tomorrow = kind === 'day';
    return {
      subject: tomorrow ? 'Reminder: your voice recording session is tomorrow' : 'Today: your voice recording session',
      ...layout(tomorrow ? 'Your recording session is tomorrow' : 'Your recording session is today', [
        `Your recording session is ${formatSgtRange(slot.start, slot.end)}.`,
        'Find a quiet room and use a headset or a microphone close to you. Sign in to Voice Studio with the link below to record.',
      ], studio ? { label: 'Open Voice Studio', url: studio } : null),
    };
  },
  testDayReminder({ slot, env }) {
    const { studio } = studioLinks(env);
    return {
      subject: 'Today: your voice test time',
      ...layout('Your voice test is today', [
        `Your test time is ${formatSgtRange(slot.start, slot.end)}. The GPU is reserved for you, with your voice loaded just before it starts.`,
        'Sign in to Voice Studio then to talk to your voice, have it read text aloud, fix how it says words and tell us what you think.',
      ], studio ? { label: 'Open Voice Studio', url: studio } : null),
    };
  },
  readyForReview({ job, env }) {
    const { studio } = studioLinks(env);
    return {
      subject: `Voice ready for review: ${job.ownerName || job.ownerEmail} (attempt ${job.attempt})`,
      ...layout('A trained voice is waiting for quality control', [
        `${job.ownerName || job.ownerEmail} — "${job.label}" finished training (attempt ${job.attempt}, voice ${job.expName}).`,
        'Listen to it, then mark it good (and assign their test slot) or send it back for a retrain.',
      ], studio ? { label: 'Open the review', url: `${studio}/review/${encodeURIComponent(job.id)}` } : null),
    };
  },
  trainingFailed({ job, env }) {
    const { studio } = studioLinks(env);
    return {
      subject: `Voice training failed: ${job.ownerName || job.ownerEmail}`,
      ...layout('A training run failed', [
        `${job.ownerName || job.ownerEmail} — "${job.label}" (attempt ${job.attempt}) failed: ${job.error || 'unknown error'}.`,
        'You can retry it or ask the lecturer for new recordings.',
      ], studio ? { label: 'Open the job', url: `${studio}/review/${encodeURIComponent(job.id)}` } : null),
    };
  },
  voiceApproved({ job, slot, env }) {
    const { studio } = studioLinks(env);
    return {
      subject: 'Your cloned voice passed quality control',
      ...layout('Your cloned voice is ready', [
        `Your voice "${job.label}" passed our quality check.`,
        slot
          ? `Your test time is ${formatSgtRange(slot.start, slot.end)}. A GPU is reserved for you then, with your voice already loaded; we will remind you on the day.`
          : 'Please wait for us to book your test time — we email it to you. If you would rather not wait, you can sign in and test it now: a GPU then starts just for you, which takes about 5–15 minutes the first time.',
        'When testing you can talk to your voice, have it read text aloud and fix how it pronounces words. Send us your feedback whenever you like — you can keep testing after it.',
      ], studio ? { label: 'Open Voice Studio', url: studio } : null),
    };
  },
  slotBooked({ slot, moved, env }) {
    const { studio } = studioLinks(env);
    return {
      subject: moved ? 'Your voice test time has changed' : 'Your voice test time',
      ...layout(moved ? 'Your test time has changed' : 'Your voice test time is booked', [
        `The GPU is reserved for you on ${formatSgtRange(slot.start, slot.end)}. Your voice is loaded just before it starts.`,
        'Sign in to Voice Studio during that time to talk to your voices, have them read text aloud, fix pronunciations and leave feedback.',
      ], studio ? { label: 'Open Voice Studio', url: studio } : null),
    };
  },
  slotCancelled({ slot, env }) {
    const { studio } = studioLinks(env);
    return {
      subject: 'Your voice test time was cancelled',
      ...layout('Your test time was cancelled', [
        `Your GPU time on ${formatSgtRange(slot.start, slot.end)} was cancelled. Our team will email you a new time. You can still sign in and test your voice any time.`,
      ], studio ? { label: 'Open Voice Studio', url: studio } : null),
    };
  },
  recordingBooked({ slot, moved, env }) {
    const { studio } = studioLinks(env);
    return {
      subject: moved ? 'Your recording session has changed' : 'Your voice recording session',
      ...layout(moved ? 'Your recording session has changed' : 'Your recording session is booked', [
        `Your recording session is ${formatSgtRange(slot.start, slot.end)}.`,
        'Sign in to Voice Studio with the link below to record. We email you the day before and on the day.',
      ], studio ? { label: 'Open Voice Studio', url: studio } : null),
    };
  },
  recordingCancelled({ slot, env }) {
    const { studio } = studioLinks(env);
    return {
      subject: 'Your recording session was cancelled',
      ...layout('Your recording session was cancelled', [
        `Your recording session on ${formatSgtRange(slot.start, slot.end)} was cancelled. Our team will arrange a new time with you.`,
      ], studio ? { label: 'Open Voice Studio', url: studio } : null),
    };
  },
  // Staff: another staff member booked a lecturer over this person's free time.
  availabilityOverridden({ slot, by, name, env }) {
    const { studio } = studioLinks(env);
    const hosts = (by.hostNames || []).join(', ') || 'Another staff member';
    return {
      subject: 'Your recording availability was taken',
      ...layout('Your availability was taken', [
        `${name ? `Hi ${name}, your` : 'Your'} free time on ${formatSgtRange(by.start, by.end)} is booked: ${hosts} marked that time first, so they run ${by.assigneeName || 'a lecturer'}'s recording session then.`,
        'That time now shows grey on the Staff availability calendar in Voice Studio. Please pick another time. If you would rather run this session yourself, ask them to hand it to you.',
      ], studio ? { label: 'Open Voice Studio', url: studio } : null),
    };
  },
  // Staff: the booking that took their free time was undone, moved or cancelled.
  availabilityRestored({ slot, by, name, env }) {
    const { studio } = studioLinks(env);
    return {
      subject: 'Your recording availability is free again',
      ...layout('Your availability is free again', [
        `${name ? `Hi ${name}, the` : 'The'} booking of ${by.assigneeName || 'a lecturer'} that took your free time was undone, so your ${formatSgtRange(slot.start, slot.end)} is available again and can be booked.`,
        'Nothing to do if that still suits you. If you already picked another time, delete whichever you no longer need on the Book recording calendar.',
      ], studio ? { label: 'Open Voice Studio', url: studio } : null),
    };
  },
  voiceFailedLecturer({ slot, env }) {
    const { studio } = studioLinks(env);
    return {
      subject: 'Your voice test cannot go ahead',
      ...layout('We could not load your voice', [
        `Something is wrong with your trained voice, so your test time (${formatSgtRange(slot.start, slot.end)}) cannot go ahead and has been closed.`,
        'The Voice Studio team has been told automatically and will contact you about the next step. You do not need to do anything.',
      ], studio ? { label: 'Open Voice Studio', url: studio } : null),
    };
  },
  voiceFailed({ failure, env }) {
    const { studio } = studioLinks(env);
    const who = failure.ownerName || failure.ownerEmail || '';
    const voice = failure.voiceName || failure.voiceProfileId || 'A voice';
    return {
      subject: `Voice could not be loaded: ${voice}${who ? ` (${who})` : ''}`,
      ...layout('A voice could not be loaded on the GPU', [
        `${voice}${who ? ` (${who})` : ''} loads but does not produce speech, so no GPU is being kept on or retried for it.`,
        `Reason: ${failure.reason || 'unknown'}`,
        failure.action === 'rerecord'
          ? 'Next step: ask them to re-record (at least 10 minutes) and retrain. Withdraw their voice in Voice Studio to reopen their recording page.'
          : 'Next step: retrain the voice; if it fails again, ask for new recordings.',
      ], studio ? { label: 'Open Voice Studio', url: studio } : null),
    };
  },
  slotReminder({ slot, env }) {
    const { studio } = studioLinks(env);
    return {
      subject: 'Your voice test starts soon',
      ...layout('Your voice test starts soon', [
        `Your test time is ${formatSgtRange(slot.start, slot.end)}. The GPU is warming up now with your voice loaded.`,
        'Sign in to Voice Studio when it starts to talk to your voice, have it read text aloud, fix pronunciations and leave feedback.',
      ], studio ? { label: 'Open Voice Studio', url: studio } : null),
    };
  },
  feedbackReceived({ job, env }) {
    const { studio } = studioLinks(env);
    const entry = job.feedback.at(-1) || {};
    return {
      subject: `Feedback received: ${job.ownerName || job.ownerEmail} (${entry.rating || '?'}/5)`,
      ...layout('A lecturer sent feedback', [
        `${job.ownerName || job.ownerEmail} — "${job.label}" rated ${entry.rating || '?'}/5.${entry.words ? ` Words: ${entry.words}.` : ''}`,
        ...(entry.comment ? [`"${entry.comment}"`] : []),
        'Their testing stays open: they can keep testing and send more feedback.',
      ], studio ? { label: 'Open the feedback', url: `${studio}/feedback` } : null),
    };
  },
  newRecordingsNeeded({ job, notes, env, reset = false }) {
    const { record } = studioLinks(env);
    return {
      subject: 'Please record your voice again',
      ...layout('We need new recordings', [
        reset
          ? 'Our team has reopened your recording page so you can record your voice again from the start.'
          : `We tried ${job.attempt} times but could not make a good copy of your voice from "${job.label}".`,
        ...(notes ? [`Reviewer's note: ${notes}`] : []),
        'A quieter room and a steady distance from the microphone usually fix this.',
      ], record ? { label: 'Record again', url: record } : null),
    };
  },
  signInCode({ code, minutes }) {
    return {
      subject: `Your Voice Studio sign-in code: ${code}`,
      ...layout('Your Voice Studio sign-in code', [
        `Enter this code on the sign-in page: ${code}`,
        `It works once, for ${minutes} minutes. If you did not try to sign in, ignore this email.`,
      ], null),
    };
  },
  superuserAdded({ email, actor, env }) {
    const { studio } = studioLinks(env);
    return {
      subject: 'You are now a Voice Studio super user',
      ...layout('You were added as a super user', [
        `${actor} gave ${email} super-user access to LKCMedicine Voice Studio: review trained voices, assign test slots and manage other super users.`,
      ], studio ? { label: 'Open Voice Studio', url: studio } : null),
    };
  },
};

function formatSender(env) {
  const address = String(env.EMAIL_FROM || env.EMAIL_USER || '').trim();
  if (!address || address.includes('<')) return address;
  return `"LKCMedicine Voice Cloning" <${address}>`;
}

let cachedTransport;

async function defaultTransport(env) {
  if (cachedTransport !== undefined) return cachedTransport;
  if (!env.EMAIL_USER || !env.EMAIL_PASS) {
    cachedTransport = null;
    return null;
  }
  const { default: nodemailer } = await import('nodemailer');
  const port = Number(env.EMAIL_PORT) || 587;
  cachedTransport = nodemailer.createTransport({
    host: env.EMAIL_HOST || 'smtp.office365.com',
    port,
    secure: port === 465,
    auth: { user: env.EMAIL_USER, pass: env.EMAIL_PASS },
  });
  return cachedTransport;
}

// Amazon SES (owner 2026-11-24): EMAIL_PROVIDER=ses sends through SES in
// SES_REGION (default us-east-1, where the sender is verified and the account
// has production access) as EMAIL_FROM, using the Lambda's own role — no
// password. If SES refuses and SMTP is configured, SMTP is tried instead.
export function sesEnabled(env = process.env) {
  return String(env.EMAIL_PROVIDER || '').trim().toLowerCase() === 'ses' && Boolean(String(env.EMAIL_FROM || '').trim());
}

let cachedSes;

async function defaultSes(env) {
  if (cachedSes) return cachedSes;
  const { SESv2Client, SendEmailCommand } = await import('@aws-sdk/client-sesv2');
  const client = new SESv2Client({ region: env.SES_REGION || 'us-east-1' });
  cachedSes = { send: (input) => client.send(new SendEmailCommand(input)) };
  return cachedSes;
}

export function sesRequest(from, recipients, message) {
  return {
    FromEmailAddress: from,
    Destination: { ToAddresses: recipients },
    Content: {
      Simple: {
        Subject: { Data: String(message.subject || ''), Charset: 'UTF-8' },
        Body: {
          ...(message.text ? { Text: { Data: String(message.text), Charset: 'UTF-8' } } : {}),
          ...(message.html ? { Html: { Data: String(message.html), Charset: 'UTF-8' } } : {}),
        },
      },
    },
  };
}

export function emailConfigured(env = process.env) {
  return sesEnabled(env) || Boolean(env.EMAIL_USER && env.EMAIL_PASS);
}

export function createMailer({ env = process.env, transport, ses } = {}) {
  return {
    /** Never throws: returns { status: 'sent'|'skipped'|'failed', error? } per message. */
    async send(to, message) {
      const recipients = (Array.isArray(to) ? to : [to]).filter(Boolean);
      if (recipients.length === 0) return { status: 'skipped', error: 'no recipients' };
      let sesError = '';
      if (sesEnabled(env)) {
        try {
          const client = ses || await defaultSes(env);
          await client.send(sesRequest(formatSender(env), recipients, message));
          return { status: 'sent', via: 'ses' };
        } catch (error) {
          sesError = `SES: ${error.message}`;
          console.warn('[studio][email] SES send failed:', error.message);
        }
      }
      let activeTransport;
      try {
        activeTransport = transport === undefined ? await defaultTransport(env) : transport;
      } catch (error) {
        return { status: 'failed', error: [sesError, error.message].filter(Boolean).join(' · ') };
      }
      if (!activeTransport) return sesError ? { status: 'failed', error: sesError } : { status: 'skipped', error: 'email is not configured' };
      try {
        await activeTransport.sendMail({ from: formatSender(env), to: recipients.join(', '), ...message });
        return { status: 'sent', via: 'smtp' };
      } catch (error) {
        console.warn('[studio][email] send failed:', error.message);
        return { status: 'failed', error: [sesError, error.message].filter(Boolean).join(' · ') };
      }
    },
  };
}
