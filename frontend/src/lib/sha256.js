/**
 * Incremental FIPS 180-4 SHA-256 implementation for memory-bounded hashing of large files (1 GB+)
 * in both browser (HTTP/HTTPS) and Node.js environments.
 */

const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function rotr(x, n) {
  return (x >>> n) | (x << (32 - n));
}

export class Sha256 {
  constructor() {
    this.h = new Uint32Array([
      0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
      0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
    ]);
    this.block = new Uint8Array(64);
    this.blockLen = 0;
    this.totalBytes = 0;
    this.w = new Uint32Array(64);
  }

  _compress(data, offset) {
    const w = this.w;
    for (let i = 0; i < 16; i++) {
      const j = offset + i * 4;
      w[i] = ((data[j] << 24) | (data[j + 1] << 16) | (data[j + 2] << 8) | data[j + 3]) >>> 0;
    }
    for (let i = 16; i < 64; i++) {
      const s0 = (rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3)) >>> 0;
      const s1 = (rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10)) >>> 0;
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let [a, b, c, d, e, f, g, h] = this.h;
    for (let i = 0; i < 64; i++) {
      const S1 = (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) >>> 0;
      const ch = ((e & f) ^ (~e & g)) >>> 0;
      const temp1 = (h + S1 + ch + K[i] + w[i]) >>> 0;
      const S0 = (rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) >>> 0;
      const maj = ((a & b) ^ (a & c) ^ (b & c)) >>> 0;
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    this.h[0] = (this.h[0] + a) >>> 0;
    this.h[1] = (this.h[1] + b) >>> 0;
    this.h[2] = (this.h[2] + c) >>> 0;
    this.h[3] = (this.h[3] + d) >>> 0;
    this.h[4] = (this.h[4] + e) >>> 0;
    this.h[5] = (this.h[5] + f) >>> 0;
    this.h[6] = (this.h[6] + g) >>> 0;
    this.h[7] = (this.h[7] + h) >>> 0;
  }

  update(chunk) {
    const bytes = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
    let offset = 0;
    let remaining = bytes.length;
    this.totalBytes += remaining;

    if (this.blockLen > 0) {
      const take = Math.min(64 - this.blockLen, remaining);
      this.block.set(bytes.subarray(0, take), this.blockLen);
      this.blockLen += take;
      offset += take;
      remaining -= take;
      if (this.blockLen === 64) {
        this._compress(this.block, 0);
        this.blockLen = 0;
      }
    }

    while (remaining >= 64) {
      this._compress(bytes, offset);
      offset += 64;
      remaining -= 64;
    }

    if (remaining > 0) {
      this.block.set(bytes.subarray(offset), 0);
      this.blockLen = remaining;
    }
    return this;
  }

  digestHex() {
    const totalBits = this.totalBytes * 8;
    const pad = new Uint8Array(this.blockLen < 56 ? 64 - this.blockLen : 128 - this.blockLen);
    pad[0] = 0x80;
    const high = Math.floor(totalBits / 0x100000000);
    const low = totalBits >>> 0;
    const lenOffset = pad.length - 8;
    pad[lenOffset] = (high >>> 24) & 0xff;
    pad[lenOffset + 1] = (high >>> 16) & 0xff;
    pad[lenOffset + 2] = (high >>> 8) & 0xff;
    pad[lenOffset + 3] = high & 0xff;
    pad[lenOffset + 4] = (low >>> 24) & 0xff;
    pad[lenOffset + 5] = (low >>> 16) & 0xff;
    pad[lenOffset + 6] = (low >>> 8) & 0xff;
    pad[lenOffset + 7] = low & 0xff;

    // Preserve state in case caller inspects only once
    let offset = 0;
    let remaining = pad.length;
    if (this.blockLen > 0) {
      const take = 64 - this.blockLen;
      this.block.set(pad.subarray(0, take), this.blockLen);
      this._compress(this.block, 0);
      offset += take;
      remaining -= take;
      this.blockLen = 0;
    }
    while (remaining >= 64) {
      this._compress(pad, offset);
      offset += 64;
      remaining -= 64;
    }

    let hex = '';
    for (let i = 0; i < 8; i++) {
      hex += this.h[i].toString(16).padStart(8, '0');
    }
    return hex;
  }
}

const HASH_SLICE_SIZE = 4 * 1024 * 1024; // 4 MB slices

export async function hashFileSha256(file, { signal, onProgress } = {}) {
  const hasher = new Sha256();
  const total = file.size;
  let offset = 0;

  while (offset < total) {
    if (signal?.aborted) {
      const err = new Error('Hashing cancelled');
      err.name = 'AbortError';
      throw err;
    }
    const end = Math.min(offset + HASH_SLICE_SIZE, total);
    const buffer = await file.slice(offset, end).arrayBuffer();
    hasher.update(new Uint8Array(buffer));
    offset = end;
    onProgress?.(offset, total);
    // Yield occasionally on very large files so UI stays responsive
    if (offset < total) {
      await new Promise((r) => setTimeout(r, 0));
    }
  }
  return hasher.digestHex();
}
