// 16-bit mono PCM, the format of both directions of a call.

export function floatToPcm16(samples: Float32Array): ArrayBuffer {
  const out = new Int16Array(samples.length);
  for (let i = 0; i < samples.length; i++) {
    const v = Math.max(-1, Math.min(1, samples[i]!));
    out[i] = v < 0 ? v * 0x8000 : v * 0x7fff;
  }
  return out.buffer as ArrayBuffer;
}

export function base64ToFloat(base64: string): Float32Array {
  const bin = atob(base64);
  const n = bin.length >> 1;
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const v = bin.charCodeAt(i * 2) | (bin.charCodeAt(i * 2 + 1) << 8);
    out[i] = (v >= 0x8000 ? v - 0x10000 : v) / 0x8000;
  }
  return out;
}

/** Linear resampling, for when a device or the server gives another rate than asked. */
export function resample(samples: Float32Array, from: number, to: number): Float32Array {
  if (from === to || !samples.length) return samples;
  const out = new Float32Array(Math.max(1, Math.round((samples.length * to) / from)));
  const step = from / to;
  for (let i = 0; i < out.length; i++) {
    const at = Math.min(samples.length - 1, i * step);
    const lo = Math.floor(at);
    const a = samples[lo]!;
    out[i] = a + ((samples[lo + 1] ?? a) - a) * (at - lo);
  }
  return out;
}

export function level(samples: Float32Array) {
  let sum = 0;
  for (const v of samples) sum += v * v;
  return samples.length ? Math.min(1, Math.sqrt(sum / samples.length) * 3) : 0;
}

export const rateOf = (mime: string) => Number(/rate=(\d+)/.exec(mime)?.[1]) || 24_000;
