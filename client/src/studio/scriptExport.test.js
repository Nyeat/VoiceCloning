import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scriptHtml, scriptText } from './scriptExport.js';

const sections = [
  { title: 'Warm welcome', mood: 'Warm', cue: 'Smile while you speak.', paragraphs: ['Hello, everyone.', 'Welcome back.'] },
  { title: 'Terms <1>', paragraphs: ['Melaena & haematochezia.'] },
];

test('scriptText keeps every section, cue and paragraph in order', () => {
  const text = scriptText(sections, 'Part 1 · Normal reading');
  assert.match(text, /^Part 1 · Normal reading\n/u);
  assert.ok(text.indexOf('1. Warm welcome') < text.indexOf('(Warm: Smile while you speak.)'));
  assert.ok(text.indexOf('Hello, everyone.') < text.indexOf('Welcome back.'));
  assert.match(text, /2\. Terms <1>\n\nMelaena & haematochezia\./u);
});

test('scriptHtml escapes the text and holds every paragraph', () => {
  const html = scriptHtml(sections, 'Part 2 · Medical terms');
  assert.match(html, /<h2>2\. Terms &lt;1&gt;<\/h2>/u);
  assert.match(html, /<p>Melaena &amp; haematochezia\.<\/p>/u);
  assert.match(html, /<p class="cue">Warm: Smile while you speak\.<\/p>/u);
});
