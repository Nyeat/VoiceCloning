import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mp4Duration } from './containerDuration.js';

function box(type, body) {
  const out = new Uint8Array(8 + body.length);
  new DataView(out.buffer).setUint32(0, out.length);
  out.set([...type].map((c) => c.charCodeAt(0)), 4);
  out.set(body, 8);
  return out;
}

function mvhd(timescale, duration) {
  const body = new Uint8Array(100);
  const view = new DataView(body.buffer);
  view.setUint32(12, timescale);
  view.setUint32(16, duration);
  return box('mvhd', body);
}

const join = (...parts) => new Blob(parts);

test('an iPhone Voice Memo (ALAC in MP4, moov after the audio) reports its length', async () => {
  const file = join(box('ftyp', new TextEncoder().encode('M4A \0\0\0\0')), box('mdat', new Uint8Array(5000)), box('moov', mvhd(48000, 48000 * 1306)));
  assert.equal(await mp4Duration(file), 1306);
});

test('moov before the audio works too', async () => {
  const file = join(box('ftyp', new Uint8Array(8)), box('moov', mvhd(600, 600 * 90)), box('mdat', new Uint8Array(10)));
  assert.equal(await mp4Duration(file), 90);
});

test('a file that is not MP4 (or is broken) reads as 0, as before', async () => {
  assert.equal(await mp4Duration(join(new TextEncoder().encode('RIFF\0\0\0\0WAVEfmt '))), 0);
  assert.equal(await mp4Duration(join(new Uint8Array(0))), 0);
  assert.equal(await mp4Duration(join(box('ftyp', new Uint8Array(4)), new Uint8Array([0, 0, 0, 2, 1, 2]))), 0);
});
