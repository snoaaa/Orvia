import { BadRequestException, PayloadTooLargeException } from '@nestjs/common';
import type { UploadedFile } from '../../documents/interfaces/index.js';
import type { AntivirusService } from '../../documents/services/antivirus.service.js';
import type { ImageConversionService } from '../../documents/services/image-conversion.service.js';
import { detectAvatarImageType } from '../../storage/utils/avatar-stream.util.js';
import { AR_IMAGE_MAX_BYTES } from '../constants/ar.constants.js';

export interface PreparedArImage {
  buffer: Buffer;
  mimeType: string;
  extension: string;
}

/**
 * Validates an image uploaded for AR (fiche reference image, intervention photo): presence, size, magic bytes
 * (JPEG/PNG/WebP/HEIC), antivirus scan, and HEIC conversion to JPEG like profile avatars (#393).
 */
export async function prepareArImage(
  file: UploadedFile | undefined,
  antivirus: AntivirusService,
  conversion: ImageConversionService,
): Promise<PreparedArImage> {
  if (!file || !file.buffer || file.buffer.length === 0) {
    throw new BadRequestException('An image file must be uploaded under the "file" field');
  }
  if (file.buffer.length > AR_IMAGE_MAX_BYTES) {
    throw new PayloadTooLargeException(
      `Image size (${file.buffer.length} bytes) exceeds the maximum allowed size of ${Math.round(AR_IMAGE_MAX_BYTES / (1024 * 1024))} MB`,
    );
  }
  const detected = detectAvatarImageType(file.buffer);
  if (!detected) {
    throw new BadRequestException('Unsupported image format. Allowed formats: JPEG, PNG, WebP, and HEIC.');
  }
  const scan = await antivirus.scanBuffer(file.buffer);
  if (scan.isInfected) {
    throw new BadRequestException(`Malware detected: image is infected with ${scan.virusName ?? 'unknown'}`);
  }
  if (detected.mimeType === 'image/heic') {
    const converted = await conversion.prepareImageForOcr(file.buffer, detected.mimeType);
    return { buffer: converted.buffer, mimeType: converted.mimeType, extension: converted.extension };
  }
  return { buffer: file.buffer, mimeType: detected.mimeType, extension: detected.extension };
}
