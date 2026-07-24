from __future__ import annotations

import hashlib
import os
import shutil
import struct
import subprocess
import tempfile
from dataclasses import dataclass, field
from pathlib import Path


class VideoFormatError(ValueError):
    pass


@dataclass
class Box:
    start: int
    size: int
    header: int
    typ: bytes
    children: list["Box"] = field(default_factory=list)

    @property
    def payload_start(self) -> int:
        return self.start + self.header

    @property
    def end(self) -> int:
        return self.start + self.size


CONTAINERS = {
    b"moov", b"trak", b"mdia", b"minf", b"stbl", b"edts", b"dinf",
    b"mvex", b"moof", b"traf", b"mfra", b"sinf", b"schi", b"udta",
    b"ilst", b"iprp", b"ipco",
}
METADATA_BOXES = {b"udta", b"meta", b"uuid", b"XMP_", b"xml ", b"meco", b"mere"}
PROJECT_ROOT = Path(__file__).resolve().parent


def u16(data: bytes | bytearray, off: int) -> int:
    return struct.unpack_from(">H", data, off)[0]


def u32(data: bytes | bytearray, off: int) -> int:
    return struct.unpack_from(">I", data, off)[0]


def u64(data: bytes | bytearray, off: int) -> int:
    return struct.unpack_from(">Q", data, off)[0]


def parse_boxes(data: bytes | bytearray, start: int, end: int) -> list[Box]:
    boxes: list[Box] = []
    pos = start
    while pos + 8 <= end:
        size = u32(data, pos)
        typ = bytes(data[pos + 4 : pos + 8])
        header = 8
        if size == 1:
            if pos + 16 > end:
                raise VideoFormatError("Truncated extended MP4 box")
            size = u64(data, pos + 8)
            header = 16
        elif size == 0:
            size = end - pos
        if size < header or pos + size > end:
            raise VideoFormatError(f"Invalid MP4 box {typ!r} at byte {pos}")
        box = Box(pos, size, header, typ)
        child_start = box.payload_start + (4 if typ == b"meta" else 0)
        if typ in CONTAINERS or typ == b"meta":
            box.children = parse_boxes(data, child_start, box.end)
        boxes.append(box)
        pos = box.end
    if pos != end and any(data[pos:end]):
        raise VideoFormatError("Unexpected bytes between MP4 boxes")
    return boxes


def child(box: Box, typ: bytes) -> Box | None:
    return next((item for item in box.children if item.typ == typ), None)


def path(box: Box, *types: bytes) -> Box | None:
    current: Box | None = box
    for typ in types:
        current = child(current, typ) if current else None
    return current


def parse_stsz(data: bytes | bytearray, box: Box) -> list[int]:
    p = box.payload_start
    sample_size, count = u32(data, p + 4), u32(data, p + 8)
    if sample_size:
        return [sample_size] * count
    if p + 12 + count * 4 > box.end:
        raise VideoFormatError("Truncated sample-size table")
    return [u32(data, p + 12 + index * 4) for index in range(count)]


def parse_offsets(data: bytes | bytearray, box: Box) -> list[int]:
    p = box.payload_start
    count = u32(data, p + 4)
    width = 8 if box.typ == b"co64" else 4
    read = u64 if width == 8 else u32
    if p + 8 + count * width > box.end:
        raise VideoFormatError("Truncated chunk-offset table")
    return [read(data, p + 8 + index * width) for index in range(count)]


def parse_stsc(data: bytes | bytearray, box: Box) -> list[tuple[int, int, int]]:
    p = box.payload_start
    count = u32(data, p + 4)
    if p + 8 + count * 12 > box.end:
        raise VideoFormatError("Truncated sample-to-chunk table")
    return [struct.unpack_from(">III", data, p + 8 + index * 12) for index in range(count)]


def sample_locations(sizes: list[int], offsets: list[int], rules: list[tuple[int, int, int]]) -> list[int]:
    if not rules and sizes:
        raise VideoFormatError("Missing sample-to-chunk mapping")
    locations: list[int] = []
    sample_index = 0
    rule_index = 0
    for chunk_number, chunk_offset in enumerate(offsets, 1):
        while rule_index + 1 < len(rules) and chunk_number >= rules[rule_index + 1][0]:
            rule_index += 1
        cursor = chunk_offset
        for _ in range(rules[rule_index][1]):
            if sample_index >= len(sizes):
                raise VideoFormatError("Sample table points beyond its size list")
            locations.append(cursor)
            cursor += sizes[sample_index]
            sample_index += 1
    if sample_index != len(sizes):
        raise VideoFormatError("Sample mapping is incomplete")
    return locations


def codec_details(data: bytes | bytearray, stsd: Box) -> tuple[bytes, int, tuple[int, int] | None]:
    p = stsd.payload_start
    if u32(data, p + 4) < 1:
        return b"", 4, None
    entry = p + 8
    size, codec = u32(data, entry), bytes(data[entry + 4 : entry + 8])
    if size < 8 or entry + size > stsd.end:
        raise VideoFormatError("Invalid codec description")
    nal_bytes = 4
    if codec in (b"avc1", b"avc3"):
        marker = bytes(data[entry : entry + size]).find(b"avcC")
        if marker >= 4 and entry + marker + 9 <= entry + size:
            nal_bytes = (data[entry + marker + 8] & 3) + 1
        return codec, nal_bytes, (entry + 50, entry + 82)
    return codec, nal_bytes, None


def rbsp(nal: bytes | bytearray) -> bytes:
    out = bytearray()
    zeros = 0
    for value in nal[1:]:
        if zeros >= 2 and value == 3:
            zeros = 0
            continue
        out.append(value)
        zeros = zeros + 1 if value == 0 else 0
    return bytes(out)


def sei_messages(nal: bytes | bytearray) -> list[tuple[int, bytes]]:
    data = rbsp(nal)
    pos = 0
    found: list[tuple[int, bytes]] = []
    while pos < len(data) and data[pos] != 0x80:
        payload_type = 0
        while pos < len(data) and data[pos] == 0xFF:
            payload_type += 255
            pos += 1
        if pos >= len(data):
            break
        payload_type += data[pos]
        pos += 1
        payload_size = 0
        while pos < len(data) and data[pos] == 0xFF:
            payload_size += 255
            pos += 1
        if pos >= len(data):
            break
        payload_size += data[pos]
        pos += 1
        if pos + payload_size > len(data):
            break
        found.append((payload_type, data[pos : pos + payload_size]))
        pos += payload_size
    return found


def sei_types(nal: bytes | bytearray) -> list[int]:
    return [payload_type for payload_type, _ in sei_messages(nal)]


def all_boxes(boxes: list[Box]):
    for box in boxes:
        yield box
        yield from all_boxes(box.children)


def inspect_video(source: bytes | bytearray) -> dict[str, object]:
    boxes = parse_boxes(source, 0, len(source))
    if not any(box.typ == b"mdat" for box in boxes):
        raise VideoFormatError("This MP4 has no media-data (mdat) box")
    moov = next((box for box in boxes if box.typ == b"moov"), None)
    if not moov:
        raise VideoFormatError("This MP4 has no movie index (moov) box")
    embedded = 0
    embedded_labels: set[str] = set()
    codecs: list[str] = []
    for trak in (box for box in moov.children if box.typ == b"trak"):
        hdlr = path(trak, b"mdia", b"hdlr")
        stbl = path(trak, b"mdia", b"minf", b"stbl")
        if not hdlr or not stbl or bytes(source[hdlr.payload_start + 8 : hdlr.payload_start + 12]) != b"vide":
            continue
        stsd, stsz, stsc = child(stbl, b"stsd"), child(stbl, b"stsz"), child(stbl, b"stsc")
        offset_box = child(stbl, b"stco") or child(stbl, b"co64")
        if not all((stsd, stsz, stsc, offset_box)):
            continue
        codec, nal_bytes, _ = codec_details(source, stsd)
        codecs.append(codec.decode("latin1"))
        if codec not in (b"avc1", b"avc3"):
            continue
        sizes = parse_stsz(source, stsz)
        locations = sample_locations(sizes, parse_offsets(source, offset_box), parse_stsc(source, stsc))
        for offset, size in zip(locations, sizes):
            pos, end = offset, offset + size
            while pos + nal_bytes <= end:
                length = int.from_bytes(source[pos : pos + nal_bytes], "big")
                start = pos + nal_bytes
                if length <= 0 or start + length > end:
                    break
                nal = source[start : start + length]
                if nal and nal[0] & 0x1F == 6:
                    user_messages = [payload for payload_type, payload in sei_messages(nal) if payload_type == 5]
                    if user_messages:
                        embedded += 1
                        for payload in user_messages:
                            if len(payload) > 16:
                                label = payload[16:].rstrip(b"\0").decode("utf-8", "replace").strip()
                                if label and all(character.isprintable() for character in label):
                                    embedded_labels.add(label)
                pos = start + length
    metadata_boxes = sum(1 for box in all_boxes(boxes) if box.typ in METADATA_BOXES)
    return {
        "format": "MP4",
        "size": len(source),
        "codecs": codecs,
        "embedded_tags": embedded,
        "embedded_labels": sorted(embedded_labels),
        "metadata_boxes": metadata_boxes,
        "sha256": hashlib.sha256(source).hexdigest(),
    }


def clean_video(source: bytes) -> tuple[bytes, dict[str, object]]:
    before = inspect_video(source)
    data = bytearray(source)
    boxes = parse_boxes(data, 0, len(data))
    moov = next(box for box in boxes if box.typ == b"moov")
    removed_sei = 0
    scrubbed_fields = 0
    neutralized_boxes = 0

    # Neutralize optional metadata boxes without changing any byte offsets.
    for box in all_boxes(boxes):
        if box.typ in METADATA_BOXES:
            data[box.start + 4 : box.start + 8] = b"free"
            data[box.payload_start : box.end] = b"\0" * (box.end - box.payload_start)
            neutralized_boxes += 1
        elif box.typ in (b"mvhd", b"tkhd", b"mdhd") and box.size >= box.header + 12:
            p = box.payload_start
            width = 8 if data[p] == 1 else 4
            data[p + 4 : p + 4 + width * 2] = b"\0" * (width * 2)
            scrubbed_fields += 2
        elif box.typ == b"hdlr" and box.size > box.header + 24:
            p = box.payload_start + 24
            data[p : box.end] = b"\0" * (box.end - p)
            scrubbed_fields += 1

    for trak in (box for box in moov.children if box.typ == b"trak"):
        hdlr = path(trak, b"mdia", b"hdlr")
        stbl = path(trak, b"mdia", b"minf", b"stbl")
        if not hdlr or not stbl or bytes(source[hdlr.payload_start + 8 : hdlr.payload_start + 12]) != b"vide":
            continue
        stsd, stsz, stsc = child(stbl, b"stsd"), child(stbl, b"stsz"), child(stbl, b"stsc")
        offset_box = child(stbl, b"stco") or child(stbl, b"co64")
        if not all((stsd, stsz, stsc, offset_box)):
            continue
        codec, nal_bytes, compressor = codec_details(source, stsd)
        if compressor:
            data[compressor[0] : compressor[1]] = b"\0" * (compressor[1] - compressor[0])
            scrubbed_fields += 1
        if codec not in (b"avc1", b"avc3"):
            continue
        sizes = parse_stsz(source, stsz)
        locations = sample_locations(sizes, parse_offsets(source, offset_box), parse_stsc(source, stsc))
        for offset, size in zip(locations, sizes):
            pos, end = offset, offset + size
            while pos + nal_bytes <= end:
                length = int.from_bytes(source[pos : pos + nal_bytes], "big")
                start = pos + nal_bytes
                if length <= 0 or start + length > end:
                    break
                nal = source[start : start + length]
                if nal and nal[0] & 0x1F == 6 and 5 in sei_types(nal):
                    # A same-length standards-compliant filler NAL preserves all MP4 tables.
                    replacement = b"\x0c" + (b"\xff" * max(0, length - 2)) + (b"\x80" if length > 1 else b"")
                    data[start : start + length] = replacement
                    removed_sei += 1
                pos = start + length

    result = bytes(data)
    after = inspect_video(result)
    if after["embedded_tags"]:
        raise VideoFormatError("Verification found an embedded user-data tag after cleaning")
    return result, {
        "before": before,
        "after": after,
        "embedded_tags_removed": removed_sei,
        "embedded_labels_removed": before["embedded_labels"],
        "metadata_boxes_removed": neutralized_boxes,
        "fields_scrubbed": scrubbed_fields,
        "bytes_reencoded": 0,
    }


def find_ffmpeg() -> Path | None:
    configured = os.environ.get("CLEANFRAME_FFMPEG")
    if configured and Path(configured).is_file():
        return Path(configured)
    system_ffmpeg = shutil.which("ffmpeg")
    if system_ffmpeg:
        return Path(system_ffmpeg)
    bundled = sorted((PROJECT_ROOT / "vendor" / "ffmpeg").glob("**/bin/ffmpeg.exe"))
    return bundled[-1] if bundled else None


def ffmpeg_version(ffmpeg: Path) -> str:
    flags = subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0
    completed = subprocess.run(
        [str(ffmpeg), "-version"], capture_output=True, text=True, timeout=15,
        creationflags=flags, check=False,
    )
    first_line = completed.stdout.splitlines()[0] if completed.stdout else "FFmpeg"
    parts = first_line.split()
    return parts[2] if len(parts) >= 3 else "available"


def clean_video_with_ffmpeg(source: bytes) -> tuple[bytes, dict[str, object]]:
    """Targeted SEI cleaning, lossless FFmpeg remux, then a final metadata scrub."""
    first_pass, report = clean_video(source)
    ffmpeg = find_ffmpeg()
    if not ffmpeg:
        report.update(ffmpeg_remuxed=False, ffmpeg_version=None)
        return first_pass, report

    flags = subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0
    with tempfile.TemporaryDirectory(prefix="cleanframe-") as temp_dir:
        input_path = Path(temp_dir) / "input.mp4"
        output_path = Path(temp_dir) / "remuxed.mp4"
        input_path.write_bytes(first_pass)
        command = [
            str(ffmpeg), "-hide_banner", "-loglevel", "error", "-y",
            "-i", str(input_path),
            "-map", "0:v", "-map", "0:a?",
            "-map_metadata", "-1", "-map_chapters", "-1",
            "-metadata", "encoder=",
            "-c", "copy", "-movflags", "+faststart",
            str(output_path),
        ]
        completed = subprocess.run(
            command, capture_output=True, timeout=600, creationflags=flags, check=False,
        )
        if completed.returncode or not output_path.is_file():
            detail = completed.stderr.decode("utf-8", "replace").strip().splitlines()
            message = detail[-1] if detail else "FFmpeg did not produce an output file"
            raise VideoFormatError(f"FFmpeg remux failed: {message}")
        remuxed = output_path.read_bytes()

    final, final_report = clean_video(remuxed)
    report["after"] = final_report["after"]
    report["metadata_boxes_removed"] += final_report["metadata_boxes_removed"]
    report["fields_scrubbed"] += final_report["fields_scrubbed"]
    report.update(
        ffmpeg_remuxed=True,
        ffmpeg_version=ffmpeg_version(ffmpeg),
        remux_input_bytes=len(first_pass),
        remux_output_bytes=len(final),
    )
    return final, report
