// swift-tools-version:5.9
// Local LGPL-only SwiftPM wrapper for MPVKit 1.1.1 (mpv v0.42.0, FFmpeg n9.1).
// Avoids fetching -GPL duplicates, Libsmbclient, and macOS-only Libluajit.
// Run `python3 ipad/scripts/fetch-mpvkit.py` once to populate `Artifacts/` (gitignored).

import PackageDescription

let package = Package(
    name: "MPVKitLocal",
    platforms: [.iOS(.v15)],
    products: [
        .library(
            name: "MPVKit",
            targets: ["_MPVKit"]
        ),
    ],
    targets: [
        .target(
            name: "_MPVKit",
            dependencies: [
                "Libmpv", "_FFmpeg", "Libuchardet", "Libbluray",
            ],
            path: "Sources/_MPVKit",
            linkerSettings: [
                .linkedFramework("AVFoundation"),
                .linkedFramework("CoreAudio"),
            ]
        ),
        .target(
            name: "_FFmpeg",
            dependencies: [
                "Libavcodec", "Libavdevice", "Libavfilter", "Libavformat", "Libavutil", "Libswresample", "Libswscale",
                "Libssl", "Libcrypto", "Libass", "Libfreetype", "Libfribidi", "Libharfbuzz",
                "MoltenVK", "Libshaderc_combined", "lcms2", "Libplacebo", "Libdovi", "Libunibreak",
                "gmp", "nettle", "hogweed", "gnutls", "Libdav1d", "Libuavs3d",
            ],
            path: "Sources/_FFmpeg",
            linkerSettings: [
                .linkedFramework("AudioToolbox"),
                .linkedFramework("CoreVideo"),
                .linkedFramework("CoreFoundation"),
                .linkedFramework("CoreMedia"),
                .linkedFramework("Metal"),
                .linkedFramework("VideoToolbox"),
                .linkedLibrary("bz2"),
                .linkedLibrary("iconv"),
                .linkedLibrary("expat"),
                .linkedLibrary("resolv"),
                .linkedLibrary("xml2"),
                .linkedLibrary("z"),
                .linkedLibrary("c++"),
            ]
        ),
        .binaryTarget(name: "Libcrypto", path: "Artifacts/Libcrypto.xcframework"),
        .binaryTarget(name: "Libssl", path: "Artifacts/Libssl.xcframework"),
        .binaryTarget(name: "gmp", path: "Artifacts/gmp.xcframework"),
        .binaryTarget(name: "nettle", path: "Artifacts/nettle.xcframework"),
        .binaryTarget(name: "hogweed", path: "Artifacts/hogweed.xcframework"),
        .binaryTarget(name: "gnutls", path: "Artifacts/gnutls.xcframework"),
        .binaryTarget(name: "Libunibreak", path: "Artifacts/Libunibreak.xcframework"),
        .binaryTarget(name: "Libfreetype", path: "Artifacts/Libfreetype.xcframework"),
        .binaryTarget(name: "Libfribidi", path: "Artifacts/Libfribidi.xcframework"),
        .binaryTarget(name: "Libharfbuzz", path: "Artifacts/Libharfbuzz.xcframework"),
        .binaryTarget(name: "Libass", path: "Artifacts/Libass.xcframework"),
        .binaryTarget(name: "Libbluray", path: "Artifacts/Libbluray.xcframework"),
        .binaryTarget(name: "Libuavs3d", path: "Artifacts/Libuavs3d.xcframework"),
        .binaryTarget(name: "Libdovi", path: "Artifacts/Libdovi.xcframework"),
        .binaryTarget(name: "MoltenVK", path: "Artifacts/MoltenVK.xcframework"),
        .binaryTarget(name: "Libshaderc_combined", path: "Artifacts/Libshaderc_combined.xcframework"),
        .binaryTarget(name: "lcms2", path: "Artifacts/lcms2.xcframework"),
        .binaryTarget(name: "Libplacebo", path: "Artifacts/Libplacebo.xcframework"),
        .binaryTarget(name: "Libdav1d", path: "Artifacts/Libdav1d.xcframework"),
        .binaryTarget(name: "Libavcodec", path: "Artifacts/Libavcodec.xcframework"),
        .binaryTarget(name: "Libavdevice", path: "Artifacts/Libavdevice.xcframework"),
        .binaryTarget(name: "Libavformat", path: "Artifacts/Libavformat.xcframework"),
        .binaryTarget(name: "Libavfilter", path: "Artifacts/Libavfilter.xcframework"),
        .binaryTarget(name: "Libavutil", path: "Artifacts/Libavutil.xcframework"),
        .binaryTarget(name: "Libswresample", path: "Artifacts/Libswresample.xcframework"),
        .binaryTarget(name: "Libswscale", path: "Artifacts/Libswscale.xcframework"),
        .binaryTarget(name: "Libuchardet", path: "Artifacts/Libuchardet.xcframework"),
        .binaryTarget(name: "Libmpv", path: "Artifacts/Libmpv.xcframework"),
    ]
)
