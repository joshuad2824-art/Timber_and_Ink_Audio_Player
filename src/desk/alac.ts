/**
 * An Apple Lossless (ALAC) decoder.
 *
 * Written here rather than handed to the browser for the same reason the WAV
 * reader parses its own file: Web Audio's decodeAudioData can resample, and it
 * returns floats, so "lossless" would depend on a round trip through a format
 * the master was never in. This returns the integers that were encoded, bit
 * for bit, which is what lets the FLAC made from them be a true copy.
 *
 * It follows Apple's open-source reference decoder (ALACDecoder.cpp,
 * ag_dec.c, dp_dec.c and matrix_dec.c, Apache 2.0): adaptive Golomb-Rice
 * residuals, an adaptive linear predictor per channel, and mid/side style
 * unmixing for stereo. Mono and stereo only, which is all the WAV path takes
 * too.
 */

export class AlacError extends Error {}

export type AlacConfig = {
  frameLength: number;
  bitDepth: number;
  pb: number;
  mb: number;
  kb: number;
  channels: number;
  maxRun: number;
  sampleRate: number;
};

/** Read the 24-byte ALACSpecificConfig ("magic cookie"). Big-endian throughout. */
export function parseCookie(cookie: Uint8Array): AlacConfig {
  if (cookie.length < 24) throw new AlacError("That Apple Lossless setup is too short.");
  const view = new DataView(cookie.buffer, cookie.byteOffset, cookie.byteLength);
  const config: AlacConfig = {
    frameLength: view.getUint32(0),
    // byte 4 is compatibleVersion, always 0
    bitDepth: cookie[5],
    pb: cookie[6],
    mb: cookie[7],
    kb: cookie[8],
    channels: cookie[9],
    maxRun: view.getUint16(10),
    // 12: maxFrameBytes, 16: avgBitRate
    sampleRate: view.getUint32(20),
  };
  if (cookie[4] !== 0) throw new AlacError("That Apple Lossless file uses a version I can't read.");
  if (![16, 20, 24, 32].includes(config.bitDepth)) {
    throw new AlacError(`${config.bitDepth}-bit Apple Lossless isn't something I can read.`);
  }
  if (config.channels < 1 || config.channels > 2) {
    throw new AlacError(`${config.channels} channels is more than this player handles.`);
  }
  if (config.frameLength < 1 || config.frameLength > 1 << 16) {
    throw new AlacError("That Apple Lossless file has an unusual frame size I can't read.");
  }
  return config;
}

/* ---------------------------------------------------------------- bits -- */

/** A big-endian bit reader over one packet. Reads past the end yield zeros. */
class Bits {
  pos = 0;
  private readonly bytes: Uint8Array;
  constructor(bytes: Uint8Array) {
    this.bytes = bytes;
  }

  private byte(i: number): number {
    return i < this.bytes.length ? this.bytes[i] : 0;
  }

  /** The 32 bits starting at `pos`, without moving. */
  peek32(pos = this.pos): number {
    const i = pos >>> 3;
    const sh = pos & 7;
    const hi =
      ((this.byte(i) << 24) | (this.byte(i + 1) << 16) | (this.byte(i + 2) << 8) | this.byte(i + 3)) >>> 0;
    if (sh === 0) return hi;
    return ((hi << sh) | (this.byte(i + 4) >>> (8 - sh))) >>> 0;
  }

  /** Read n bits (1–32) as an unsigned number. */
  read(n: number): number {
    const v = this.peek32() >>> (32 - n);
    this.pos += n;
    return n === 32 ? v : v & (2 ** n - 1);
  }

  skip(n: number) {
    this.pos += n;
  }

  align() {
    this.pos = (this.pos + 7) & ~7;
  }

  get overrun(): boolean {
    return this.pos > this.bytes.length * 8;
  }
}

const signExtend = (v: number, bits: number) => (bits >= 32 ? v | 0 : (v << (32 - bits)) >> (32 - bits));

/* ---------------------------------------- adaptive Golomb (ag_dec.c) -- */

const QBSHIFT = 9;
const QB = 1 << QBSHIFT;
const MMULSHIFT = 2;
const MDENSHIFT = QBSHIFT - MMULSHIFT - 1;
const MOFF = 1 << (MDENSHIFT - 2);
const BITOFF = 24;
const MAX_PREFIX = 9;
const N_MAX_MEAN_CLAMP = 0xffff;
const N_MEAN_CLAMP_VAL = 0xffff;

/** One Golomb-Rice-ish value, as dyn_get_32bit (and dyn_get, with maxBits 16). */
function dynGet(bits: Bits, m: number, k: number, maxBits: number): number {
  const window = bits.peek32();
  // Count the leading ones: the unary prefix.
  const prefix = Math.clz32(~window >>> 0);
  if (prefix >= MAX_PREFIX) {
    // Escape: the value is written out in full after nine ones.
    bits.skip(MAX_PREFIX);
    return bits.read(maxBits);
  }
  bits.skip(prefix + 1);
  if (k === 1) return prefix;
  const v = (window << (prefix + 1)) >>> (32 - k);
  let result = prefix * m;
  if (v >= 2) {
    result += v - 1;
    bits.skip(k);
  } else {
    bits.skip(k - 1);
  }
  return result;
}

/** dyn_decomp: decode `count` prediction residuals into `out`. */
function dynDecomp(
  bits: Bits,
  out: Int32Array,
  count: number,
  maxSize: number,
  mb0: number,
  pb: number,
  kb: number,
): void {
  const wb = (1 << kb) - 1;
  let mb = mb0 >>> 0;
  let zmode = 0;
  let c = 0;

  while (c < count) {
    let k = 31 - Math.clz32((mb >>> QBSHIFT) + 3);
    if (k > kb) k = kb;
    const m = (1 << k) - 1;
    const n = dynGet(bits, m, k, maxSize) >>> 0;

    // The least significant bit is the sign.
    const nd = n + zmode;
    out[c++] = nd & 1 ? -((nd + 1) >>> 1) : (nd + 1) >>> 1;

    mb = (Math.imul(pb, nd) + mb - (Math.imul(pb, mb) >>> QBSHIFT)) >>> 0;
    if (n > N_MAX_MEAN_CLAMP) mb = N_MEAN_CLAMP_VAL;

    zmode = 0;
    if (((mb << MMULSHIFT) >>> 0) < QB && c < count) {
      // A run of zeros, coded as its own length.
      zmode = 1;
      const kz = Math.clz32(mb) - BITOFF + ((mb + MOFF) >> MDENSHIFT);
      const mz = ((1 << kz) - 1) & wb;
      const run = dynGet(bits, mz, kz, 16);
      if (c + run > count) throw new AlacError("That Apple Lossless file is damaged.");
      for (let j = 0; j < run; j++) out[c++] = 0;
      if (run >= 65535) zmode = 0;
      mb = 0;
    }
  }
}

/* --------------------------------------- dynamic predictor (dp_dec.c) -- */

const signOf = (i: number) => (i > 0 ? 1 : i < 0 ? -1 : 0);

/**
 * unpc_block: undo the adaptive linear prediction. `input` and `out` may be
 * the same array. Coefficients adapt as it goes, exactly as they did when
 * encoding, which is why they are 16-bit and wrap like the C original.
 */
function unpcBlock(
  input: Int32Array,
  out: Int32Array,
  num: number,
  coefs: Int16Array,
  active: number,
  chanBits: number,
  denShift: number,
): void {
  const chanShift = 32 - chanBits;
  const ext = (v: number) => (chanShift === 0 ? v | 0 : (v << chanShift) >> chanShift);

  out[0] = input[0];
  if (active === 0) {
    if (input !== out) out.set(input.subarray(1, num), 1);
    return;
  }
  if (active === 31) {
    let prev = out[0];
    for (let j = 1; j < num; j++) {
      prev = ext(input[j] + prev);
      out[j] = prev;
    }
    return;
  }

  for (let j = 1; j <= active && j < num; j++) out[j] = ext(input[j] + out[j - 1]);

  const lim = active + 1;
  const denHalf = denShift > 0 ? 1 << (denShift - 1) : 0;

  for (let j = lim; j < num; j++) {
    const top = out[j - lim];
    let sum = 0;
    for (let k = 0; k < active; k++) {
      sum = (sum + Math.imul(coefs[k], out[j - 1 - k] - top)) | 0;
    }

    let del = input[j];
    let del0 = del;
    const sg = signOf(del);
    del = (del + top + ((sum + denHalf) >> denShift)) | 0;
    out[j] = ext(del);

    if (sg > 0) {
      for (let k = active - 1; k >= 0; k--) {
        const dd = (top - out[j - 1 - k]) | 0;
        const sgn = signOf(dd);
        coefs[k] -= sgn;
        del0 = (del0 - Math.imul(active - k, Math.imul(sgn, dd) >> denShift)) | 0;
        if (del0 <= 0) break;
      }
    } else if (sg < 0) {
      for (let k = active - 1; k >= 0; k--) {
        const dd = (top - out[j - 1 - k]) | 0;
        const sgn = signOf(dd);
        coefs[k] += sgn;
        del0 = (del0 - Math.imul(active - k, Math.imul(-sgn, dd) >> denShift)) | 0;
        if (del0 >= 0) break;
      }
    }
  }
}

/* ---------------------------------------------------------- frames -- */

const ID_SCE = 0;
const ID_CPE = 1;
const ID_CCE = 2;
const ID_LFE = 3;
const ID_DSE = 4;
const ID_PCE = 5;
const ID_FIL = 6;
const ID_END = 7;

type Channel = { mode: number; denShift: number; pbFactor: number; coefs: Int16Array };

/** A decoder for one stream, holding its working buffers between packets. */
export class AlacDecoder {
  readonly config: AlacConfig;
  private readonly u: Int32Array;
  private readonly v: Int32Array;
  private readonly predictor: Int32Array;
  private readonly shift: Uint16Array;

  constructor(cookie: Uint8Array) {
    this.config = parseCookie(cookie);
    const n = this.config.frameLength;
    this.u = new Int32Array(n);
    this.v = new Int32Array(n);
    this.predictor = new Int32Array(n);
    this.shift = new Uint16Array(n * 2);
  }

  /**
   * Decode one packet into `out` (interleaved, at the stream's bit depth)
   * starting at frame `at`. Returns the number of frames written.
   */
  decode(packet: Uint8Array, out: Int32Array, at: number): number {
    const bits = new Bits(packet);
    const { channels } = this.config;
    let frames = -1;
    let channel = 0;

    for (;;) {
      const tag = bits.read(3);
      if (tag === ID_END) break;

      if (tag === ID_SCE || tag === ID_LFE || tag === ID_CPE) {
        const pair = tag === ID_CPE;
        if (channel + (pair ? 2 : 1) > channels) {
          throw new AlacError("That Apple Lossless file has more channels than it says.");
        }
        const n = pair ? this.pairElement(bits, out, at) : this.monoElement(bits, out, at);
        if (frames >= 0 && n !== frames) throw new AlacError("That Apple Lossless file is damaged.");
        frames = n;
        channel += pair ? 2 : 1;
      } else if (tag === ID_DSE) {
        bits.skip(4); // element instance tag
        const aligned = bits.read(1);
        let count = bits.read(8);
        if (count === 255) count += bits.read(8);
        if (aligned) bits.align();
        bits.skip(count * 8);
      } else if (tag === ID_FIL) {
        let count = bits.read(4);
        if (count === 15) count += bits.read(8) - 1;
        bits.skip(count * 8);
      } else if (tag === ID_CCE || tag === ID_PCE) {
        throw new AlacError("That Apple Lossless file uses a layout I can't read.");
      }

      if (bits.overrun) throw new AlacError("That Apple Lossless file is damaged.");
    }

    if (frames < 0 || channel !== channels) {
      throw new AlacError("That Apple Lossless file is damaged.");
    }
    return frames;
  }

  /** The shared element header. */
  private header(bits: Bits) {
    bits.skip(4); // element instance tag
    if (bits.read(12) !== 0) throw new AlacError("That Apple Lossless file is damaged.");
    const h = bits.read(4);
    const partial = h >> 3;
    const bytesShifted = (h >> 1) & 3;
    const escape = h & 1;
    if (bytesShifted === 3) throw new AlacError("That Apple Lossless file is damaged.");
    let frames = this.config.frameLength;
    if (partial) frames = bits.read(32);
    if (frames < 1 || frames > this.config.frameLength) {
      throw new AlacError("That Apple Lossless file is damaged.");
    }
    return { frames, bytesShifted, escape };
  }

  private channelHeader(bits: Bits): Channel {
    let h = bits.read(8);
    const mode = h >> 4;
    const denShift = h & 15;
    h = bits.read(8);
    const pbFactor = h >> 5;
    const order = h & 31;
    const coefs = new Int16Array(order);
    for (let i = 0; i < order; i++) coefs[i] = bits.read(16);
    return { mode, denShift, pbFactor, coefs };
  }

  private residuals(bits: Bits, ch: Channel, dest: Int32Array, frames: number, chanBits: number) {
    const { mb, pb, kb } = this.config;
    dynDecomp(bits, this.predictor, frames, chanBits, mb, (pb * ch.pbFactor) >> 2, kb);
    if (ch.mode === 0) {
      unpcBlock(this.predictor, dest, frames, ch.coefs, ch.coefs.length, chanBits, ch.denShift);
    } else {
      // A first-order pass in place, then the usual predictor over it.
      unpcBlock(this.predictor, this.predictor, frames, new Int16Array(0), 31, chanBits, 0);
      unpcBlock(this.predictor, dest, frames, ch.coefs, ch.coefs.length, chanBits, ch.denShift);
    }
  }

  /** Read uncompressed samples, which an encoder falls back to when prediction doesn't pay. */
  private verbatim(bits: Bits, dest: Int32Array, i: number, chanBits: number) {
    if (chanBits <= 16) {
      dest[i] = signExtend(bits.read(chanBits), chanBits);
    } else {
      const extra = chanBits - 16;
      const hi = (bits.read(16) << 16) >> (32 - chanBits);
      dest[i] = hi | bits.read(extra);
    }
  }

  private monoElement(bits: Bits, out: Int32Array, at: number): number {
    const { bitDepth } = this.config;
    let { frames, bytesShifted, escape } = this.header(bits);
    const u = this.u;
    let shiftAt = -1;

    if (!escape) {
      bits.skip(16); // mixBits and mixRes, unused for one channel
      const ch = this.channelHeader(bits);
      const chanBits = bitDepth - bytesShifted * 8;
      if (bytesShifted) {
        shiftAt = bits.pos;
        bits.skip(bytesShifted * 8 * frames);
      }
      this.residuals(bits, ch, u, frames, chanBits);
    } else {
      for (let i = 0; i < frames; i++) this.verbatim(bits, u, i, bitDepth);
      bytesShifted = 0;
    }

    const shift = bytesShifted * 8;
    if (shift) {
      const end = bits.pos;
      bits.pos = shiftAt;
      for (let i = 0; i < frames; i++) this.shift[i] = bits.read(shift);
      bits.pos = end;
    }

    const stride = this.config.channels;
    for (let i = 0; i < frames; i++) {
      out[(at + i) * stride] = shift ? (u[i] << shift) | this.shift[i] : u[i];
    }
    return frames;
  }

  private pairElement(bits: Bits, out: Int32Array, at: number): number {
    const { bitDepth } = this.config;
    let { frames, bytesShifted, escape } = this.header(bits);
    const u = this.u;
    const v = this.v;
    let mixBits = 0;
    let mixRes = 0;
    let shiftAt = -1;

    if (!escape) {
      mixBits = bits.read(8);
      mixRes = (bits.read(8) << 24) >> 24;
      const chU = this.channelHeader(bits);
      const chV = this.channelHeader(bits);
      // The side channel needs one more bit than either input.
      const chanBits = bitDepth - bytesShifted * 8 + 1;
      if (bytesShifted) {
        shiftAt = bits.pos;
        bits.skip(bytesShifted * 8 * 2 * frames);
      }
      this.residuals(bits, chU, u, frames, chanBits);
      this.residuals(bits, chV, v, frames, chanBits);
    } else {
      for (let i = 0; i < frames; i++) {
        this.verbatim(bits, u, i, bitDepth);
        this.verbatim(bits, v, i, bitDepth);
      }
      bytesShifted = 0;
    }

    const shift = bytesShifted * 8;
    if (shift) {
      const end = bits.pos;
      bits.pos = shiftAt;
      for (let i = 0; i < frames * 2; i++) this.shift[i] = bits.read(shift);
      bits.pos = end;
    }

    for (let i = 0; i < frames; i++) {
      let l: number;
      let r: number;
      if (mixRes !== 0) {
        l = (u[i] + v[i] - (Math.imul(mixRes, v[i]) >> mixBits)) | 0;
        r = (l - v[i]) | 0;
      } else {
        l = u[i];
        r = v[i];
      }
      if (shift) {
        l = (l << shift) | this.shift[i * 2];
        r = (r << shift) | this.shift[i * 2 + 1];
      }
      out[(at + i) * 2] = l;
      out[(at + i) * 2 + 1] = r;
    }
    return frames;
  }
}
