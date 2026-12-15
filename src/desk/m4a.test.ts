import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

import { codecName, decodeAlac, readM4a } from "./m4a.ts";
import { parseMp4 } from "./mp4.ts";

/*
 * The fixtures are 0.3 seconds each: a rising sine, a burst of full-scale
 * noise, a stretch of true silence, then a low tone under noise. That walks
 * the decoder through prediction, the escape to raw samples, and zero runs, and
 * at 4096 frames a packet the last packet is a partial one.
 *
 * They were made with ffmpeg from a WAV, e.g.
 *
 *   ffmpeg -f lavfi -i "aevalsrc=…:s=48000:d=0.3:c=stereo" -c:a pcm_s24le src.wav
 *   ffmpeg -i src.wav -c:a alac -sample_fmt s32p stereo-24bit-48k.m4a
 *
 * and the hashes below are of that WAV's samples as read by parseWav. Matching
 * them means the ALAC path hands the FLAC encoder exactly what a WAV export of
 * the same audio would have.
 */

const fixture = (name: string): ArrayBuffer => {
  const b = readFileSync(new URL(`./fixtures/${name}`, import.meta.url));
  return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;
};

const hash = (samples: Int32Array) =>
  createHash("sha256")
    .update(new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength))
    .digest("hex");

const STEREO_24 = "00e7edd529c982e73581a02a84c9e8cdf99617eefce770a50e69a58c1a69e9d4";
const MONO_16 = "6ecd3dc3f9f7b2e48e6144c4cfc33b45a48cf7a787bcebd4adf1bdae77a9461a";

test("24-bit stereo Apple Lossless decodes to exactly the source samples", () => {
  const audio = decodeAlac(fixture("stereo-24bit-48k.m4a"));
  assert.equal(audio.channels, 2);
  assert.equal(audio.bitsPerSample, 24);
  assert.equal(audio.sampleRate, 48000);
  assert.equal(audio.frames, 14400);
  assert.equal(audio.samples.length, 14400 * 2);
  assert.equal(hash(audio.samples), STEREO_24);
});

test("an encoder that stored raw samples throughout decodes the same", () => {
  const audio = decodeAlac(fixture("stereo-24bit-48k-verbatim.m4a"));
  assert.equal(audio.frames, 14400);
  assert.equal(hash(audio.samples), STEREO_24);
});

test("16-bit mono Apple Lossless decodes to exactly the source samples", () => {
  const audio = decodeAlac(fixture("mono-16bit-44k.m4a"));
  assert.equal(audio.channels, 1);
  assert.equal(audio.bitsPerSample, 16);
  assert.equal(audio.sampleRate, 44100);
  assert.equal(audio.frames, 13230);
  assert.equal(hash(audio.samples), MONO_16);
});

test("an AAC .m4a is recognised as AAC, not mistaken for a master", () => {
  const mp4 = parseMp4(fixture("mono-aac.m4a"));
  assert.equal(mp4.codec, "mp4a");
  assert.equal(mp4.objectType, 0x40);
  assert.throws(() => decodeAlac(fixture("mono-aac.m4a")), /isn't Apple Lossless/);
});

test("a file cut short says so rather than returning noise", () => {
  const whole = new Uint8Array(fixture("stereo-24bit-48k.m4a"));
  // ffmpeg writes the index (moov) last, so dropping the tail removes it.
  const cut = whole.slice(0, Math.floor(whole.length * 0.6)).buffer;
  assert.throws(() => decodeAlac(cut));
});

test("a WAV handed to the M4A reader is refused plainly", () => {
  const wav = new TextEncoder().encode("RIFF\0\0\0\0WAVEfmt ").buffer as ArrayBuffer;
  assert.throws(() => decodeAlac(wav), /doesn't look like an M4A/);
});

/*
 * Everything that isn't Apple Lossless goes to the browser's decoder. Node has
 * no Web Audio, so these stand one in: it ignores the bytes and hands back
 * floats made from known integers the way Chrome makes them, which for 16-bit
 * is 1/32768 below zero and 1/32767 above it.
 */
function fakeBrowser(ints: Int16Array, sampleRate: number, positive: number) {
  const floats = Float32Array.from(ints, (v) => (v > 0 ? v / positive : v / 32768));
  (globalThis as Record<string, unknown>).OfflineAudioContext = class {
    async decodeAudioData() {
      return {
        sampleRate,
        numberOfChannels: 1,
        length: floats.length,
        getChannelData: () => floats,
      };
    }
  };
  return () => delete (globalThis as Record<string, unknown>).OfflineAudioContext;
}

function ramp(): Int16Array {
  // Every 16-bit value from the bottom to the top, in steps that land on both ends.
  const out = new Int16Array(65536 / 4 + 1);
  for (let i = 0; i < out.length; i++) out[i] = Math.min(32767, -32768 + i * 4);
  return out;
}

test("each codec an M4A can hold is named in words", () => {
  assert.equal(codecName({ codec: "alac" }), "Apple Lossless");
  assert.equal(codecName({ codec: "mp4a", objectType: 0x40 }), "AAC");
  assert.equal(codecName({ codec: "mp4a", objectType: 0x6b }), "MP3");
  assert.equal(codecName({ codec: "fLaC" }), "FLAC");
  assert.equal(codecName({ codec: "Opus" }), "Opus");
  assert.equal(codecName({ codec: "zzzz" }), '"zzzz"');
});

test("FLAC in an M4A reads its real bit depth and comes back exact through the browser", async () => {
  const mp4 = parseMp4(fixture("mono-flac-16bit-44k.m4a"));
  assert.equal(mp4.codec, "fLaC");
  assert.equal(mp4.sampleSize, 16);

  const ints = ramp();
  for (const positive of [32768, 32767]) {
    const restore = fakeBrowser(ints, 44100, positive);
    try {
      const audio = await readM4a(fixture("mono-flac-16bit-44k.m4a"));
      assert.equal(audio.lossless, true);
      assert.equal(audio.format, "FLAC");
      assert.equal(audio.bitsPerSample, 16);
      assert.deepEqual(Array.from(audio.samples), Array.from(ints));
    } finally {
      restore();
    }
  }
});

test("FLAC the browser resampled is not called lossless", async () => {
  const restore = fakeBrowser(ramp(), 48000, 32767);
  try {
    const audio = await readM4a(fixture("mono-flac-16bit-44k.m4a"));
    assert.equal(audio.lossless, false);
  } finally {
    restore();
  }
});

test("Opus in an M4A is decoded by the browser and marked lossy", async () => {
  assert.equal(parseMp4(fixture("mono-opus.m4a")).codec, "Opus");
  const restore = fakeBrowser(ramp(), 48000, 32767);
  try {
    const audio = await readM4a(fixture("mono-opus.m4a"));
    assert.equal(audio.lossless, false);
    assert.equal(audio.format, "Opus");
  } finally {
    restore();
  }
});

test("an M4A the browser can't decode is refused by name", async () => {
  (globalThis as Record<string, unknown>).OfflineAudioContext = class {
    async decodeAudioData() {
      throw new Error("EncodingError");
    }
  };
  try {
    await assert.rejects(readM4a(fixture("mono-opus.m4a")), /holds Opus audio, and your browser couldn't decode it/);
  } finally {
    delete (globalThis as Record<string, unknown>).OfflineAudioContext;
  }
});
