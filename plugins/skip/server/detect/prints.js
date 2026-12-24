'use strict';
// A fingerprint as bytes (about 28 KB per episode), so it is computed once: the words (little endian), then the voiced flags.

function packPrint({ hashes, voiced }) {
    const out = Buffer.alloc(hashes.length * 5);
    for (let i = 0; i < hashes.length; i++) out.writeUInt32LE(hashes[i], i * 4);
    out.set(voiced, hashes.length * 4);
    return out;
}

function unpackPrint(buffer) {
    const n = Math.floor(buffer.length / 5);
    const hashes = new Uint32Array(n);
    for (let i = 0; i < n; i++) hashes[i] = buffer.readUInt32LE(i * 4);
    return { hashes, voiced: new Uint8Array(buffer.subarray(n * 4, n * 5)) };
}

module.exports = { packPrint, unpackPrint };
