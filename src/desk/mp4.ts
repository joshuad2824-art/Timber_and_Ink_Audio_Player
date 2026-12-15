/**
 * Just enough of an MP4 reader to get the audio out of an .m4a.
 *
 * An .m4a is an MP4 container, and the same extension is used for two very
 * different things inside it: Apple Lossless (ALAC), which is a master, and
 * AAC, which is already lossy. This reads the box tree, finds the first sound
 * track, and hands back which codec it holds, its setup bytes, and where each
 * compressed packet sits in the file. Decoding is someone else's job.
 *
 * Boxes are walked rather than assumed, for the same reason the WAV reader
 * walks chunks: files from Logic, Music, ffmpeg and a phone's voice recorder
 * all order and pad them differently.
 */

export class Mp4Error extends Error {}

export type Mp4Audio = {
  /** The sample entry's four-character code: "alac" or "mp4a" in practice. */
  codec: string;
  /** For mp4a, the MPEG-4 object type from the esds box (0x40 is AAC). */
  objectType?: number;
  /** For alac, the 24-byte ALACSpecificConfig ("magic cookie"). */
  cookie?: Uint8Array;
  channels: number;
  sampleRate: number;
  /** The sample entry's bits per sample; meaningful for PCM-like codecs only. */
  sampleSize: number;
  /** The media header's clock, which for audio is nearly always the sample rate. */
  timescale: number;
  /** In timescale units. */
  duration: number;
  /** Each compressed packet, as a view into the original buffer. */
  packets: Uint8Array[];
};

type Box = { type: string; start: number; body: number; end: number };

const fourcc = (bytes: Uint8Array, at: number) =>
  String.fromCharCode(bytes[at], bytes[at + 1], bytes[at + 2], bytes[at + 3]);

/** The boxes directly inside [from, to). */
function boxes(view: DataView, bytes: Uint8Array, from: number, to: number): Box[] {
  const out: Box[] = [];
  let at = from;
  while (at + 8 <= to) {
    let size = view.getUint32(at);
    const type = fourcc(bytes, at + 4);
    let body = at + 8;
    if (size === 1) {
      // A 64-bit size follows the type. Anything that needs the high word is
      // larger than a browser tab will hold, so it is refused rather than
      // silently wrapped.
      if (at + 16 > to) break;
      const high = view.getUint32(at + 8);
      if (high !== 0) throw new Mp4Error("That file is too large to read here.");
      size = view.getUint32(at + 12);
      body = at + 16;
    } else if (size === 0) {
      size = to - at; // runs to the end of its parent
    }
    if (size < body - at || at + size > to) {
      // A truncated last box (a download cut short, say). Keep what is whole.
      break;
    }
    out.push({ type, start: at, body, end: at + size });
    at += size;
  }
  return out;
}

function child(view: DataView, bytes: Uint8Array, parent: Box, type: string): Box | undefined {
  return boxes(view, bytes, parent.body, parent.end).find((b) => b.type === type);
}

/** Follow a path of box types down from a parent, e.g. ["mdia", "minf", "stbl"]. */
function path(view: DataView, bytes: Uint8Array, from: Box, types: string[]): Box | undefined {
  let at: Box | undefined = from;
  for (const t of types) {
    if (!at) return undefined;
    at = child(view, bytes, at, t);
  }
  return at;
}

/** Look for a box of this type anywhere beneath [from, to), depth first. */
function find(
  view: DataView,
  bytes: Uint8Array,
  from: number,
  to: number,
  type: string,
  minSize: number,
  depth = 0,
): Box | undefined {
  if (depth > 4) return undefined;
  for (const b of boxes(view, bytes, from, to)) {
    if (b.type === type && b.end - b.body >= minSize) return b;
    if (b.end - b.body >= 8) {
      const inner = find(view, bytes, b.body, b.end, type, minSize, depth + 1);
      if (inner) return inner;
    }
  }
  return undefined;
}

/** The MPEG-4 object type inside an esds box, which says AAC from MP3 from others. */
function objectTypeFromEsds(bytes: Uint8Array, box: Box): number | undefined {
  // Descriptors: tag, a size in 1–4 bytes of seven bits each, then the body.
  let at = box.body + 4; // version and flags
  const readSize = () => {
    let size = 0;
    for (let i = 0; i < 4; i++) {
      const b = bytes[at++];
      size = (size << 7) | (b & 0x7f);
      if (!(b & 0x80)) break;
    }
    return size;
  };
  if (bytes[at++] !== 0x03) return undefined; // ES_Descriptor
  readSize();
  at += 2; // ES_ID
  const flags = bytes[at++];
  if (flags & 0x80) at += 2; // streamDependenceFlag
  if (flags & 0x40) at += 1 + bytes[at]; // URL_Flag
  if (flags & 0x20) at += 2; // OCRstreamFlag
  if (bytes[at++] !== 0x04) return undefined; // DecoderConfigDescriptor
  readSize();
  return bytes[at];
}

/** Read an .m4a (or any MP4) and describe its first sound track. */
export function parseMp4(buffer: ArrayBuffer): Mp4Audio {
  const bytes = new Uint8Array(buffer);
  const view = new DataView(buffer);

  // Apple and ffmpeg both lead with ftyp; older QuickTime files can open on
  // any of the others.
  if (bytes.length < 16 || !["ftyp", "moov", "wide", "free", "skip", "mdat"].includes(fourcc(bytes, 4))) {
    throw new Mp4Error("That doesn't look like an M4A file.");
  }

  const top = boxes(view, bytes, 0, bytes.length);
  const moov = top.find((b) => b.type === "moov");
  if (!moov) throw new Mp4Error("That M4A has no index, so I can't find its audio.");

  const traks = boxes(view, bytes, moov.body, moov.end).filter((b) => b.type === "trak");
  const trak = traks.find((t) => {
    const hdlr = path(view, bytes, t, ["mdia", "hdlr"]);
    return hdlr && fourcc(bytes, hdlr.body + 8) === "soun";
  });
  if (!trak) throw new Mp4Error("That M4A has no audio in it.");

  const mdhd = path(view, bytes, trak, ["mdia", "mdhd"]);
  const stbl = path(view, bytes, trak, ["mdia", "minf", "stbl"]);
  if (!mdhd || !stbl) throw new Mp4Error("That M4A's audio track is incomplete.");

  let timescale: number;
  let duration: number;
  if (bytes[mdhd.body] === 1) {
    timescale = view.getUint32(mdhd.body + 20);
    duration = view.getUint32(mdhd.body + 24) * 2 ** 32 + view.getUint32(mdhd.body + 28);
  } else {
    timescale = view.getUint32(mdhd.body + 12);
    duration = view.getUint32(mdhd.body + 16);
  }

  // The sample description: one entry is all an audio file ever has.
  const stsd = child(view, bytes, stbl, "stsd");
  if (!stsd) throw new Mp4Error("That M4A doesn't say what its audio is.");
  const entry = boxes(view, bytes, stsd.body + 8, stsd.end)[0];
  if (!entry) throw new Mp4Error("That M4A doesn't say what its audio is.");

  // AudioSampleEntry: 6 reserved, data reference, then a QuickTime-style
  // version that decides how much more header comes before the child boxes.
  const version = view.getUint16(entry.body + 8);
  const channels = view.getUint16(entry.body + 16);
  const sampleSize = view.getUint16(entry.body + 18);
  const sampleRate = view.getUint32(entry.body + 24) >>> 16;
  const childrenAt = entry.body + 28 + (version === 1 ? 16 : version === 2 ? 36 : 0);

  const audio: Mp4Audio = {
    codec: entry.type,
    channels,
    sampleRate,
    sampleSize,
    timescale,
    duration,
    packets: [],
  };

  if (entry.type === "alac") {
    // The cookie lives in a child box also called "alac" — directly, or inside
    // a QuickTime "wave" box. Full box: four bytes of version and flags first.
    const box = find(view, bytes, childrenAt, entry.end, "alac", 28);
    if (!box) throw new Mp4Error("That Apple Lossless file is missing its setup.");
    audio.cookie = bytes.subarray(box.body + 4, box.body + 28);
  } else if (entry.type === "fLaC") {
    // The sample entry's bit depth is often left at 16 whatever the audio is.
    // FLAC's own STREAMINFO, inside dfLa, is the one to believe.
    const dfla = find(view, bytes, childrenAt, entry.end, "dfLa", 4 + 4 + 34);
    if (dfla) {
      const info = dfla.body + 8; // version and flags, then a block header
      audio.sampleSize = (((bytes[info + 12] & 1) << 4) | (bytes[info + 13] >> 4)) + 1;
    }
  } else if (entry.type === "mp4a") {
    const esds = find(view, bytes, childrenAt, entry.end, "esds", 8);
    if (esds) audio.objectType = objectTypeFromEsds(bytes, esds);
  }

  // Where every packet is: sizes from stsz, chunk offsets from stco or co64,
  // and stsc to say how many packets sit in each chunk.
  const stsz = child(view, bytes, stbl, "stsz");
  const stsc = child(view, bytes, stbl, "stsc");
  const stco = child(view, bytes, stbl, "stco") ?? child(view, bytes, stbl, "co64");
  if (!stsz || !stsc || !stco) {
    throw new Mp4Error("That M4A's index is incomplete.");
  }

  const fixedSize = view.getUint32(stsz.body + 4);
  const count = view.getUint32(stsz.body + 8);
  const sizeOf = (i: number) => (fixedSize !== 0 ? fixedSize : view.getUint32(stsz.body + 12 + i * 4));

  const chunkCount = view.getUint32(stco.body + 4);
  const wide = stco.type === "co64";
  const chunkOffset = (i: number) =>
    wide
      ? view.getUint32(stco.body + 8 + i * 8) * 2 ** 32 + view.getUint32(stco.body + 12 + i * 8)
      : view.getUint32(stco.body + 8 + i * 4);

  const runs = view.getUint32(stsc.body + 4);
  const run = (i: number) => ({
    firstChunk: view.getUint32(stsc.body + 8 + i * 12) - 1,
    perChunk: view.getUint32(stsc.body + 12 + i * 12),
  });

  let sample = 0;
  for (let r = 0; r < runs && sample < count; r++) {
    const { firstChunk, perChunk } = run(r);
    const lastChunk = r + 1 < runs ? run(r + 1).firstChunk : chunkCount;
    for (let c = firstChunk; c < lastChunk && sample < count; c++) {
      let at = chunkOffset(c);
      for (let s = 0; s < perChunk && sample < count; s++, sample++) {
        const size = sizeOf(sample);
        if (at + size > bytes.length) {
          throw new Mp4Error("That M4A is cut short. Try exporting it again.");
        }
        audio.packets.push(bytes.subarray(at, at + size));
        at += size;
      }
    }
  }

  if (audio.packets.length === 0) throw new Mp4Error("That M4A has no audio in it.");
  return audio;
}
