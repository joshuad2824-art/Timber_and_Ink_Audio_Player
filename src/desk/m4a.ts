import { AlacDecoder, AlacError } from "./alac.ts";
import { Mp4Error, parseMp4, type Mp4Audio } from "./mp4.ts";
import type { PcmAudio } from "./pcm";

/**
 * Reading an .m4a master.
 *
 * Apple Lossless is decoded here, exactly, and becomes the same integers a WAV
 * of the same mix would have held. An .m4a can hold much else besides: AAC
 * most often, but converters also put FLAC, Opus or MP3 in one. All of those go
 * to the browser's own decoder, and FLAC is brought back to its exact integers
 * on the way out. The caller is told what the file held and whether the result
 * is lossless, because a FLAC made from AAC is only as good as the AAC.
 */

export class M4aError extends Error {}

export type M4aAudio = PcmAudio & {
  lossless: boolean;
  /** What the file held, e.g. "Apple Lossless" or "AAC", for the desk to say. */
  format: string;
};

export type M4aProgress = (p: { stage: string; ratio: number }) => void;

function open(buffer: ArrayBuffer) {
  try {
    return parseMp4(buffer);
  } catch (e) {
    if (e instanceof Mp4Error) throw new M4aError(e.message);
    throw e;
  }
}

/**
 * Decode an Apple Lossless track to integers at its own bit depth.
 *
 * A generator so the same loop can run straight through (in tests) or hand the
 * tab back every so often (on the desk, where a long 24-bit track is a few
 * seconds of work and the progress bar should move while it happens).
 */
function* alacSteps(mp4: Mp4Audio): Generator<number, PcmAudio> {
  if (mp4.codec !== "alac" || !mp4.cookie) {
    throw new M4aError("That M4A isn't Apple Lossless.");
  }

  try {
    const decoder = new AlacDecoder(mp4.cookie);
    const { channels, bitDepth, frameLength } = decoder.config;
    const sampleRate = decoder.config.sampleRate || mp4.sampleRate;

    const samples = new Int32Array(mp4.packets.length * frameLength * channels);
    let frames = 0;
    for (let i = 0; i < mp4.packets.length; i++) {
      frames += decoder.decode(mp4.packets[i], samples, frames);
      if (i % 256 === 255) yield (i + 1) / mp4.packets.length;
    }

    // The container's duration is the authority on length when it is in
    // samples, which for ALAC it always is in practice.
    if (mp4.timescale === sampleRate && mp4.duration > 0 && mp4.duration < frames) {
      frames = mp4.duration;
    }

    return {
      sampleRate,
      channels,
      bitsPerSample: bitDepth,
      samples: samples.subarray(0, frames * channels),
      frames,
      seconds: frames / sampleRate,
    };
  } catch (e) {
    if (e instanceof AlacError) throw new M4aError(e.message);
    throw e;
  }
}

/** Decode an Apple Lossless .m4a in one go. */
export function decodeAlac(buffer: ArrayBuffer): PcmAudio {
  const steps = alacSteps(open(buffer));
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
  }
}

/** What an M4A holds, in words the owner would recognise. */
export function codecName(mp4: Pick<Mp4Audio, "codec" | "objectType">): string {
  switch (mp4.codec) {
    case "alac":
      return "Apple Lossless";
    case "mp4a":
      return mp4.objectType === 0x69 || mp4.objectType === 0x6b ? "MP3" : "AAC";
    case "fLaC":
      return "FLAC";
    case "Opus":
      return "Opus";
    case "ac-3":
      return "Dolby Digital";
    case "ec-3":
      return "Dolby Digital Plus";
    default:
      return `"${mp4.codec.replace(/[^\x20-\x7e]/g, "?")}"`;
  }
}

/**
 * Decode anything that isn't Apple Lossless through Web Audio, at the file's
 * own sample rate so nothing is resampled on the way.
 *
 * A lossy codec (AAC, Opus, MP3) is brought to 16-bit integers: there is no
 * more resolution than that to give. FLAC in an MP4 is lossless, and the
 * browser hands it back as each integer divided by a power of two, which a
 * 32-bit float holds exactly; multiplying back at the file's own bit depth
 * recovers the integers, so that one stays lossless, provided the browser did
 * not resample it.
 */
async function decodeInBrowser(
  buffer: ArrayBuffer,
  mp4: Mp4Audio,
): Promise<{ audio: PcmAudio; lossless: boolean }> {
  const fileRate = mp4.timescale || mp4.sampleRate;
  const rate = fileRate >= 8000 && fileRate <= 192000 ? fileRate : 48000;
  const context = new OfflineAudioContext(2, 1, rate);
  let decoded: AudioBuffer;
  try {
    decoded = await context.decodeAudioData(buffer.slice(0));
  } catch {
    throw new M4aError(
      `That M4A holds ${codecName(mp4)} audio, and your browser couldn't decode it. ` +
        "Apple Lossless, AAC or a WAV will work.",
    );
  }

  const wantExact =
    mp4.codec === "fLaC" &&
    decoded.sampleRate === fileRate &&
    [16, 20, 24].includes(mp4.sampleSize);
  const bits = wantExact ? mp4.sampleSize : 16;
  const channels = Math.min(decoded.numberOfChannels, 2);
  const frames = decoded.length;
  const data = Array.from({ length: channels }, (_, c) => decoded.getChannelData(c));

  const { samples, exact } = wantExact
    ? toIntegers(data, frames, bits)
    : { samples: quantize(data, frames, 16), exact: false };

  return {
    audio: {
      sampleRate: decoded.sampleRate,
      channels,
      bitsPerSample: bits,
      samples,
      frames,
      seconds: frames / decoded.sampleRate,
    },
    lossless: exact,
  };
}

/** Round floats to integers at a bit depth: the plain conversion, for lossy sources. */
function quantize(data: Float32Array[], frames: number, bits: number): Int32Array {
  const scale = 2 ** (bits - 1);
  const max = scale - 1;
  const channels = data.length;
  const out = new Int32Array(frames * channels);
  for (let c = 0; c < channels; c++) {
    const d = data[c];
    for (let f = 0; f < frames; f++) {
      const v = Math.round(d[f] * scale);
      out[f * channels + c] = v > max ? max : v < -scale ? -scale : v;
    }
  }
  return out;
}

/**
 * Recover the integers a lossless decode started from.
 *
 * Browsers do not agree on how they turn integers into floats. Chrome divides
 * a 16-bit sample by 32768 when it is negative but by 32767 when it is
 * positive, and a 24-bit one by 2^23 either way. So both mappings are tried,
 * and one is accepted only if every sample lands on a whole number under it.
 * If neither does, the samples are still returned, rounded, and the result is
 * not called lossless.
 */
function toIntegers(
  data: Float32Array[],
  frames: number,
  bits: number,
): { samples: Int32Array; exact: boolean } {
  const scale = 2 ** (bits - 1);
  const channels = data.length;
  const TOLERANCE = 0.01;

  for (const positive of [scale, scale - 1]) {
    const out = new Int32Array(frames * channels);
    let whole = true;
    for (let c = 0; c < channels && whole; c++) {
      const d = data[c];
      for (let f = 0; f < frames; f++) {
        const x = d[f] * (d[f] > 0 ? positive : scale);
        const v = Math.round(x);
        if (Math.abs(x - v) > TOLERANCE || v >= scale || v < -scale) {
          whole = false;
          break;
        }
        out[f * channels + c] = v;
      }
    }
    if (whole) return { samples: out, exact: true };
  }
  return { samples: quantize(data, frames, bits), exact: false };
}

/**
 * Read any .m4a. Apple Lossless is decoded here, exactly. Anything else is
 * offered to the browser, which knows AAC everywhere and FLAC, Opus and others
 * in most places; only if it can't is the file refused, by name.
 */
export async function readM4a(buffer: ArrayBuffer, onProgress?: M4aProgress): Promise<M4aAudio> {
  const mp4 = open(buffer);
  const format = codecName(mp4);

  if (mp4.codec === "enca" || mp4.codec === "drms") {
    throw new M4aError("That M4A is copy-protected, so I can't read it.");
  }
  if (mp4.channels > 2) {
    throw new M4aError(`${mp4.channels} channels is more than this player handles.`);
  }

  if (mp4.codec === "alac") {
    const steps = alacSteps(mp4);
    for (;;) {
      const step = steps.next();
      if (step.done) return { ...step.value, lossless: true, format };
      onProgress?.({ stage: "Decoding Apple Lossless", ratio: step.value });
      await new Promise((r) => setTimeout(r, 0));
    }
  }

  onProgress?.({ stage: `Decoding ${format}`, ratio: 0 });
  const { audio, lossless } = await decodeInBrowser(buffer, mp4);
  return { ...audio, lossless, format };
}
