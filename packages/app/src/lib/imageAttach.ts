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
/**
 * Through the hosted relay every frame is capped at 256 KB, and a bigger one
 * closes the connection. A daemon reached that way says images_relay in its
 * hello; the phone then refuses anything over 128 KB before sending
 * (the daemon's image-diagnosis.ts RELAY_MAX_IMAGE_BYTES).
 */
export const FEATURE_IMAGES_RELAY = 'images_relay';
export const RELAY_MAX_IMAGE_BYTES = 128 * 1024;
export const RELAY_IMAGE_REFUSAL =
  'This phone reaches the server through the relay, which carries images up to 128 KB. Send a smaller image, or connect on the same network for images up to 5 MB.';

export interface ImageAttachment {
  mime: 'image/png' | 'image/jpeg';
  data: string;
}

export function checkAttachment(mime: string, data: string, viaRelay = false): { ok: true; image: ImageAttachment } | { ok: false; reason: string } {
  if (mime !== 'image/png' && mime !== 'image/jpeg') return { ok: false, reason: 'Only PNG and JPEG images can be sent.' };
  if (typeof data !== 'string' || data === '') return { ok: false, reason: 'The image is empty.' };
  if (data.length > Math.ceil(MAX_IMAGE_BYTES / 3) * 4) return { ok: false, reason: 'The image is over 5 MB.' };
  if (viaRelay && data.length > Math.ceil(RELAY_MAX_IMAGE_BYTES / 3) * 4) return { ok: false, reason: RELAY_IMAGE_REFUSAL };
  if (!new RegExp('^[A-Za-z0-9+/]+={0,2}$').test(data)) return { ok: false, reason: 'The image data is not base64.' };
  const looksPng = data.startsWith('iVBORw0KGgo');
  const looksJpeg = data.startsWith('/9j/');
  if ((mime === 'image/png' && !looksPng) || (mime === 'image/jpeg' && !looksJpeg)) return { ok: false, reason: 'The image type does not match its contents.' };
  return { ok: true, image: { mime, data } };
}
