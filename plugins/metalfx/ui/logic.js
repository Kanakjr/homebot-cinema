// Copyright (C) 2017-2026 HomeBot Cinema
// Plugin "metalfx": Pure logic functions for stream analysis and MetalFX state.

function analyzeStream(stream) {
    if (!stream) {
        return { is1080p: false, is720p: false, isNative4K: false, canUpscale: false };
    }
    const text = [
        stream.name,
        stream.title,
        stream.description,
        stream.behaviorHints && stream.behaviorHints.bingeGroup,
        stream.tag,
    ].filter(Boolean).join(' ').toLowerCase();

    const isNative4K = /\b(4k|2160p|uhd)\b/.test(text);
    const is720p = /\b(720p)\b/.test(text);
    const is1080p = /\b(1080p|fhd)\b/.test(text) || (!isNative4K && !is720p);
    const canUpscale = !isNative4K;

    return { is1080p, is720p, isNative4K, canUpscale };
}

const SHARPNESS_LEVELS = [
    { label: 'Off', value: 0 },
    { label: 'Light', value: 0.2 },
    { label: 'Strong', value: 0.6 },
];

/** What actually ran on the last frame, from the native status. */
function describeEngine(active, aiScale) {
    if (!active) return { engine: 'Off', detail: 'The video as it is in the file' };
    if (aiScale > 0) return { engine: `AI scaler ×${aiScale}`, detail: 'Apple video AI, then resize to screen' };
    return { engine: 'MetalFX', detail: 'Edge-aware resize to screen' };
}

function formatPillTitle(active, streamAnalysis) {
    if (streamAnalysis.isNative4K) {
        return 'Stream is native 4K UHD. Upscaling is automatically bypassed.';
    }
    if (active) {
        return 'Picture upscaler: ON. Click to disable.';
    }
    return 'Picture upscaler: OFF. Click to enable.';
}

/** The control bar button: whether it reads as on, and what it says. 4K sources are never upscaled. */
function upscalerButton(active, analysis) {
    if (analysis && analysis.isNative4K) return { on: false, title: 'Picture upscaler · Native 4K' };
    return { on: !!active, title: `Picture upscaler · ${active ? 'On' : 'Off'}` };
}

module.exports = {
    upscalerButton,
    analyzeStream,
    formatPillTitle,
    describeEngine,
    SHARPNESS_LEVELS,
};
