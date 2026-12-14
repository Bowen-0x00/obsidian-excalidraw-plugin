/**
 * Shared font table and vertical metrics readers.
 *
 * @packageDocumentation
 */

const HEAD_UNITS_PER_EM_POSITION = 18;
const HEAD_REQUIRED_LENGTH = HEAD_UNITS_PER_EM_POSITION + 2;
const HHEA_ASCENDER_POSITION = 4;
const HHEA_DESCENDER_POSITION = 6;
const HHEA_REQUIRED_LENGTH = HHEA_DESCENDER_POSITION + 2;

const SFNT_HEADER_SIZE = 12; //ymjr
const TABLE_RECORD_SIZE = 16; //ymjr
const TABLE_OFFSET_POSITION = 8; //ymjr
const SUPPORTED_SFNT_SIGNATURES = new Set([
  0x00010000, // TrueType outlines
  0x4f54544f, // OTTO: OpenType with CFF/CFF2 outlines
  0x74727565, // true: legacy Apple TrueType
  0x74797031, // typ1: legacy OpenType wrapper
  0x74746366, //ymjr -- ttcf: TrueType Collection
]);

const isRangeAvailable = (
  byteLength: number,
  offset: number,
  length: number,
): boolean =>
  Number.isSafeInteger(offset) &&
  Number.isSafeInteger(length) &&
  offset >= 0 &&
  length >= 0 &&
  offset <= byteLength - length; //ymjr

/** Font metrics registered for Excalidraw's local font family. */
export interface FontMetrics {
  /** Raw `head.unitsPerEm` value. The narrow cast preserves uncommon values. */
  unitsPerEm: 1000 | 1024 | 2048;
  /** Raw `hhea.ascender` value. */
  ascender: number;
  /** Raw `hhea.descender` value. */
  descender: number;
  /** Unitless line height derived using the plugin's established formula. */
  lineHeight: number;
}

export function readFontTag(view: DataView, offset: number): string {
  return String.fromCharCode(...new Uint8Array(view.buffer, view.byteOffset + offset, 4));
}

export function getSfntFormat(view: DataView): "ttf" | "otf" | undefined {
  if (view.byteLength < 12) return;
  const signature = view.getUint32(0);
  if (signature === 0x00010000 || signature === 0x74727565) return "ttf";
  if (signature === 0x4f54544f || signature === 0x74797031) return "otf";
}

export function* fontTableRecords(view: DataView, woff = false, maxTables = 65535, directoryOffset = 0) {
  const header = woff ? 44 : 12;
  const recordSize = woff ? 20 : 16;
  const start = directoryOffset + header;
  if (view.byteLength < start) throw Error("Invalid font table directory");
  const count = view.getUint16(directoryOffset + (woff ? 12 : 4));
  if (!count || count > maxTables || start + count * recordSize > view.byteLength) {
    throw Error("Invalid font table directory");
  }
  for (let index = 0; index < count; index++) {
    const record = start + index * recordSize;
    const length = view.getUint32(record + (woff ? 8 : 12));
    yield {
      tag: readFontTag(view, record),
      offset: view.getUint32(record + (woff ? 4 : 8)),
      length,
      expandedLength: woff ? view.getUint32(record + 12) : length,
    };
  }
}

export function readFontTable(bytes: ArrayBuffer, offset: number, length: number): DataView {
  if (offset > bytes.byteLength - length) throw Error("Font table exceeds file bounds");
  return new DataView(bytes, offset, length);
}

/**
 * Reads the vertical metrics needed by Excalidraw from a TTF, OTF, or TTC buffer.
 *
 * @param fontData - Complete SFNT font data from a `.ttf`, `.otf`, or `.ttc` file.
 * @returns Parsed metrics, or `null` when the font is unsupported or malformed.
 * @remarks
 * Only the SFNT table directory plus `head.unitsPerEm`, `hhea.ascender`, and
 * `hhea.descender` are read. Glyph outlines, names, and layout tables are left
 * to the browser and Excalidraw, as they were never consumed by the plugin.
 */
export function getFontMetrics(fontData: ArrayBuffer): FontMetrics | null {
  const view = new DataView(fontData);
  let directoryOffset = 0;
  //ymjr -- Support TrueType Collections (.ttc) by reading the first font directory.
  if (view.byteLength >= 16 && view.getUint32(0) === 0x74746366) {
    directoryOffset = view.getUint32(12);
    if (
      !isRangeAvailable(view.byteLength, directoryOffset, SFNT_HEADER_SIZE) ||
      !getSfntFormat(new DataView(fontData, directoryOffset, SFNT_HEADER_SIZE))
    ) {
      return null;
    }
  } else if (!getSfntFormat(view)) {
    return null;
  }
  let head: DataView | undefined;
  let hhea: DataView | undefined;
  try {
    for (const {tag, offset, length} of fontTableRecords(view, false, 65535, directoryOffset)) {
      if (tag === "head") head = readFontTable(fontData, offset, length);
      if (tag === "hhea") hhea = readFontTable(fontData, offset, length);
      if (head && hhea) break;
    }
  } catch {
    return null;
  }
  return readFontMetrics(head, hhea);
}

/** Reads the same vertical metrics from uncompressed SFNT or WOFF tables. */
export function readFontMetrics(head?: DataView, hhea?: DataView): FontMetrics | null {
  if (
    !head || !hhea ||
    head.byteLength < HEAD_REQUIRED_LENGTH ||
    hhea.byteLength < HHEA_REQUIRED_LENGTH
  ) {
    return null;
  }

  const unitsPerEm = head.getUint16(HEAD_UNITS_PER_EM_POSITION);
  const ascender = hhea.getInt16(HHEA_ASCENDER_POSITION);
  const descender = hhea.getInt16(HHEA_DESCENDER_POSITION);
  // A browser can render the glyphs of a font whose hhea metrics collapse.
  // Let the caller use its fallback metrics instead of making canvas text zero-height.
  if (unitsPerEm === 0 || ascender <= descender) {
    return null;
  }

  return {
    // Excalidraw's type lists common values only; retain the font's exact value.
    unitsPerEm: unitsPerEm as FontMetrics["unitsPerEm"],
    ascender,
    descender,
    lineHeight: (ascender - descender) / unitsPerEm,
  };
}

//ymjr
/**
 * Extracts the font family name from an SFNT (TrueType/OpenType/TTC) font buffer.
 *
 * @param fontData - Complete SFNT font data from a `.ttf`, `.otf`, or `.ttc` file.
 * @returns Font family name, or `null` if unreadable.
 */
export function getFontFamilyFromBuffer(fontData: ArrayBuffer): string | null {
  if (fontData.byteLength < SFNT_HEADER_SIZE) {
    return null;
  }
  const view = new DataView(fontData);
  const sig = view.getUint32(0);
  if (!SUPPORTED_SFNT_SIGNATURES.has(sig)) {
    return null;
  }

  let baseOffset = 0;
  if (sig === 0x74746366) {
    if (view.byteLength < 16) {
      return null;
    }
    baseOffset = view.getUint32(12);
  }

  if (!isRangeAvailable(view.byteLength, baseOffset, SFNT_HEADER_SIZE)) {
    return null;
  }

  const tableCount = view.getUint16(baseOffset + 4);
  let nameOffset = -1;

  for (let index = 0; index < tableCount; index++) {
    const recordOffset = baseOffset + SFNT_HEADER_SIZE + index * TABLE_RECORD_SIZE;
    if (!isRangeAvailable(view.byteLength, recordOffset, TABLE_RECORD_SIZE)) {
      break;
    }
    const tag = readFontTag(view, recordOffset);
    if (tag === "name") {
      nameOffset = view.getUint32(recordOffset + TABLE_OFFSET_POSITION);
      break;
    }
  }

  if (nameOffset === -1 || !isRangeAvailable(view.byteLength, nameOffset, 6)) {
    return null;
  }

  const count = view.getUint16(nameOffset + 2);
  const stringOffset = nameOffset + view.getUint16(nameOffset + 4);
  if (!isRangeAvailable(view.byteLength, stringOffset, 0)) {
    return null;
  }

  let preferredName: string | null = null;
  let fallbackName: string | null = null;

  for (let i = 0; i < count; i++) {
    const record = nameOffset + 6 + i * 12;
    if (!isRangeAvailable(view.byteLength, record, 12)) {
      break;
    }
    const platformID = view.getUint16(record);
    const languageID = view.getUint16(record + 4);
    const nameID = view.getUint16(record + 6);
    const length = view.getUint16(record + 8);
    const strOffset = stringOffset + view.getUint16(record + 10);

    if (!isRangeAvailable(view.byteLength, strOffset, length)) {
      continue;
    }

    // nameID: 1 = Font Family, 4 = Full Name, 16 = Typographic Family
    if (nameID === 1 || nameID === 4 || nameID === 16) {
      let str = "";
      if (platformID === 3 || platformID === 0) {
        // UTF-16BE
        for (let b = 0; b < length; b += 2) {
          str += String.fromCharCode(view.getUint16(strOffset + b));
        }
      } else if (platformID === 1) {
        // Mac Roman / ASCII
        for (let b = 0; b < length; b++) {
          str += String.fromCharCode(view.getUint8(strOffset + b));
        }
      }
      str = str.trim();
      if (!str) {
        continue;
      }
      // Prefer English (0x0409) or Unicode font family name (1 or 16)
      if (nameID === 1 && (languageID === 0x0409 || platformID === 0)) {
        return str;
      }
      if (nameID === 1 && !preferredName) {
        preferredName = str;
      }
      if (!fallbackName) {
        fallbackName = str;
      }
    }
  }

  return preferredName || fallbackName;
}
