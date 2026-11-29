// Synthetic audio builders for tests. Nothing here is a recording of a real person.

const ascii = (s: string) => new TextEncoder().encode(s);

export function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

export function oggPage(granule: bigint, data: Uint8Array, headerType = 0): Uint8Array {
  const segs: number[] = [];
  let n = data.length;
  while (n >= 255) {
    segs.push(255);
    n -= 255;
  }
  segs.push(n);
  const h = new Uint8Array(27 + segs.length);
  h.set(ascii("OggS"), 0);
  h[5] = headerType;
  new DataView(h.buffer).setBigInt64(6, granule, true);
  h[26] = segs.length;
  h.set(segs, 27);
  return concatBytes(h, data);
}

/** A minimal Ogg/Opus stream (OpusHead, OpusTags, audio pages) whose last granule gives `seconds`. */
export function opusOgg(seconds: number, preSkip = 312): Uint8Array {
  const head = new Uint8Array(19);
  head.set(ascii("OpusHead"), 0);
  head[8] = 1; // version
  head[9] = 1; // mono
  new DataView(head.buffer).setUint16(10, preSkip, true);
  new DataView(head.buffer).setUint32(12, 48000, true);
  const end = BigInt(Math.round(seconds * 48000) + preSkip);
  return concatBytes(oggPage(0n, head, 2), oggPage(0n, ascii("OpusTags\0\0\0\0\0\0\0\0")), oggPage(end / 2n, new Uint8Array(300).fill(7)), oggPage(end, new Uint8Array(40).fill(9), 4));
}

/** An ID3-tagged MP3 header followed by padding (what Bulbul returns with output_audio_codec=mp3). */
export const MP3_BYTES = concatBytes(ascii("ID3"), new Uint8Array([4, 0, 0, 0, 0, 0, 0]), new Uint8Array([0xff, 0xfb, 0x90, 0x64]), new Uint8Array(64));
