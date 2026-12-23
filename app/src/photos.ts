import { api } from './api';

export const MAX_PHOTOS = 5;
export const photoUrl = (name: string) => `/api/photos/${name}`;

/** Makes the photo smaller. Drawing it again also removes hidden data, such as where it was taken. */
async function shrink(file: File, maxSide = 1600): Promise<Blob> {
  const image = await createImageBitmap(file).catch(() => {
    throw new Error(`"${file.name}" could not be opened as a photo. Please use JPEG, PNG or WebP.`);
  });
  const scale = Math.min(1, maxSide / Math.max(image.width, image.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(image.width * scale));
  canvas.height = Math.max(1, Math.round(image.height * scale));
  const context = canvas.getContext('2d')!;
  context.fillStyle = '#fff'; // JPEG has no transparency
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.drawImage(image, 0, 0, canvas.width, canvas.height);
  image.close();
  return new Promise((resolve, reject) =>
    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('The photo could not be read'))), 'image/jpeg', 0.85),
  );
}

export async function uploadPhoto(file: File): Promise<string> {
  const { photo } = await api<{ photo: string }>('/photos', { method: 'POST', body: await shrink(file) });
  return photo;
}
