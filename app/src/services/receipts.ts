import * as DocumentPicker from 'expo-document-picker';
import { File } from 'expo-file-system';
import * as ImagePicker from 'expo-image-picker';
import { Platform } from 'react-native';

import { api } from './api';
import type { Receipt } from './types';

export type Picked = { base64: string; contentType: string };

/**
 * Whether this device snaps receipts with a camera: the phone app always, and
 * the website when it is open on a phone or tablet, where the browser can open
 * the camera app. A computer does not; it is pointed to the phone instead.
 */
export function canSnap(): boolean {
  if (Platform.OS !== 'web') return true;
  return typeof window !== 'undefined' && window.matchMedia?.('(pointer: coarse)').matches === true;
}

/** Photograph a receipt: the camera screen in the app, the phone's camera app in a phone browser. */
export async function snapWithCamera(): Promise<Picked | null> {
  if (Platform.OS === 'web') return snapInPhoneBrowser();
  const perm = await ImagePicker.requestCameraPermissionsAsync();
  if (!perm.granted) throw new Error('Camera permission is needed to snap a receipt');
  const result = await ImagePicker.launchCameraAsync({ mediaTypes: ['images'], quality: 0.6, base64: true, exif: false });
  return fromImageResult(result);
}

export async function pickFromLibrary(): Promise<Picked | null> {
  const result = await ImagePicker.launchImageLibraryAsync({ mediaTypes: ['images'], quality: 0.6, base64: true, exif: false, allowsMultipleSelection: false });
  return fromImageResult(result);
}

/** Any image or PDF file, e.g. an emailed invoice. */
export async function pickFile(): Promise<Picked | null> {
  const result = await DocumentPicker.getDocumentAsync({ type: ['image/*', 'application/pdf'], copyToCacheDirectory: true, multiple: false });
  if (result.canceled || result.assets.length === 0) return null;
  const asset = result.assets[0];
  const contentType = asset.mimeType ?? (asset.name?.toLowerCase().endsWith('.pdf') ? 'application/pdf' : 'image/jpeg');
  if (Platform.OS === 'web') {
    const blob = asset.file ?? (await (await fetch(asset.uri)).blob());
    return { base64: await blobToBase64(blob), contentType };
  }
  const base64 = await new File(asset.uri).base64();
  return { base64, contentType };
}

function fromImageResult(result: ImagePicker.ImagePickerResult): Picked | null {
  if (result.canceled || result.assets.length === 0) return null;
  const asset = result.assets[0];
  if (!asset.base64) throw new Error('Could not read the image');
  const fromDataUrl = /^data:([^;]+);base64,/.exec(asset.uri)?.[1];
  const contentType = asset.mimeType ?? fromDataUrl ?? 'image/jpeg';
  return { base64: asset.base64.replace(/^data:[^,]+,/, ''), contentType };
}

/** Web only. Asks the browser for a new photo; on a phone that opens the camera app, back camera first. Call it straight from a press. */
function snapInPhoneBrowser(): Promise<Picked | null> {
  return new Promise((resolve, reject) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = 'image/*';
    input.setAttribute('capture', 'environment');
    input.style.display = 'none';
    input.addEventListener('change', () => {
      const file = input.files?.[0];
      input.remove();
      if (!file) resolve(null);
      else photoToPicked(file).then(resolve, reject);
    });
    // Backing out of the camera without taking a photo.
    input.addEventListener('cancel', () => {
      input.remove();
      resolve(null);
    });
    document.body.appendChild(input);
    input.click();
  });
}

/**
 * Web only. A camera photo as an upload: the right way up, and no larger than
 * the print needs, so a 12-megapixel photo does not run into the upload limit.
 */
async function photoToPicked(photo: Blob, longest = 2600): Promise<Picked> {
  try {
    const bitmap = await createImageBitmap(photo, { imageOrientation: 'from-image' });
    const scale = Math.min(1, longest / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(bitmap.width * scale);
    canvas.height = Math.round(bitmap.height * scale);
    canvas.getContext('2d')?.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    bitmap.close();
    const jpeg = await new Promise<Blob | null>((done) => canvas.toBlob(done, 'image/jpeg', 0.86));
    if (jpeg) return { base64: await blobToBase64(jpeg), contentType: 'image/jpeg' };
  } catch {
    // A format the browser cannot draw: send the photo as it came.
  }
  return { base64: await blobToBase64(photo), contentType: photo.type || 'image/jpeg' };
}

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('Could not read the file'));
    reader.onload = () => resolve(String(reader.result).replace(/^data:[^,]+,/, ''));
    reader.readAsDataURL(blob);
  });
}

/** Upload and run Snap & Extract on the server. */
export function uploadReceipt(picked: Picked): Promise<Receipt> {
  return api<Receipt>('/api/v1/receipts/base64', { body: { data: picked.base64, content_type: picked.contentType } });
}
