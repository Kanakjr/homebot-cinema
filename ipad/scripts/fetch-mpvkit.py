#!/usr/bin/env python3
"""Fetch and SHA-256 verify MPVKit 1.1.1 LGPL iOS XCFrameworks into ipad/Packages/MPVKitLocal/Artifacts/.

Uses parallel HTTP Range requests (faster and resumable on slow GitHub release routes),
verifies every archive against the exact SHA-256 checksums from mpvkit/MPVKit 1.1.1 Package.swift,
extracts only the requested xcframework slices with /usr/bin/unzip (preserving symlinks/modes),
filters Info.plist AvailableLibraries accordingly, and deletes each zip immediately after extraction.
"""

import argparse
import concurrent.futures
import hashlib
import os
import plistlib
import shutil
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

TARGETS = [
    ("Libcrypto", "https://github.com/mpvkit/openssl-build/releases/download/3.3.5/Libcrypto.xcframework.zip", "593283be2a90f7fd66f6e6ed331b2f099cf403e0926fe3b4ac09a7062b793965"),
    ("Libssl", "https://github.com/mpvkit/openssl-build/releases/download/3.3.5/Libssl.xcframework.zip", "ff5ffd43d015d7285fd37e4a3145b25cbd8d2842740bd629a711c299a20e226a"),
    ("gmp", "https://github.com/mpvkit/gnutls-build/releases/download/3.8.11/gmp.xcframework.zip", "ad33c7a08f4cdcb9924c8f0e6d9a054dad33d7794b97667bf8b6fb2b236ae585"),
    ("nettle", "https://github.com/mpvkit/gnutls-build/releases/download/3.8.11/nettle.xcframework.zip", "0fdf3ebf8bd7b8bc8eee837cf27261cb4c52ae520b6576a2f468656aa1691e02"),
    ("hogweed", "https://github.com/mpvkit/gnutls-build/releases/download/3.8.11/hogweed.xcframework.zip", "25727c9fa67287fa0a4f4722f88bb8be669b23cd7e837e2d00870eb8a25d3f27"),
    ("gnutls", "https://github.com/mpvkit/gnutls-build/releases/download/3.8.11/gnutls.xcframework.zip", "3dbec5809339189bf9679e218c6cff387ebf8fb72745927835afc2678f5c9f4d"),
    ("Libunibreak", "https://github.com/mpvkit/libass-build/releases/download/0.17.5/Libunibreak.xcframework.zip", "940d9833cf4477d0a260d9f2b4066125bc0ff7bbc111ac3c90e774765b77a559"),
    ("Libfreetype", "https://github.com/mpvkit/libass-build/releases/download/0.17.5/Libfreetype.xcframework.zip", "496ca62488530e14b1e4624d20ee2b237c0bd675cd70c19da578a5768302d02d"),
    ("Libfribidi", "https://github.com/mpvkit/libass-build/releases/download/0.17.5/Libfribidi.xcframework.zip", "bc15e097b892f2f90424e4a27ba287070cc2f98a74a4da10e6d2481d15cf5ff9"),
    ("Libharfbuzz", "https://github.com/mpvkit/libass-build/releases/download/0.17.5/Libharfbuzz.xcframework.zip", "aa8e0b9ca0387dac74e3e93c86e34d11982bb013b28022d0e6966a8427a35b2e"),
    ("Libass", "https://github.com/mpvkit/libass-build/releases/download/0.17.5/Libass.xcframework.zip", "3f4c576d2818ceb4544aa2a20e1f55846511c5e706fd19adc3ea9fd842270498"),
    ("Libbluray", "https://github.com/mpvkit/libbluray-build/releases/download/1.4.0/Libbluray.xcframework.zip", "bc037d34e2b0b5ab7f202fb371f5fb298136cc66fdf406c2172185d06f53f18d"),
    ("Libuavs3d", "https://github.com/mpvkit/libuavs3d-build/releases/download/1.2.1-fix/Libuavs3d.xcframework.zip", "bd5256081486d16c51c868d755bf70266c424b54c895269580de44ec6707f789"),
    ("Libdovi", "https://github.com/mpvkit/libdovi-build/releases/download/3.3.2/Libdovi.xcframework.zip", "e693e239808350868e79c5448ef9f02e2716bc822dd8632a41a368a1eae5ca7d"),
    ("MoltenVK", "https://github.com/mpvkit/moltenvk-build/releases/download/1.4.2/MoltenVK.xcframework.zip", "aee189c54ad7c62bf734a3dc51eb4cfad5685d1d63b0ec519ecd1b437c332418"),
    ("Libshaderc_combined", "https://github.com/mpvkit/libshaderc-build/releases/download/2025.5.0/Libshaderc_combined.xcframework.zip", "758047b615708575b580eb960a2d083f760a29dc462d6eaa360416c946ce433b"),
    ("lcms2", "https://github.com/mpvkit/lcms2-build/releases/download/2.17.0/lcms2.xcframework.zip", "dc0dce0606f6ab6841a8ec5a6bd4448e2f3ef00661a050460f806c9393dc6982"),
    ("Libplacebo", "https://github.com/mpvkit/libplacebo-build/releases/download/7.387.0/Libplacebo.xcframework.zip", "91ac15e77a4c26e69234c0f5e6c727a900c157fdcb62504eb8ec2f800dde627f"),
    ("Libdav1d", "https://github.com/mpvkit/libdav1d-build/releases/download/1.5.3/Libdav1d.xcframework.zip", "d1a32ae6a1f0193e9f05c44c9176844af7f6d2a58cb33843f6f1b8dfd9224083"),
    ("Libavcodec", "https://github.com/mpvkit/MPVKit/releases/download/1.1.1/Libavcodec.xcframework.zip", "e597b100ea857e45dacad62672009a6370b0964ce1c39d0af79863708934b985"),
    ("Libavdevice", "https://github.com/mpvkit/MPVKit/releases/download/1.1.1/Libavdevice.xcframework.zip", "dacf84b1f6f7254ed73913b7d5db6f4ee6bfae3a8f6b0c49480cd76db47749eb"),
    ("Libavformat", "https://github.com/mpvkit/MPVKit/releases/download/1.1.1/Libavformat.xcframework.zip", "1cfb7753d4b22a6e16ad25e575a3ad1d6c8198bd853d5b91e41e356bd35551f9"),
    ("Libavfilter", "https://github.com/mpvkit/MPVKit/releases/download/1.1.1/Libavfilter.xcframework.zip", "aebc37aa113344c4f153614e6f54ca605343b936f56dde4caaa4179be21a5091"),
    ("Libavutil", "https://github.com/mpvkit/MPVKit/releases/download/1.1.1/Libavutil.xcframework.zip", "116a9a04bd6b5ff806bf81bfbf9522d9574a22fe734f79b9091afc1ae3c41e36"),
    ("Libswresample", "https://github.com/mpvkit/MPVKit/releases/download/1.1.1/Libswresample.xcframework.zip", "5bce241b231e006c31abb3023082b7b7474f8201bb126dfa93fc929ddf3aaef4"),
    ("Libswscale", "https://github.com/mpvkit/MPVKit/releases/download/1.1.1/Libswscale.xcframework.zip", "d81d4604a1020d4748e348d5316b4ab94efa04dced90a20fdd82a31ec99cd197"),
    ("Libuchardet", "https://github.com/mpvkit/libuchardet-build/releases/download/0.0.8/Libuchardet.xcframework.zip", "ea4f548a230a755e059144657cc9e2ff563c1cdeae03974c38f8b6e1a40303fb"),
    ("Libmpv", "https://github.com/mpvkit/MPVKit/releases/download/1.1.1/Libmpv.xcframework.zip", "260b538f948e077afc1516b44ae3a4849651ceb4ee501392c54108b748398305"),
]


def resolve_url(url: str) -> tuple[str, int]:
    req = urllib.request.Request(url, method="HEAD")
    with urllib.request.urlopen(req, timeout=30) as resp:
        final = resp.geturl()
        size = int(resp.headers.get("Content-Length", "0"))
        return final, size


def fetch_range(url: str, start: int, end: int, dest: Path, retries: int = 5) -> None:
    expected = end - start + 1
    if dest.exists() and dest.stat().st_size == expected:
        return
    for attempt in range(1, retries + 1):
        try:
            req = urllib.request.Request(url, headers={"Range": f"bytes={start}-{end}"})
            with urllib.request.urlopen(req, timeout=60) as resp:
                if resp.status not in (200, 206):
                    raise RuntimeError(f"HTTP {resp.status}")
                data = resp.read()
                if resp.status == 200 and len(data) > expected:
                    data = data[start : end + 1]
                if len(data) != expected:
                    raise RuntimeError(f"short read {len(data)} != {expected}")
                tmp = dest.with_suffix(".tmp")
                tmp.write_bytes(data)
                tmp.replace(dest)
                return
        except Exception as exc:
            if attempt == retries:
                raise
            time.sleep(min(2**attempt, 10))
            print(f"  retry {attempt}/{retries} for {dest.name}: {exc}", flush=True)


def download_parallel(url: str, zip_path: Path, tmp_dir: Path, chunk_size: int, workers: int) -> None:
    final_url, total = resolve_url(url)
    if total <= 0:
        raise RuntimeError(f"Could not determine Content-Length for {url}")
    if total <= chunk_size:
        fetch_range(final_url, 0, total - 1, zip_path)
        return
    ranges = []
    idx = 0
    pos = 0
    while pos < total:
        end = min(total - 1, pos + chunk_size - 1)
        part = tmp_dir / f"{zip_path.name}.part{idx:03d}"
        ranges.append((pos, end, part))
        pos = end + 1
        idx += 1
    with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as ex:
        futs = [ex.submit(fetch_range, final_url, s, e, p) for (s, e, p) in ranges]
        for fut in futs:
            fut.result()
    with zip_path.open("wb") as out:
        for _, _, p in ranges:
            out.write(p.read_bytes())
            p.unlink()


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for block in iter(lambda: f.read(1 << 20), b""):
            h.update(block)
    return h.hexdigest()


def extract_slices(zip_path: Path, name: str, artifacts_dir: Path, keep_slices: list[str]) -> None:
    listing = subprocess.check_output(["/usr/bin/unzip", "-Z1", str(zip_path)], text=True)
    roots = {line.split("/", 1)[0] for line in listing.splitlines() if line.strip() and not line.startswith("__MACOSX")}
    xcf_roots = sorted(r for r in roots if r.endswith(".xcframework"))
    if len(xcf_roots) != 1:
        raise RuntimeError(f"Expected 1 .xcframework root in {zip_path.name}, found {xcf_roots}")
    root = xcf_roots[0]

    patterns = [f"{root}/Info.plist"] + [f"{root}/{s}/*" for s in keep_slices]
    # Remove any partial previous extraction.
    target_dir = artifacts_dir / f"{name}.xcframework"
    staging_dir = artifacts_dir / f".staging-{name}"
    if staging_dir.exists():
        shutil.rmtree(staging_dir)
    staging_dir.mkdir(parents=True, exist_ok=True)

    proc = subprocess.run(
        ["/usr/bin/unzip", "-q", str(zip_path), *patterns, "-d", str(staging_dir)],
        capture_output=True,
        text=True,
    )
    # unzip exits 11 if some optional slice pattern wasn't present in an archive; verify Info.plist + at least one slice exist.
    extracted_root = staging_dir / root
    plist_path = extracted_root / "Info.plist"
    if proc.returncode not in (0, 11) or not plist_path.exists():
        shutil.rmtree(staging_dir, ignore_errors=True)
        raise RuntimeError(f"unzip failed ({proc.returncode}): {proc.stderr.strip()}")

    with plist_path.open("rb") as f:
        info = plistlib.load(f)
    kept_libs = [
        lib for lib in info.get("AvailableLibraries", [])
        if lib.get("LibraryIdentifier") in keep_slices and (extracted_root / lib["LibraryIdentifier"]).exists()
    ]
    if not kept_libs:
        shutil.rmtree(staging_dir, ignore_errors=True)
        raise RuntimeError(f"No matching slices {keep_slices} found in {zip_path.name}")
    info["AvailableLibraries"] = kept_libs
    with plist_path.open("wb") as f:
        plistlib.dump(info, f)

    if target_dir.exists():
        shutil.rmtree(target_dir)
    extracted_root.replace(target_dir)
    shutil.rmtree(staging_dir, ignore_errors=True)


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--slices", default="ios-arm64", help="Comma-separated xcframework slices to keep (default: ios-arm64)")
    parser.add_argument("--workers", type=int, default=8, help="Parallel Range connections per archive")
    parser.add_argument("--chunk-mb", type=int, default=2, help="Range chunk size in MB")
    parser.add_argument("--only", default="", help="Optional comma-separated target names to fetch")
    args = parser.parse_args()

    repo_root = Path(__file__).resolve().parents[2]
    artifacts_dir = repo_root / "ipad" / "Packages" / "MPVKitLocal" / "Artifacts"
    tmp_dir = repo_root / "ipad" / "build" / "mpvkit-tmp"
    artifacts_dir.mkdir(parents=True, exist_ok=True)
    tmp_dir.mkdir(parents=True, exist_ok=True)

    keep_slices = [s.strip() for s in args.slices.split(",") if s.strip()]
    only = {s.strip() for s in args.only.split(",") if s.strip()}
    selected = [t for t in TARGETS if not only or t[0] in only]

    t_all = time.time()
    for i, (name, url, expected_sha) in enumerate(selected, 1):
        out_xcf = artifacts_dir / f"{name}.xcframework"
        plist_path = out_xcf / "Info.plist"
        if plist_path.exists():
            with plist_path.open("rb") as f:
                have = {lib.get("LibraryIdentifier") for lib in plistlib.load(f).get("AvailableLibraries", [])}
            if set(keep_slices).issubset(have):
                print(f"[{i}/{len(selected)}] {name}: already present ({', '.join(sorted(have))})", flush=True)
                continue

        print(f"[{i}/{len(selected)}] {name}: downloading...", flush=True)
        t0 = time.time()
        zip_path = tmp_dir / f"{name}.xcframework.zip"
        download_parallel(url, zip_path, tmp_dir, args.chunk_mb * 1024 * 1024, args.workers)
        actual_sha = sha256_file(zip_path)
        if actual_sha != expected_sha:
            zip_path.unlink(missing_ok=True)
            raise RuntimeError(f"{name}: SHA-256 mismatch! expected {expected_sha}, got {actual_sha}")
        extract_slices(zip_path, name, artifacts_dir, keep_slices)
        size_mb = zip_path.stat().st_size / 1e6
        zip_path.unlink(missing_ok=True)
        dt = time.time() - t0
        print(f"[{i}/{len(selected)}] {name}: OK ({size_mb:.2f} MB in {dt:.1f}s, SHA-256 verified)", flush=True)

    shutil.rmtree(tmp_dir, ignore_errors=True)
    print(f"Done in {time.time() - t_all:.1f}s. Artifacts at {artifacts_dir}", flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
