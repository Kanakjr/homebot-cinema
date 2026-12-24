'use strict';
// Intro detection, step 1: an audio fingerprint. Mono 8 kHz PCM in, one 32-bit word every 128 ms out.
// The general idea is Haitsma & Kalker's band-energy differences ("A Highly Robust Audio Fingerprinting System", 2002):
// bit m says whether the energy difference between bands m and m+1 rose or fell against a slightly earlier frame, which
// survives re-encoding, down-mixing and volume changes.

const RATE = 8000;
const FRAME = 4096; // 512 ms
const HOP = 1024; // 128 ms
const HOP_SECONDS = HOP / RATE;
const BANDS = 33; // -> 32 bits
const LOW_HZ = 300;
const HIGH_HZ = 2000;
const LAG = 3; // frames between the two compared spectra (neighbours overlap too much to differ reliably)
const SILENCE_RMS = 60; // of 32768: quieter frames carry only noise and would all look alike

function createFft(n) {
    const levels = Math.log2(n);
    const rev = new Uint32Array(n);
    for (let i = 0; i < n; i++) {
        let r = 0;
        for (let b = 0; b < levels; b++) r |= ((i >> b) & 1) << (levels - 1 - b);
        rev[i] = r;
    }
    const cos = new Float64Array(n / 2);
    const sin = new Float64Array(n / 2);
    for (let i = 0; i < n / 2; i++) {
        cos[i] = Math.cos(2 * Math.PI * i / n);
        sin[i] = -Math.sin(2 * Math.PI * i / n);
    }
    return (re, im) => {
        for (let i = 0; i < n; i++) {
            const j = rev[i];
            if (j > i) {
                let t = re[i]; re[i] = re[j]; re[j] = t;
                t = im[i]; im[i] = im[j]; im[j] = t;
            }
        }
        for (let size = 2; size <= n; size *= 2) {
            const half = size / 2;
            const step = n / size;
            for (let start = 0; start < n; start += size) {
                for (let k = 0; k < half; k++) {
                    const a = start + k;
                    const b = a + half;
                    const wr = cos[k * step];
                    const wi = sin[k * step];
                    const tr = re[b] * wr - im[b] * wi;
                    const ti = re[b] * wi + im[b] * wr;
                    re[b] = re[a] - tr; im[b] = im[a] - ti;
                    re[a] += tr; im[a] += ti;
                }
            }
        }
    };
}

/** Int16Array (8 kHz mono) -> { hashes: Uint32Array, voiced: Uint8Array } */
function fingerprint(samples) {
    const frames = samples.length >= FRAME ? Math.floor((samples.length - FRAME) / HOP) + 1 : 0;
    const fft = createFft(FRAME);
    const window = new Float64Array(FRAME);
    for (let i = 0; i < FRAME; i++) window[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / (FRAME - 1));
    const edges = [];
    for (let b = 0; b <= BANDS; b++) edges.push(Math.round(LOW_HZ * Math.pow(HIGH_HZ / LOW_HZ, b / BANDS) * FRAME / RATE));

    const hashes = new Uint32Array(frames);
    const voiced = new Uint8Array(frames);
    const history = []; // band differences of the last LAG frames
    const re = new Float64Array(FRAME);
    const im = new Float64Array(FRAME);
    for (let n = 0; n < frames; n++) {
        let power = 0;
        for (let i = 0; i < FRAME; i++) {
            const v = samples[n * HOP + i];
            power += v * v;
            re[i] = v * window[i];
            im[i] = 0;
        }
        fft(re, im);
        const energy = new Float64Array(BANDS);
        for (let b = 0; b < BANDS; b++) {
            const to = Math.max(edges[b + 1], edges[b] + 1);
            for (let k = edges[b]; k < to; k++) energy[b] += re[k] * re[k] + im[k] * im[k];
        }
        const diff = new Float64Array(BANDS - 1);
        for (let b = 0; b < BANDS - 1; b++) diff[b] = energy[b] - energy[b + 1];
        if (history.length === LAG) {
            const old = history.shift();
            let word = 0;
            for (let b = 0; b < BANDS - 1; b++) if (diff[b] - old[b] > 0) word |= 1 << b;
            hashes[n] = word >>> 0;
            voiced[n] = Math.sqrt(power / FRAME) >= SILENCE_RMS ? 1 : 0;
        }
        history.push(diff);
    }
    return { hashes, voiced };
}

module.exports = { fingerprint, RATE, FRAME, HOP, HOP_SECONDS };
