import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { config } from '../config.js';
import { AppError } from '../errors.js';
import { MAX_PHOTOS } from './options.js';

const MIME = { jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp' } as const;
type Kind = keyof typeof MIME;

/** We choose the names, so a name can never point outside the photo folder. */
export const photoName = z.string().regex(/^[0-9a-f-]{36}\.(jpg|png|webp)$/, 'is not a valid photo');
export const photoList = z.array(photoName).max(MAX_PHOTOS);

export const mimeOf = (name: string) => MIME[name.split('.')[1] as Kind];
export const photoPath = (name: string) => path.join(path.resolve(config.UPLOAD_DIR), name);

/** Looks at the first bytes, because a file name or content type can lie. */
export function imageKind(data: Buffer): Kind | null {
  if (data.length < 12) return null;
  if (data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return 'jpg';
  if (data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  if (data.toString('latin1', 0, 4) === 'RIFF' && data.toString('latin1', 8, 12) === 'WEBP') return 'webp';
  return null;
}

export async function savePhoto(data: unknown): Promise<string> {
  const kind = Buffer.isBuffer(data) ? imageKind(data) : null;
  if (!kind) throw new AppError(400, 'not_a_photo', 'Please upload a JPEG, PNG or WebP photo');
  const name = `${randomUUID()}.${kind}`;
  await mkdir(config.UPLOAD_DIR, { recursive: true });
  // Write first, rename after: the other server never sees half a photo.
  await writeFile(`${photoPath(name)}.part`, data as Buffer);
  await rename(`${photoPath(name)}.part`, photoPath(name));
  return name;
}

export async function loadPhoto(name: string): Promise<{ mime: string; base64: string }> {
  try {
    return { mime: mimeOf(name), base64: (await readFile(photoPath(name))).toString('base64') };
  } catch {
    throw new AppError(400, 'photo_missing', 'A photo was not found. Please upload it again.');
  }
}
