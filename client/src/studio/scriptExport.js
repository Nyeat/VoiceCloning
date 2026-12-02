// Save a reading script (Part 1 or Part 2) as a text file, a Word document or
// a PDF (owner 2026-12-02), so a generated script is not lost on a refresh.
// No libraries: Word opens an HTML .doc, and PDF uses the browser's own
// "Save as PDF" print dialog.

function safeName(title) {
  return String(title || 'script').replace(/[^\w\s-]+/gu, '').trim().replace(/\s+/gu, '-').slice(0, 60) || 'script';
}

function escapeHtml(text) {
  return String(text ?? '').replace(/&/gu, '&amp;').replace(/</gu, '&lt;').replace(/>/gu, '&gt;').replace(/"/gu, '&quot;');
}

/** Plain text: title, then each section with its mood cue and paragraphs. */
export function scriptText(sections, title) {
  const lines = [title, ''];
  (sections || []).forEach((section, index) => {
    lines.push(`${index + 1}. ${section.title}`);
    if (section.cue) lines.push(`(${section.mood ? `${section.mood}: ` : ''}${section.cue})`);
    lines.push('');
    for (const paragraph of section.paragraphs || []) lines.push(paragraph, '');
  });
  return `${lines.join('\n').trim()}\n`;
}

/** A small self-contained HTML document (used for Word and for PDF). */
export function scriptHtml(sections, title) {
  const body = (sections || []).map((section, index) => [
    `<h2>${index + 1}. ${escapeHtml(section.title)}</h2>`,
    section.cue ? `<p class="cue">${section.mood ? `${escapeHtml(section.mood)}: ` : ''}${escapeHtml(section.cue)}</p>` : '',
    ...(section.paragraphs || []).map((paragraph) => `<p>${escapeHtml(paragraph)}</p>`),
  ].join('\n')).join('\n');
  return `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(title)}</title>
<style>body{font-family:Calibri,Arial,sans-serif;font-size:13pt;line-height:1.55;max-width:46em;margin:2em auto;color:#111}
h1{font-size:20pt}h2{font-size:15pt;margin-top:1.4em}.cue{font-style:italic;color:#555}</style></head>
<body><h1>${escapeHtml(title)}</h1>
${body}
</body></html>`;
}

function download(content, type, filename) {
  const url = URL.createObjectURL(new Blob([content], { type }));
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function saveScript(sections, title, format) {
  const name = safeName(title);
  if (format === 'txt') return download(scriptText(sections, title), 'text/plain;charset=utf-8', `${name}.txt`);
  if (format === 'doc') return download(`﻿${scriptHtml(sections, title)}`, 'application/msword', `${name}.doc`);
  // PDF: the browser's print dialog, with "Save as PDF" as the destination.
  const frame = document.createElement('iframe');
  frame.style.cssText = 'position:fixed;right:0;bottom:0;width:0;height:0;border:0';
  document.body.appendChild(frame);
  frame.srcdoc = scriptHtml(sections, title);
  frame.onload = () => {
    frame.contentWindow.focus();
    frame.contentWindow.print();
    window.setTimeout(() => frame.remove(), 60_000);
  };
  return undefined;
}
