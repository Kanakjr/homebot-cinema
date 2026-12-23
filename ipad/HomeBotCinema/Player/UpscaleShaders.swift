// Metal source for UpscalePipeline, compiled at run time (no offline Metal toolchain needed).

enum UpscaleShaders {
    static let source = #"""
#include <metal_stdlib>
using namespace metal;

static inline float ign(uint2 p) { // interleaved gradient noise, for dithering
    return fract(52.9829189 * fract(dot(float2(p), float2(0.06711056, 0.00583715))));
}

// R'G'B' (full range) <-> BT.709 video-range 4:2:0, the format Apple's scaler takes. Same constants both ways.
constant float3 kLuma = float3(0.2126, 0.7152, 0.0722);

kernel void hb_rgb_to_420(texture2d<float, access::read> rgb [[texture(0)]],
                          texture2d<float, access::write> yTex [[texture(1)]],
                          texture2d<float, access::write> uvTex [[texture(2)]],
                          uint2 gid [[thread_position_in_grid]]) {
    uint2 last = uint2(rgb.get_width() - 1, rgb.get_height() - 1);
    float2 chroma = float2(0.0);
    for (uint j = 0; j < 2; ++j) for (uint i = 0; i < 2; ++i) {
        uint2 p = gid * 2 + uint2(i, j);
        float3 c = saturate(rgb.read(min(p, last)).rgb);
        float y = dot(c, kLuma);
        if (p.x < yTex.get_width() && p.y < yTex.get_height())
            yTex.write(float4((16.0 + 219.0 * y + ign(p) - 0.5) / 255.0), p);
        chroma += float2((c.b - y) / 1.8556, (c.r - y) / 1.5748);
    }
    if (gid.x < uvTex.get_width() && gid.y < uvTex.get_height())
        uvTex.write(float4((128.0 + 224.0 * chroma * 0.25) / 255.0, 0.0, 0.0), gid);
}

kernel void hb_420_to_rgb(texture2d<float, access::sample> yTex [[texture(0)]],
                          texture2d<float, access::sample> uvTex [[texture(1)]],
                          texture2d<float, access::write> dst [[texture(2)]],
                          uint2 gid [[thread_position_in_grid]]) {
    constexpr sampler s(filter::linear, address::clamp_to_edge);
    float2 uv = (float2(gid) + 0.5) / float2(dst.get_width(), dst.get_height());
    float y = (yTex.read(gid).r * 255.0 - 16.0) / 219.0;
    float2 c = (uvTex.sample(s, uv).rg * 255.0 - 128.0) / 224.0;
    float r = y + 1.5748 * c.y;
    float b = y + 1.8556 * c.x;
    float g = (y - 0.2126 * r - 0.0722 * b) / 0.7152;
    dst.write(float4(saturate(float3(r, g, b)), 1.0), gid);
}

struct HBFinish { float sharpness; float dither; };

// Contrast-adaptive sharpening (FidelityFX RCAS shape) and dithering down to the screen's bit depth.
kernel void hb_finish(texture2d<float, access::read> src [[texture(0)]],
                      texture2d<float, access::write> dst [[texture(1)]],
                      constant HBFinish &p [[buffer(0)]],
                      uint2 gid [[thread_position_in_grid]]) {
    int2 size = int2(src.get_width(), src.get_height());
    int2 g = int2(gid);
    float3 e = src.read(gid).rgb;
    if (p.sharpness > 0.0) {
        float3 b = src.read(uint2(clamp(g + int2(0, -1), int2(0), size - 1))).rgb;
        float3 d = src.read(uint2(clamp(g + int2(-1, 0), int2(0), size - 1))).rgb;
        float3 f = src.read(uint2(clamp(g + int2(1, 0), int2(0), size - 1))).rgb;
        float3 h = src.read(uint2(clamp(g + int2(0, 1), int2(0), size - 1))).rgb;
        float3 mn = min(min(b, d), min(f, h));
        float3 mx = max(max(b, d), max(f, h));
        float3 hitMin = mn / max(4.0 * mx, 1e-5);
        float3 hitMax = (1.0 - mx) / min(4.0 * mn - 4.0, -1e-5);
        float3 l3 = max(-hitMin, hitMax);
        float lobe = max(-0.1875, min(max(l3.r, max(l3.g, l3.b)), 0.0)) * p.sharpness;
        e = saturate((lobe * (b + d + f + h) + e) / (4.0 * lobe + 1.0));
    }
    float n = p.dither > 0.0 ? (ign(gid) - 0.5) * p.dither : 0.0;
    dst.write(float4(e + n, 1.0), gid);
}
"""#
}
