import { AlacDecoder, AlacError } from "./alac.ts";
import { Mp4Error, parseMp4, type Mp4Audio } from "./mp4.ts";
import type { PcmAudio } from "./pcm";

/**
 * Reading an .m4a master.
 *
 * Apple Lossless is decoded here, exactly, and becomes the same integers a WAV
 * of the same mix would have held. AAC is the other thing an .m4a can be; it
 * is already lossy, so there is nothing exact left to preserve, and the
 * browser's own decoder is the right tool for it. The caller is told which one
 * it got, because a FLAC made from AAC is only as good as the AAC.
 */

export class M4aError extends Error {}

export type M4aAudio = PcmAudio & { lossless: boolean };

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

/**
 * Decode AAC (or anything else in an MP4 the browser can play) through Web
 * Audio, at the file's own sample rate so nothing is resampled on the way.
 * Brought to 16-bit integers: AAC has no more resolution than that to give.
 */
async function decodeInBrowser(buffer: ArrayBuffer, sampleRate: number): Promise<PcmAudio> {
  const rate = sampleRate >= 8000 && sampleRate <= 192000 ? sampleRate : 48000;
  const context = new OfflineAudioContext(2, 1, rate);
  let decoded: AudioBuffer;
  try {
    decoded = await context.decodeAudioData(buffer.slice(0));
  } catch {
    throw new M4aError("Your browser couldn't decode that M4A.");
  }

  const channels = Math.min(decoded.numberOfChannels, 2);
  const frames = decoded.length;
  const samples = new Int32Array(frames * channels);
  for (let c = 0; c < channels; c++) {
    const data = decoded.getChannelData(c);
    for (let f = 0; f < frames; f++) {
      const v = Math.max(-1, Math.min(1, data[f]));
      samples[f * channels + c] = Math.round(v * 32767);
    }
  }
  return {
    sampleRate: decoded.sampleRate,
    channels,
    bitsPerSample: 16,
    samples,
    frames,
    seconds: frames / decoded.sampleRate,
  };
}

/** Read any .m4a: exactly if it is Apple Lossless, through the browser if it is AAC. */
export async function readM4a(buffer: ArrayBuffer, onProgress?: M4aProgress): Promise<M4aAudio> {
  const mp4 = open(buffer);

  if (mp4.codec === "alac") {
    const steps = alacSteps(mp4);
    for (;;) {
      const step = steps.next();
      if (step.done) return { ...step.value, lossless: true };
      onProgress?.({ stage: "Decoding Apple Lossless", ratio: step.value });
      await new Promise((r) => setTimeout(r, 0));
    }
  }

  if (mp4.codec === "mp4a") {
    if (mp4.channels > 2) {
      throw new M4aError(`${mp4.channels} channels is more than this player handles.`);
    }
    onProgress?.({ stage: "Decoding AAC", ratio: 0 });
    return { ...(await decodeInBrowser(buffer, mp4.timescale || mp4.sampleRate)), lossless: false };
  }

  if (mp4.codec === "enca" || mp4.codec === "drms") {
    throw new M4aError("That M4A is copy-protected, so I can't read it.");
  }
  throw new M4aError("That M4A holds audio I can't read. Apple Lossless or AAC will work.");
}
