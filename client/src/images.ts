// Images are shrunk here before sending: the model scales anything larger down anyway (its cost
// tops out near 1024px), so 1600px keeps small print legible at a few hundred KB. Re-encoding as
// JPEG also drops EXIF data such as where a photo was taken, and turns whatever the browser can
// open (HEIC from a phone camera, GIF) into a format the server accepts.
const MAX_SIDE = 1600;
const QUALITY = 0.85;
export const MAX_ATTACHMENTS = 4;

export async function shrinkImage(file: Blob): Promise<string> {
  const bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
  const scale = Math.min(1, MAX_SIDE / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(bitmap.width * scale);
  canvas.height = Math.round(bitmap.height * scale);
  const ctx = canvas.getContext('2d')!;
  // JPEG has no transparency; without a fill, transparent screenshots turn black.
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  return canvas.toDataURL('image/jpeg', QUALITY);
}

/** The image files among pasted or dropped items. */
export const imageFiles = (files: FileList | null | undefined): File[] =>
  [...(files ?? [])].filter((f) => f.type.startsWith('image/'));

// A picture to change (the drawing card's Change it): what the image server is given is at most about a megapixel,
// like the pictures it draws, so a photo is scaled to 1024 px on its long side; a drawn picture already fits.
const CHANGE_SIDE = 1024;

/** The shape nearest a picture's own: wide, tall or square. */
export function shapeOf(width: number, height: number): 'landscape' | 'portrait' | 'square' {
  const ratio = width / height;
  return ratio > 1.15 ? 'landscape' : ratio < 1 / 1.15 ? 'portrait' : 'square';
}

/** A picture on this page (a photo's data: URL, or a drawn picture's blob: URL) as a PNG or JPEG data URL to change. */
export async function pictureToChange(url: string): Promise<string> {
  const blob = await (await fetch(url)).blob();
  const bitmap = await createImageBitmap(blob);
  try {
    if (Math.max(bitmap.width, bitmap.height) <= CHANGE_SIDE && (blob.type === 'image/png' || blob.type === 'image/jpeg')) {
      return await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.onerror = () => reject(reader.error);
        reader.readAsDataURL(blob);
      });
    }
    const scale = Math.min(1, CHANGE_SIDE / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(bitmap.width * scale);
    canvas.height = Math.round(bitmap.height * scale);
    const ctx = canvas.getContext('2d')!;
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL('image/jpeg', 0.92);
  } finally {
    bitmap.close();
  }
}
