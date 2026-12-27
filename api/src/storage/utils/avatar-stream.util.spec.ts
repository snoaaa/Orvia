import { NotFoundException } from '@nestjs/common';
import { Readable } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import {
  avatarMimeTypeFromKey,
  detectAvatarImageType,
  openAvatarStream,
} from './avatar-stream.util.js';

describe('AvatarStreamUtil (#393)', () => {
  it('detects PNG, JPEG, WebP, and HEIC from magic bytes', () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
    const jpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00]);
    const webp = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP')]);
    const heic = Buffer.concat([
      Buffer.from([0x00, 0x00, 0x00, 0x18]),
      Buffer.from('ftypheic'),
      Buffer.alloc(12),
    ]);

    expect(detectAvatarImageType(png)).toEqual({ mimeType: 'image/png', extension: 'png' });
    expect(detectAvatarImageType(jpg)).toEqual({ mimeType: 'image/jpeg', extension: 'jpg' });
    expect(detectAvatarImageType(webp)).toEqual({ mimeType: 'image/webp', extension: 'webp' });
    expect(detectAvatarImageType(heic)).toEqual({ mimeType: 'image/heic', extension: 'heic' });
  });

  it('rejects SVG, PDF, plain text, and empty buffers', () => {
    expect(detectAvatarImageType(Buffer.alloc(0))).toBeNull();
    expect(detectAvatarImageType(Buffer.from('<svg onload="alert(1)"></svg>'))).toBeNull();
    expect(detectAvatarImageType(Buffer.from('%PDF-1.7'))).toBeNull();
    expect(detectAvatarImageType(Buffer.from('not an image'))).toBeNull();
  });

  it('maps stored avatar extensions to safe image MIME types', () => {
    expect(avatarMimeTypeFromKey('avatars/u1/img.png')).toBe('image/png');
    expect(avatarMimeTypeFromKey('avatars/u1/img.webp')).toBe('image/webp');
    expect(avatarMimeTypeFromKey('avatars/u1/img.jpg')).toBe('image/jpeg');
  });

  it('opens an avatar stream with safe inline headers or throws 404 when absent', async () => {
    const storage = {
      getMetadata: vi.fn().mockResolvedValue({ size: 42, lastModified: new Date('2026-12-27T10:00:00Z') }),
      read: vi.fn().mockResolvedValue(Readable.from([Buffer.from('abc')])),
    } as any;

    await expect(openAvatarStream(storage, null, new Date())).rejects.toThrow(NotFoundException);

    const payload = await openAvatarStream(storage, 'avatars/u1/photo-1.png', new Date());
    expect(payload.headers).toMatchObject({
      'Content-Type': 'image/png',
      'Content-Length': 42,
      'Content-Disposition': 'inline',
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'private, no-cache',
    });
  });
});
