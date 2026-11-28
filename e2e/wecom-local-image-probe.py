import argparse
import hashlib
import json
import os
import secrets
import shutil
import stat
import struct
import subprocess
import tempfile
import time
import zlib
from datetime import datetime, timezone
from pathlib import Path


STAGES = ("received", "preview", "original", "export")
STROKES = (
    "abcdef", "bc", "abdeg", "abcdg", "bcfg",
    "acdfg", "acdefg", "abc", "abcdefg", "abcdfg",
)


def make_image(path):
    code = "".join(str(secrets.randbelow(10)) for _ in range(6))
    width, height = 640, 200
    rows = [bytearray(b"\xff" * (width * 3)) for _ in range(height)]
    rectangles = (
        (16, 8, 56, 18), (56, 18, 66, 62), (56, 70, 66, 114),
        (16, 114, 56, 124), (6, 70, 16, 114), (6, 18, 16, 62),
        (16, 61, 56, 72),
    )
    for index, digit in enumerate(code):
        for stroke in STROKES[int(digit)]:
            x1, y1, x2, y2 = rectangles[ord(stroke) - ord("a")]
            left = 46 + index * 89
            for row in rows[y1 + 32:y2 + 32]:
                row[(left + x1) * 3:(left + x2) * 3] = b"\x18\x3b\x60" * (x2 - x1)

    def chunk(kind, data):
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))

    header = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
    data = zlib.compress(b"".join(b"\0" + row for row in rows))
    path.write_bytes(b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", header) + chunk(b"IDAT", data) + chunk(b"IEND", b""))
    return code


def cache_roots(data):
    for account in sorted(data.iterdir()):
        if account.name.isdecimal() and (account / "Data").is_dir():
            for prefix in ("Cache", "CacheMapping", "Temp", "File", "Files", "Image", "Images", "Download", "Downloads"):
                directory = account / prefix
                if directory.is_dir():
                    yield directory


def inventory(roots):
    for index, root in enumerate(roots):
        for directory, _, filenames in os.walk(root, followlinks=False):
            for name in filenames:
                file = Path(directory, name)
                try:
                    info = file.lstat()
                except FileNotFoundError:
                    continue
                if stat.S_ISREG(info.st_mode):
                    relative = str(file.relative_to(root))
                    key = f"{index}/{relative}"
                    signature = [info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns]
                    yield key, file, signature


def write_json(path, value):
    temporary = path.with_suffix(".tmp")
    temporary.write_text(json.dumps(value, indent=2) + "\n")
    temporary.chmod(0o600)
    temporary.replace(path)


def current_time():
    return datetime.now(timezone.utc).isoformat()


def fingerprint(image, scratch):
    thumb = scratch / "sample.bmp"
    result = subprocess.run(
        ["/usr/bin/sips", "-z", "96", "128", "-s", "format", "bmp", str(image), "--out", str(thumb)],
        capture_output=True, check=False, timeout=5,
    )
    if result.returncode:
        return None
    data = thumb.read_bytes()
    offset, = struct.unpack_from("<I", data, 10)
    width, height, planes, bits = struct.unpack_from("<iiHH", data, 18)
    if (width, abs(height), planes, bits) != (128, 96, 1, 24):
        return None
    pixels = data[offset:offset + 128 * 96 * 3]
    if height > 0:
        pixels = b"".join(pixels[row * 384:(row + 1) * 384] for row in reversed(range(96)))
    return pixels


def image_variant(data, expected, scratch):
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        suffix = ".png"
    elif data.startswith(b"\xff\xd8\xff"):
        suffix = ".jpg"
    else:
        return None
    candidate = scratch / ("image" + suffix)
    candidate.write_bytes(data)
    pixels = fingerprint(candidate, scratch)
    if not pixels or len(pixels) != len(expected):
        return None
    distance = sum(abs(a - b) for a, b in zip(pixels, expected)) / len(expected)
    if distance > 10:
        return None
    result = subprocess.run(
        ["/usr/bin/sips", "-g", "pixelWidth", "-g", "pixelHeight", str(candidate)],
        capture_output=True, text=True, check=False, timeout=5,
    )
    dimensions = {}
    for line in result.stdout.splitlines():
        key, sep, value = line.strip().partition(":")
        if sep and key in ("pixelWidth", "pixelHeight") and value.strip().isdigit():
            dimensions[key] = int(value)
    return {
        "sha256": hashlib.sha256(data).hexdigest(),
        "md5": hashlib.md5(data).hexdigest(),
        "bytes": len(data),
        "format": suffix[1:],
        "pixel_distance": round(distance, 3),
        **dimensions,
    }


def main():
    default_data = Path.home() / (
        "Library/Containers/com.tencent.WeWorkMac/Data/Library/Application Support/WXWork/Data"
    )
    parser = argparse.ArgumentParser()
    parser.add_argument("stage", choices=("baseline", *STAGES))
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--data-root", type=Path, default=default_data)
    parser.add_argument("--reference", type=Path)
    parser.add_argument("--include-existing", action="store_true")
    parser.add_argument("--extra-cache", type=Path, action="append", default=[])
    parser.add_argument("--visual", action="store_true")
    parser.add_argument("--samples", type=int, choices=range(1, 31), default=3, metavar="1..30")
    args = parser.parse_args()
    roots = list(cache_roots(args.data_root)) + [path for path in args.extra_cache if path.is_dir()]
    if not roots:
        parser.error("no WeCom Cache or CacheMapping directories found")
    out = args.output
    baseline_file, report_file = out / "baseline.json", out / "report.json"
    reference_file = out / "wecom-image-probe.png"
    if args.stage == "baseline":
        out.mkdir(parents=True, mode=0o700)
        code = None
        if args.reference:
            shutil.copyfile(args.reference, reference_file)
        else:
            code = make_image(reference_file)
        reference_file.chmod(0o600)
        files = {key: signature for key, _, signature in inventory(roots)}
        write_json(baseline_file, {"roots": [str(root) for root in roots], "files": files})
        reference_bytes = reference_file.read_bytes()
        report = {
            "baseline": current_time(),
            "roots": [root.name for root in roots],
            "original": {
                "sha256": hashlib.sha256(reference_bytes).hexdigest(),
                "md5": hashlib.md5(reference_bytes).hexdigest(),
                "bytes": len(reference_bytes),
            },
            "expected_code": code,
            "stages": {},
        }
    else:
        report = json.loads(report_file.read_text())
        baseline = json.loads(baseline_file.read_text())
        baseline_roots = [Path(root) for root in baseline["roots"]]
        roots = baseline_roots + [root for root in roots if root not in baseline_roots]
        taken = list(report["stages"])
        allowed = {
            (): ("received",),
            ("received",): ("preview",),
            ("received", "preview"): ("original", "export"),
            ("received", "preview", "original"): ("export",),
        }.get(tuple(taken), ())
        if args.stage not in allowed:
            parser.error("record received and preview first, then original or export as observed")
        expected = report["original"]
        changed, same_size, matched, variants = 0, 0, {}, {}
        checked = set()
        with tempfile.TemporaryDirectory(dir=out) as scratch_path:
            scratch = Path(scratch_path)
            pixels = fingerprint(reference_file, scratch) if args.visual else None
            for _ in range(args.samples):
                counts = [0, 0]
                for key, file, signature in inventory(roots):
                    modified = signature != baseline["files"].get(key)
                    if not modified and not args.include_existing:
                        continue
                    counts[0] += modified
                    if file.name.lower().endswith((".db", "-wal", "-shm", ".plist", ".json", ".sqlite", ".key")):
                        continue
                    same_length = signature[1] == expected["bytes"]
                    counts[1] += same_length
                    indexed_signature = (key, tuple(signature))
                    if indexed_signature in checked:
                        continue
                    checked.add(indexed_signature)
                    if not same_length and (not pixels or not modified or not 512 <= signature[1] <= 10 << 20):
                        continue
                    try:
                        handle = os.open(file, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
                        with os.fdopen(handle, "rb") as stream:
                            info = os.fstat(stream.fileno())
                            if not stat.S_ISREG(info.st_mode) or info.st_ino != signature[0]:
                                continue
                            prefix = stream.read(12)
                            if not same_length and not prefix.startswith((b"\x89PNG\r\n\x1a\n", b"\xff\xd8\xff")):
                                continue
                            received = prefix + stream.read(signature[1] - len(prefix) + 1)
                    except OSError:
                        continue
                    index, relative = key.split("/", 1)
                    entry = {"root": roots[int(index)].name, "root_index": int(index), "path": relative}
                    if hashlib.sha256(received).hexdigest() == expected["sha256"]:
                        matched[key] = entry
                    elif pixels and modified:
                        try:
                            variant = image_variant(received, pixels, scratch)
                        except (OSError, ValueError, struct.error, subprocess.TimeoutExpired):
                            continue
                        if variant:
                            variants[key] = {**entry, **variant}
                changed, same_size = max(changed, counts[0]), max(same_size, counts[1])
                time.sleep(0.4)
        report["stages"][args.stage] = {
            "observed_at": current_time(),
            "baseline_only_for_changes": not args.include_existing,
            "modified_files_since_baseline": changed,
            "same_size_candidates": same_size,
            "exact_original_matches": list(matched.values()),
            "similar_image_variants": list(variants.values()),
        }
    write_json(report_file, report)
    print(json.dumps(report["stages"].get(args.stage, report["original"]), ensure_ascii=False))


if __name__ == "__main__":
    main()
