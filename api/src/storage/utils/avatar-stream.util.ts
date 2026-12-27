import { HttpStatus, NotFoundException } from '@nestjs/common';
import type { Response } from 'express';
import * as path from 'node:path';
import type { Readable } from 'node:stream';
import type { StorageService } from '../storage.service.js';

export const AVATAR_MAX_FILE_SIZE_BYTES = 5 * 1024 * 1024; // 5 MB

export type AvatarMimeType = 'image/jpeg' | 'image/png' | 'image/webp' | 'image/heic';
export type AvatarExtension = 'jpg' | 'png' | 'webp' | 'heic';

export interface DetectedAvatarType {
  mimeType: AvatarMimeType;
  extension: AvatarExtension;
}

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG_MAGIC = Buffer.from([0xff, 0xd8, 0xff]);
const FTYP_BOX = Buffer.from('ftyp');
const HEIC_BRANDS = new Set(['heic', 'heix', 'heim', 'heis', 'mif1', 'msf1', 'hevc', 'hevx']);

/**
 * Detects an uploaded profile image format strictly from binary magic bytes (#393).
 * Allows JPEG, PNG, WebP, and HEIC/HEIF; refuses SVG/HTML/executables/documents.
 */
export function detectAvatarImageType(buffer: Buffer): DetectedAvatarType | null {
  if (!buffer || buffer.length < 4) {
    return null;
  }

  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(PNG_MAGIC)) {
    return { mimeType: 'image/png', extension: 'png' };
  }

  if (buffer.length >= 3 && buffer.subarray(0, 3).equals(JPEG_MAGIC)) {
    return { mimeType: 'image/jpeg', extension: 'jpg' };
  }

  if (
    buffer.length >= 12 &&
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return { mimeType: 'image/webp', extension: 'webp' };
  }

  if (buffer.length >= 12 && buffer.subarray(4, 8).equals(FTYP_BOX)) {
    const boxSize = buffer.readUInt32BE(0);
    const majorBrand = buffer.subarray(8, 12).toString('latin1').toLowerCase().trim();
    if (HEIC_BRANDS.has(majorBrand)) {
      return { mimeType: 'image/heic', extension: 'heic' };
    }
    const scanLimit = Math.min(boxSize > 0 ? boxSize : buffer.length, buffer.length, 64);
    for (let offset = 12; offset + 4 <= scanLimit; offset += 4) {
      const brand = buffer.subarray(offset, offset + 4).toString('latin1').toLowerCase().trim();
      if (HEIC_BRANDS.has(brand)) {
        return { mimeType: 'image/heic', extension: 'heic' };
      }
    }
  }

  return null;
}

/** Resolves the HTTP Content-Type header from a stored avatar key extension. */
export function avatarMimeTypeFromKey(key: string): string {
  switch (path.extname(key).toLowerCase()) {
    case '.png':
      return 'image/png';
    case '.webp':
      return 'image/webp';
    case '.jpg':
    case '.jpeg':
    default:
      return 'image/jpeg';
  }
}

export interface AvatarStreamPayload {
  stream: Readable;
  headers: Record<string, string | number>;
}

/** Opens a readable stream and safe HTTP response headers for a stored profile image. */
export async function openAvatarStream(
  storage: StorageService,
  avatarKey: string | null | undefined,
  updatedAt: Date,
): Promise<AvatarStreamPayload> {
  if (!avatarKey) {
    throw new NotFoundException('Profile picture not found');
  }

  const metadata = await storage.getMetadata(avatarKey);
  const stream = await storage.read(avatarKey);
  const etagToken = path.basename(avatarKey);

  return {
    stream,
    headers: {
      'Content-Type': avatarMimeTypeFromKey(avatarKey),
      'Content-Length': metadata.size,
      'Content-Disposition': 'inline',
      'X-Content-Type-Options': 'nosniff',
      ETag: `"${etagToken}"`,
      'Last-Modified': (metadata.lastModified ?? updatedAt).toUTCString(),
      'Cache-Control': 'private, no-cache',
    },
  };
}

/** Streams an avatar binary response to Express with safe disconnect cleanup. */
export function pipeAvatarStream(res: Response, payload: AvatarStreamPayload): void {
  res.status(HttpStatus.OK);
  for (const [key, value] of Object.entries(payload.headers)) {
    res.setHeader(key, value);
  }

  res.on('close', () => {
    payload.stream.destroy();
  });

  payload.stream.on('error', (err) => {
    if (!res.headersSent) {
      res.status(HttpStatus.INTERNAL_SERVER_ERROR).end();
    }
    payload.stream.destroy(err);
  });

  payload.stream.pipe(res);
}
