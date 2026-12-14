// ---- making pictures safe to embed: PDF and EPUB get only valid PNG or JPEG files ----
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { nanoid } from "nanoid";
import { findTool, run } from "./tools.js";

const MAX_PX = 2400; // 8 inches at 300 dpi; larger adds megabytes, not quality

// Identify an image by its bytes. Extensions and Content-Type headers are often wrong, and a
// mislabelled file would abort the whole PDF.
export function sniffImage(buf) {
  if (buf.length < 12) return null;
  if (buf.readUInt32BE(0) === 0x89504e47) return "png";
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "jpeg";
  const head = buf.toString("latin1", 0, 12);
  if (head.startsWith("GIF8")) return "gif";
  if (head.startsWith("RIFF") && head.endsWith("WEBP")) return "webp";
  if (/^....ftyp(avif|avis)/s.test(head)) return "avif";
  if (/^....ftyp(heic|heix|mif1)/s.test(head)) return "heic";
  if (head.startsWith("BM")) return "bmp";
  if (head.startsWith("II*\0") || head.startsWith("MM\0*")) return "tiff";
  if (/<svg[\s>]/i.test(buf.toString("utf8", 0, 4096))) return "svg";
  return null;
}

// Every PNG chunk carries a checksum. A damaged or cut-off PNG aborts the PDF engine.
function isIntactPng(buf) {
  for (let i = 8; i + 12 <= buf.length;) {
    const end = i + 8 + buf.readUInt32BE(i);
    if (end + 4 > buf.length || zlib.crc32(buf.subarray(i + 4, end)) !== buf.readUInt32BE(end)) return false;
    if (buf.toString("latin1", i + 4, i + 8) === "IEND") return true;
    i = end + 4;
  }
  return false;
}

// { width, height, rotated } from PNG/JPEG headers, without decoding the picture
function measure(buf, type) {
  if (type === "png") return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20), rotated: false };
  let rotated = false;
  for (let i = 2; i + 9 < buf.length && buf[i] === 0xff;) {
    const marker = buf[i + 1];
    const size = buf.readUInt16BE(i + 2);
    if (marker === 0xe1 && buf.toString("latin1", i + 4, i + 8) === "Exif") {
      // Phone photos are often stored sideways with an orientation tag, which LaTeX ignores
      const tiff = buf.subarray(i + 10, i + 2 + size);
      const le = tiff.toString("latin1", 0, 2) === "II";
      const u16 = o => (le ? tiff.readUInt16LE(o) : tiff.readUInt16BE(o));
      const u32 = o => (le ? tiff.readUInt32LE(o) : tiff.readUInt32BE(o));
      try {
        const ifd = u32(4);
        for (let n = 0; n < u16(ifd); n++) {
          const entry = ifd + 2 + n * 12;
          if (u16(entry) === 0x0112) rotated = u16(entry + 8) > 1;
        }
      } catch { /* malformed EXIF: treat as upright */ }
    }
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      return { width: buf.readUInt16BE(i + 7), height: buf.readUInt16BE(i + 5), rotated };
    }
    i += 2 + size;
  }
  return { width: 0, height: 0, rotated };
}

// Write image bytes into workdir as an embeddable PNG/JPEG. Returns the filename, or null when
// the data isn't a usable image.
export async function saveEmbeddableImage(buf, workdir) {
  const type = sniffImage(buf);
  if (!type) return null;
  const name = `img-${nanoid(10)}`;
  const direct = type === "jpeg" || (type === "png" && isIntactPng(buf));
  if (direct) {
    const { width, height, rotated } = measure(buf, type);
    if (!rotated && width <= MAX_PX && height <= MAX_PX) {
      const file = `${name}.${type === "png" ? "png" : "jpg"}`;
      await fs.promises.writeFile(path.join(workdir, file), buf);
      return file;
    }
  }

  const src = path.join(workdir, `${name}.src`);
  const outName = `${name}.${type === "jpeg" ? "jpg" : "png"}`;
  const out = path.join(workdir, outName);
  await fs.promises.writeFile(src, buf);
  try {
    if (type === "svg" && findTool("rsvg-convert")) {
      await run("rsvg-convert", ["--zoom", "2", "--keep-aspect-ratio", "-o", out, src], { timeoutMs: 30_000 });
    } else {
      const magick = findTool("magick") ? "magick" : "convert";
      // The "type:" prefix stops ImageMagick from guessing a different (riskier) decoder
      const args = [...(type === "svg" ? ["-density", "192", "-background", "none"] : []),
        `${type}:${src}[0]`, "-auto-orient", "-resize", `${MAX_PX}x${MAX_PX}>`, out];
      await run(magick, args, { timeoutMs: 60_000 });
    }
    return fs.existsSync(out) ? outName : null;
  } catch (err) {
    console.warn(`⚠ Could not convert ${type} image: ${err.message.split("\n")[0]}`);
    if (!direct) return null;
    await fs.promises.copyFile(src, out); // oversized or sideways, but still embeddable
    return outName;
  } finally {
    await fs.promises.rm(src, { force: true });
  }
}
