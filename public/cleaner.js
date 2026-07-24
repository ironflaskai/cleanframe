/**
 * Browser port of CleanFrame's targeted MP4 cleaner.
 * Removes metadata boxes and H.264 user_data_unregistered SEI without re-encoding.
 */
(function (global) {
  const CONTAINERS = new Set([
    "moov", "trak", "mdia", "minf", "stbl", "edts", "dinf",
    "mvex", "moof", "traf", "mfra", "sinf", "schi", "udta",
    "ilst", "iprp", "ipco",
  ]);
  const METADATA_BOXES = new Set(["udta", "meta", "uuid", "XMP_", "xml ", "meco", "mere"]);

  class VideoFormatError extends Error {
    constructor(message) {
      super(message);
      this.name = "VideoFormatError";
    }
  }

  function u16(view, off) {
    return view.getUint16(off, false);
  }

  function u32(view, off) {
    return view.getUint32(off, false);
  }

  function u64(view, off) {
    const hi = view.getUint32(off, false);
    const lo = view.getUint32(off + 4, false);
    return hi * 2 ** 32 + lo;
  }

  function typeAt(bytes, off) {
    return String.fromCharCode(bytes[off], bytes[off + 1], bytes[off + 2], bytes[off + 3]);
  }

  function parseBoxes(bytes, view, start, end) {
    const boxes = [];
    let pos = start;
    while (pos + 8 <= end) {
      let size = u32(view, pos);
      const typ = typeAt(bytes, pos + 4);
      let header = 8;
      if (size === 1) {
        if (pos + 16 > end) throw new VideoFormatError("Truncated extended MP4 box");
        size = u64(view, pos + 8);
        header = 16;
      } else if (size === 0) {
        size = end - pos;
      }
      if (size < header || pos + size > end) {
        throw new VideoFormatError(`Invalid MP4 box ${typ} at byte ${pos}`);
      }
      const box = { start: pos, size, header, typ, children: [] };
      box.payloadStart = pos + header;
      box.end = pos + size;
      const childStart = box.payloadStart + (typ === "meta" ? 4 : 0);
      if (CONTAINERS.has(typ) || typ === "meta") {
        box.children = parseBoxes(bytes, view, childStart, box.end);
      }
      boxes.push(box);
      pos = box.end;
    }
    if (pos !== end) {
      for (let i = pos; i < end; i += 1) {
        if (bytes[i] !== 0) throw new VideoFormatError("Unexpected bytes between MP4 boxes");
      }
    }
    return boxes;
  }

  function child(box, typ) {
    return box.children.find((item) => item.typ === typ) || null;
  }

  function path(box, ...types) {
    let current = box;
    for (const typ of types) {
      current = current ? child(current, typ) : null;
    }
    return current;
  }

  function* allBoxes(boxes) {
    for (const box of boxes) {
      yield box;
      yield* allBoxes(box.children);
    }
  }

  function parseStsz(view, box) {
    const p = box.payloadStart;
    const sampleSize = u32(view, p + 4);
    const count = u32(view, p + 8);
    if (sampleSize) return Array(count).fill(sampleSize);
    if (p + 12 + count * 4 > box.end) throw new VideoFormatError("Truncated sample-size table");
    const sizes = [];
    for (let i = 0; i < count; i += 1) sizes.push(u32(view, p + 12 + i * 4));
    return sizes;
  }

  function parseOffsets(view, box) {
    const p = box.payloadStart;
    const count = u32(view, p + 4);
    const wide = box.typ === "co64";
    if (p + 8 + count * (wide ? 8 : 4) > box.end) throw new VideoFormatError("Truncated chunk-offset table");
    const offsets = [];
    for (let i = 0; i < count; i += 1) {
      offsets.push(wide ? u64(view, p + 8 + i * 8) : u32(view, p + 8 + i * 4));
    }
    return offsets;
  }

  function parseStsc(view, box) {
    const p = box.payloadStart;
    const count = u32(view, p + 4);
    if (p + 8 + count * 12 > box.end) throw new VideoFormatError("Truncated sample-to-chunk table");
    const rules = [];
    for (let i = 0; i < count; i += 1) {
      const o = p + 8 + i * 12;
      rules.push([u32(view, o), u32(view, o + 4), u32(view, o + 8)]);
    }
    return rules;
  }

  function sampleLocations(sizes, offsets, rules) {
    if (!rules.length && sizes.length) throw new VideoFormatError("Missing sample-to-chunk mapping");
    const locations = [];
    let sampleIndex = 0;
    let ruleIndex = 0;
    for (let chunkNumber = 1; chunkNumber <= offsets.length; chunkNumber += 1) {
      while (ruleIndex + 1 < rules.length && chunkNumber >= rules[ruleIndex + 1][0]) ruleIndex += 1;
      let cursor = offsets[chunkNumber - 1];
      for (let n = 0; n < rules[ruleIndex][1]; n += 1) {
        if (sampleIndex >= sizes.length) throw new VideoFormatError("Sample table points beyond its size list");
        locations.push(cursor);
        cursor += sizes[sampleIndex];
        sampleIndex += 1;
      }
    }
    if (sampleIndex !== sizes.length) throw new VideoFormatError("Sample mapping is incomplete");
    return locations;
  }

  function codecDetails(bytes, view, stsd) {
    const p = stsd.payloadStart;
    if (u32(view, p + 4) < 1) return { codec: "", nalBytes: 4, compressor: null };
    const entry = p + 8;
    const size = u32(view, entry);
    const codec = typeAt(bytes, entry + 4);
    if (size < 8 || entry + size > stsd.end) throw new VideoFormatError("Invalid codec description");
    let nalBytes = 4;
    let compressor = null;
    if (codec === "avc1" || codec === "avc3") {
      compressor = [entry + 50, entry + 82];
      const slice = bytes.subarray(entry, entry + size);
      let marker = -1;
      for (let i = 0; i + 4 <= slice.length; i += 1) {
        if (slice[i] === 0x61 && slice[i + 1] === 0x76 && slice[i + 2] === 0x63 && slice[i + 3] === 0x43) {
          marker = i;
          break;
        }
      }
      if (marker >= 4 && entry + marker + 9 <= entry + size) {
        nalBytes = (bytes[entry + marker + 8] & 3) + 1;
      }
    }
    return { codec, nalBytes, compressor };
  }

  function rbsp(nal) {
    const out = [];
    let zeros = 0;
    for (let i = 1; i < nal.length; i += 1) {
      const value = nal[i];
      if (zeros >= 2 && value === 3) {
        zeros = 0;
        continue;
      }
      out.push(value);
      zeros = value === 0 ? zeros + 1 : 0;
    }
    return out;
  }

  function seiMessages(nal) {
    const data = rbsp(nal);
    let pos = 0;
    const found = [];
    while (pos < data.length && data[pos] !== 0x80) {
      let payloadType = 0;
      while (pos < data.length && data[pos] === 0xff) {
        payloadType += 255;
        pos += 1;
      }
      if (pos >= data.length) break;
      payloadType += data[pos];
      pos += 1;
      let payloadSize = 0;
      while (pos < data.length && data[pos] === 0xff) {
        payloadSize += 255;
        pos += 1;
      }
      if (pos >= data.length) break;
      payloadSize += data[pos];
      pos += 1;
      if (pos + payloadSize > data.length) break;
      found.push([payloadType, data.slice(pos, pos + payloadSize)]);
      pos += payloadSize;
    }
    return found;
  }

  function decodeLabel(payload) {
    if (payload.length <= 16) return null;
    const textBytes = payload.slice(16);
    let end = textBytes.length;
    while (end > 0 && textBytes[end - 1] === 0) end -= 1;
    let label = "";
    for (let i = 0; i < end; i += 1) {
      const code = textBytes[i];
      if (code < 32 || code > 126) return null;
      label += String.fromCharCode(code);
    }
    label = label.trim();
    return label || null;
  }

  async function sha256Hex(bytes) {
    const digest = await crypto.subtle.digest("SHA-256", bytes);
    return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
  }

  function inspectVideoSync(bytes) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const boxes = parseBoxes(bytes, view, 0, bytes.length);
    if (![...allBoxes(boxes)].some((box) => box.typ === "mdat")) {
      throw new VideoFormatError("This MP4 has no media-data (mdat) box");
    }
    const moov = boxes.find((box) => box.typ === "moov");
    if (!moov) throw new VideoFormatError("This MP4 has no movie index (moov) box");

    let embedded = 0;
    const embeddedLabels = new Set();
    const codecs = [];

    for (const trak of moov.children.filter((box) => box.typ === "trak")) {
      const hdlr = path(trak, "mdia", "hdlr");
      const stbl = path(trak, "mdia", "minf", "stbl");
      if (!hdlr || !stbl) continue;
      const handler = typeAt(bytes, hdlr.payloadStart + 8);
      if (handler !== "vide") continue;
      const stsd = child(stbl, "stsd");
      const stsz = child(stbl, "stsz");
      const stsc = child(stbl, "stsc");
      const offsetBox = child(stbl, "stco") || child(stbl, "co64");
      if (!stsd || !stsz || !stsc || !offsetBox) continue;
      const { codec, nalBytes } = codecDetails(bytes, view, stsd);
      codecs.push(codec);
      if (codec !== "avc1" && codec !== "avc3") continue;
      const sizes = parseStsz(view, stsz);
      const locations = sampleLocations(sizes, parseOffsets(view, offsetBox), parseStsc(view, stsc));
      for (let i = 0; i < locations.length; i += 1) {
        let pos = locations[i];
        const end = pos + sizes[i];
        while (pos + nalBytes <= end) {
          let length = 0;
          for (let b = 0; b < nalBytes; b += 1) length = (length << 8) | bytes[pos + b];
          const start = pos + nalBytes;
          if (length <= 0 || start + length > end) break;
          const nal = bytes.subarray(start, start + length);
          if (nal.length && (nal[0] & 0x1f) === 6) {
            const userMessages = seiMessages(nal).filter(([payloadType]) => payloadType === 5).map(([, payload]) => payload);
            if (userMessages.length) {
              embedded += 1;
              for (const payload of userMessages) {
                const label = decodeLabel(payload);
                if (label) embeddedLabels.add(label);
              }
            }
          }
          pos = start + length;
        }
      }
    }

    let metadataBoxes = 0;
    for (const box of allBoxes(boxes)) {
      if (METADATA_BOXES.has(box.typ)) metadataBoxes += 1;
    }

    return {
      format: "MP4",
      size: bytes.length,
      codecs,
      embedded_tags: embedded,
      embedded_labels: [...embeddedLabels].sort(),
      metadata_boxes: metadataBoxes,
    };
  }

  function cleanVideoSync(sourceBytes) {
    const before = inspectVideoSync(sourceBytes);
    const data = new Uint8Array(sourceBytes);
    const view = new DataView(data.buffer);
    const boxes = parseBoxes(data, view, 0, data.length);
    const moov = boxes.find((box) => box.typ === "moov");
    let removedSei = 0;
    let scrubbedFields = 0;
    let neutralizedBoxes = 0;

    for (const box of allBoxes(boxes)) {
      if (METADATA_BOXES.has(box.typ)) {
        data[box.start + 4] = 0x66; // f
        data[box.start + 5] = 0x72; // r
        data[box.start + 6] = 0x65; // e
        data[box.start + 7] = 0x65; // e
        data.fill(0, box.payloadStart, box.end);
        neutralizedBoxes += 1;
      } else if ((box.typ === "mvhd" || box.typ === "tkhd" || box.typ === "mdhd") && box.size >= box.header + 12) {
        const p = box.payloadStart;
        const width = data[p] === 1 ? 8 : 4;
        data.fill(0, p + 4, p + 4 + width * 2);
        scrubbedFields += 2;
      } else if (box.typ === "hdlr" && box.size > box.header + 24) {
        const p = box.payloadStart + 24;
        data.fill(0, p, box.end);
        scrubbedFields += 1;
      }
    }

    for (const trak of moov.children.filter((box) => box.typ === "trak")) {
      const hdlr = path(trak, "mdia", "hdlr");
      const stbl = path(trak, "mdia", "minf", "stbl");
      if (!hdlr || !stbl) continue;
      if (typeAt(data, hdlr.payloadStart + 8) !== "vide") continue;
      const stsd = child(stbl, "stsd");
      const stsz = child(stbl, "stsz");
      const stsc = child(stbl, "stsc");
      const offsetBox = child(stbl, "stco") || child(stbl, "co64");
      if (!stsd || !stsz || !stsc || !offsetBox) continue;
      const { codec, nalBytes, compressor } = codecDetails(data, view, stsd);
      if (compressor) {
        data.fill(0, compressor[0], compressor[1]);
        scrubbedFields += 1;
      }
      if (codec !== "avc1" && codec !== "avc3") continue;
      const sizes = parseStsz(view, stsz);
      const locations = sampleLocations(sizes, parseOffsets(view, offsetBox), parseStsc(view, stsc));
      for (let i = 0; i < locations.length; i += 1) {
        let pos = locations[i];
        const end = pos + sizes[i];
        while (pos + nalBytes <= end) {
          let length = 0;
          for (let b = 0; b < nalBytes; b += 1) length = (length << 8) | data[pos + b];
          const start = pos + nalBytes;
          if (length <= 0 || start + length > end) break;
          const nal = data.subarray(start, start + length);
          if (nal.length && (nal[0] & 0x1f) === 6) {
            const types = seiMessages(nal).map(([payloadType]) => payloadType);
            if (types.includes(5)) {
              const replacement = new Uint8Array(length);
              replacement[0] = 0x0c;
              for (let j = 1; j < length - 1; j += 1) replacement[j] = 0xff;
              if (length > 1) replacement[length - 1] = 0x80;
              data.set(replacement, start);
              removedSei += 1;
            }
          }
          pos = start + length;
        }
      }
    }

    const after = inspectVideoSync(data);
    if (after.embedded_tags) {
      throw new VideoFormatError("Verification found an embedded user-data tag after cleaning");
    }
    return {
      bytes: data,
      report: {
        before,
        after,
        embedded_tags_removed: removedSei,
        embedded_labels_removed: before.embedded_labels,
        metadata_boxes_removed: neutralizedBoxes,
        fields_scrubbed: scrubbedFields,
        bytes_reencoded: 0,
        ffmpeg_remuxed: false,
        mode: "browser",
      },
    };
  }

  async function inspectVideo(buffer) {
    const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
    const report = inspectVideoSync(bytes);
    report.sha256 = await sha256Hex(bytes);
    return report;
  }

  async function cleanVideo(buffer) {
    const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
    const result = cleanVideoSync(bytes);
    result.report.after.sha256 = await sha256Hex(result.bytes);
    result.report.before.sha256 = await sha256Hex(bytes);
    return result;
  }

  global.CleanFrame = { inspectVideo, cleanVideo, VideoFormatError };
})(typeof window !== "undefined" ? window : globalThis);
