// Length of an audio file read from its own header, for files the browser
// cannot play. iPhone Voice Memos are Apple Lossless (ALAC) in an MP4
// container, often renamed .wav; Chrome and Edge on Windows cannot decode them,
// so <audio> reported 0:00 and the 10-minute minimum blocked a real 35-minute
// set (2026-12-24). The GPU side converts them with ffmpeg and trains fine.

const HEADER = 16;

async function bytes(file, start, length) {
  return new DataView(await file.slice(start, start + length).arrayBuffer());
}

function boxType(view, offset) {
  return String.fromCharCode(view.getUint8(offset), view.getUint8(offset + 1), view.getUint8(offset + 2), view.getUint8(offset + 3));
}

function u64(view, offset) {
  return view.getUint32(offset) * 2 ** 32 + view.getUint32(offset + 4);
}

/** Seconds from an MP4/M4A 'moov/mvhd' box, or 0 when the file is not MP4. */
export async function mp4Duration(file) {
  let offset = 0;
  while (offset + 8 <= file.size) {
    const head = await bytes(file, offset, HEADER);
    let size = head.getUint32(0);
    const type = boxType(head, 4);
    let headerSize = 8;
    if (size === 1) { size = u64(head, 8); headerSize = 16; }
    if (size === 0) size = file.size - offset;
    if (size < headerSize) return 0;
    if (offset === 0 && type !== 'ftyp') return 0;
    if (type === 'moov') return mvhdSeconds(await bytes(file, offset + headerSize, size - headerSize));
    offset += size;
  }
  return 0;
}

function mvhdSeconds(moov) {
  let offset = 0;
  while (offset + 8 <= moov.byteLength) {
    const size = moov.getUint32(offset);
    if (size < 8) return 0;
    if (boxType(moov, offset + 4) === 'mvhd') {
      const body = offset + 8;
      const version = moov.getUint8(body);
      const timescale = moov.getUint32(body + (version === 1 ? 20 : 12));
      const duration = version === 1 ? u64(moov, body + 24) : moov.getUint32(body + 16);
      return timescale > 0 ? duration / timescale : 0;
    }
    offset += size;
  }
  return 0;
}
