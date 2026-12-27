export const AVATAR_MAX_BYTES = 5 * 1024 * 1024;

const ALLOWED_AVATAR_MIME_TYPES = new Set([
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp',
  'image/heic',
  'image/heif',
]);

const ALLOWED_AVATAR_EXTENSIONS = /\.(jpe?g|png|webp|heic|heif)$/i;

export interface AvatarFileValidationResult {
  valid: boolean;
  error?: string;
  isHeic: boolean;
}

/** Validates an avatar image file client-side before sending multipart upload to the API. */
export function validateAvatarFile(file: File): AvatarFileValidationResult {
  const mimeLower = (file.type || '').toLowerCase();
  const isHeic =
    mimeLower.includes('heic') || mimeLower.includes('heif') || /\.heic$/i.test(file.name);

  const mimeValid = file.type ? ALLOWED_AVATAR_MIME_TYPES.has(mimeLower) : false;
  const extValid = ALLOWED_AVATAR_EXTENSIONS.test(file.name);
  if (!mimeValid && !extValid) {
    return {
      valid: false,
      isHeic,
      error: 'Unsupported image format. Please choose a JPEG, PNG, WebP, or HEIC image.',
    };
  }

  if (file.size === 0) {
    return {
      valid: false,
      isHeic,
      error: 'The selected image file is empty.',
    };
  }

  if (file.size > AVATAR_MAX_BYTES) {
    return {
      valid: false,
      isHeic,
      error: 'Profile picture must be 5 MB or smaller.',
    };
  }

  return { valid: true, isHeic };
}

/** Derives 1–2 uppercase initials from full name or email fallback. */
export function computeUserInitials(fullName?: string | null, email?: string | null): string {
  const source = (fullName || email || 'PU').trim();
  const parts = source.split(/\s+/).filter(Boolean);
  if (parts.length >= 2) {
    return `${parts[0][0]}${parts[parts.length - 1][0]}`.toUpperCase();
  }
  return source.slice(0, 2).toUpperCase();
}
