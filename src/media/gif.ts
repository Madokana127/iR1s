export type GifFirstFrameResult =
  | {
      readonly ok: true;
      readonly bytes: Buffer;
      readonly isAnimated: boolean;
    }
  | {
      readonly ok: false;
      readonly reason: string;
    };

const MAX_GIF_BLOCKS = 100_000;
const MAX_GIF_SUB_BLOCKS = 1_000_000;
const GIF_TRAILER_BYTE = 0x3b;
const GIF_EXT_INTRODUCER = 0x21;
const GIF_IMAGE_SEPARATOR = 0x2c;

function hasGifHeader(bytes: Buffer): boolean {
  if (bytes.byteLength < 13) {
    return false;
  }
  const h = bytes.subarray(0, 6).toString('ascii');
  return h === 'GIF87a' || h === 'GIF89a';
}

function skipGifSubBlocks(
  bytes: Buffer,
  startPos: number,
):
  | { readonly ok: true; readonly nextPos: number }
  | { readonly ok: false; readonly reason: string } {
  let pos = startPos;
  let subBlocks = 0;
  while (subBlocks < MAX_GIF_SUB_BLOCKS) {
    if (pos >= bytes.byteLength) {
      return { ok: false, reason: 'gif_truncated_sub_block' };
    }
    const subLen = bytes[pos]!;
    pos += 1;
    if (subLen === 0) {
      return { ok: true, nextPos: pos };
    }
    if (pos + subLen > bytes.byteLength) {
      return { ok: false, reason: 'gif_truncated_sub_block_payload' };
    }
    pos += subLen;
    subBlocks += 1;
  }
  return { ok: false, reason: 'gif_sub_block_limit_exceeded' };
}

/**
 * Pure-TS bounded GIF87a/89a block walker for untrusted inputs.
 *
 * - Single-frame GIFs pass through intact (trimmed to trailer `0x3B`).
 * - Animated (multi-frame) GIFs are cut immediately after the first frame
 *   (header + LSD + optional GCT + pre-frame extensions + first image descriptor
 *   + optional LCT + LZW min code size + data sub-blocks) with trailer `0x3B` appended.
 * - Truncated or malformed inputs fail cleanly with `{ ok: false }` and never throw.
 */
export function extractGifFirstFrame(bytes: Buffer): GifFirstFrameResult {
  if (!hasGifHeader(bytes)) {
    return { ok: false, reason: 'gif_invalid_or_truncated_header' };
  }

  // Logical Screen Descriptor occupies bytes [6..12]; packed field is at byte 10.
  let pos = 13;
  const lsdPacked = bytes[10]!;
  if ((lsdPacked & 0x80) !== 0) {
    const gctSize = 3 * (1 << ((lsdPacked & 0x07) + 1));
    if (pos + gctSize > bytes.byteLength) {
      return { ok: false, reason: 'gif_truncated_global_color_table' };
    }
    pos += gctSize;
  }

  let firstFrameEnd = -1;
  let blockCount = 0;

  while (blockCount < MAX_GIF_BLOCKS) {
    if (pos >= bytes.byteLength) {
      return { ok: false, reason: 'gif_truncated_before_frame' };
    }
    const intro = bytes[pos]!;
    pos += 1;
    blockCount += 1;

    if (intro === GIF_TRAILER_BYTE) {
      return { ok: false, reason: 'gif_no_image_frames' };
    }

    if (intro === GIF_EXT_INTRODUCER) {
      if (pos >= bytes.byteLength) {
        return { ok: false, reason: 'gif_truncated_extension_label' };
      }
      pos += 1; // Extension label
      const extSkip = skipGifSubBlocks(bytes, pos);
      if (!extSkip.ok) {
        return extSkip;
      }
      pos = extSkip.nextPos;
      continue;
    }

    if (intro === GIF_IMAGE_SEPARATOR) {
      if (pos + 9 > bytes.byteLength) {
        return { ok: false, reason: 'gif_truncated_image_descriptor' };
      }
      const imgPacked = bytes[pos + 8]!;
      pos += 9;

      if ((imgPacked & 0x80) !== 0) {
        const lctSize = 3 * (1 << ((imgPacked & 0x07) + 1));
        if (pos + lctSize > bytes.byteLength) {
          return { ok: false, reason: 'gif_truncated_local_color_table' };
        }
        pos += lctSize;
      }

      if (pos >= bytes.byteLength) {
        return { ok: false, reason: 'gif_truncated_lzw_min_code_size' };
      }
      const lzwMinCodeSize = bytes[pos]!;
      pos += 1;
      if (lzwMinCodeSize < 2 || lzwMinCodeSize > 11) {
        return { ok: false, reason: 'gif_invalid_lzw_min_code_size' };
      }

      const dataSkip = skipGifSubBlocks(bytes, pos);
      if (!dataSkip.ok) {
        return dataSkip;
      }
      pos = dataSkip.nextPos;
      firstFrameEnd = pos;
      break;
    }

    return { ok: false, reason: 'gif_unknown_block_introducer' };
  }

  if (firstFrameEnd <= 0) {
    return { ok: false, reason: 'gif_block_limit_exceeded' };
  }

  // Inspect blocks following frame 1 to distinguish single-frame vs animated GIFs.
  while (blockCount < MAX_GIF_BLOCKS) {
    if (pos >= bytes.byteLength) {
      return { ok: false, reason: 'gif_missing_trailer' };
    }
    const intro = bytes[pos]!;
    pos += 1;
    blockCount += 1;

    if (intro === GIF_TRAILER_BYTE) {
      return {
        ok: true,
        bytes: bytes.subarray(0, pos),
        isAnimated: false,
      };
    }

    if (intro === GIF_EXT_INTRODUCER) {
      if (pos >= bytes.byteLength) {
        return { ok: false, reason: 'gif_truncated_trailing_extension' };
      }
      pos += 1;
      const extSkip = skipGifSubBlocks(bytes, pos);
      if (!extSkip.ok) {
        return extSkip;
      }
      pos = extSkip.nextPos;
      continue;
    }

    if (intro === GIF_IMAGE_SEPARATOR) {
      if (pos + 9 > bytes.byteLength) {
        return { ok: false, reason: 'gif_truncated_second_frame_descriptor' };
      }
      const cut = Buffer.allocUnsafe(firstFrameEnd + 1);
      bytes.copy(cut, 0, 0, firstFrameEnd);
      cut[firstFrameEnd] = GIF_TRAILER_BYTE;
      return {
        ok: true,
        bytes: cut,
        isAnimated: true,
      };
    }

    return { ok: false, reason: 'gif_unknown_trailing_block' };
  }

  return { ok: false, reason: 'gif_block_limit_exceeded' };
}
