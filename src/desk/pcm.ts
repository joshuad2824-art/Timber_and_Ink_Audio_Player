/**
 * The one shape every master is brought to before it is encoded, whatever it
 * arrived as: signed integers at the file's own bit depth, interleaved.
 *
 * A WAV is read into this directly, and so is an Apple Lossless M4A. Both
 * paths are exact, so the FLAC made from either holds the samples that were in
 * the file and nothing else.
 */
export type PcmAudio = {
  sampleRate: number;
  channels: number;
  bitsPerSample: number;
  /** Interleaved samples as signed integers, at the file's own bit depth. */
  samples: Int32Array;
  /** Frames, i.e. samples per channel. */
  frames: number;
  seconds: number;
};

/** Down-convert to 16-bit for the MP3 encoder, which is lossy regardless. */
export function toInt16Channels(audio: PcmAudio): Int16Array[] {
  const shift = audio.bitsPerSample - 16;
  const out: Int16Array[] = [];
  for (let c = 0; c < audio.channels; c++) {
    const channel = new Int16Array(audio.frames);
    for (let f = 0; f < audio.frames; f++) {
      const v = audio.samples[f * audio.channels + c];
      channel[f] = shift > 0 ? v >> shift : shift < 0 ? v << -shift : v;
    }
    out.push(channel);
  }
  return out;
}
