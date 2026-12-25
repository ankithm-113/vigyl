/**
 * Part 3, feature 164: an image attached to a request. The daemon checks it
 * again from its bytes (image-diagnosis.ts); this is the phone's early
 * refusal, so a 20 MB photo is not uploaded only to be turned away.
 *
 * PNG or JPEG, at most 5 MB, recognised by the first bytes of the base64
 * (a PNG starts "iVBORw0KGgo", a JPEG "/9j/"). The frame field is `image`.
 */
export const FEATURE_IMAGES = 'images';
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

export interface ImageAttachment {
  mime: 'image/png' | 'image/jpeg';
  data: string;
}

export function checkAttachment(mime: string, data: string): { ok: true; image: ImageAttachment } | { ok: false; reason: string } {
  if (mime !== 'image/png' && mime !== 'image/jpeg') return { ok: false, reason: 'Only PNG and JPEG images can be sent.' };
  if (typeof data !== 'string' || data === '') return { ok: false, reason: 'The image is empty.' };
  if (data.length > Math.ceil(MAX_IMAGE_BYTES / 3) * 4) return { ok: false, reason: 'The image is over 5 MB.' };
  if (!new RegExp('^[A-Za-z0-9+/]+={0,2}$').test(data)) return { ok: false, reason: 'The image data is not base64.' };
  const looksPng = data.startsWith('iVBORw0KGgo');
  const looksJpeg = data.startsWith('/9j/');
  if ((mime === 'image/png' && !looksPng) || (mime === 'image/jpeg' && !looksJpeg)) return { ok: false, reason: 'The image type does not match its contents.' };
  return { ok: true, image: { mime, data } };
}
