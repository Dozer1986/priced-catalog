import { getStoredSyncCredentials } from './db';
import type { ExtractedReceipt } from './receipt';
import type { RoomClaudeRequest } from '../room/claude';
import type { RoomDesignResult, RoomQuestion } from './types';

const MAX_EDGE = 2000;
const MAX_PDF_BYTES = 5 * 1024 * 1024;

/** An image is shrunk to 2000px and JPEG; a PDF is kept as is. Throws a message fit to show. */
export async function prepareFile(file: File): Promise<{ blob: Blob; ext: 'jpg' | 'pdf' }> {
  if (file.type === 'application/pdf') {
    if (file.size > MAX_PDF_BYTES) throw new Error('That PDF is over 5 MB. Screenshot the receipt instead.');
    return { blob: file, ext: 'pdf' };
  }
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
  } catch {
    throw new Error('This browser could not open that image. Try a JPEG or PNG.');
  }
  const scale = Math.min(1, MAX_EDGE / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(bitmap.width * scale);
  canvas.height = Math.round(bitmap.height * scale);
  canvas.getContext('2d')!.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  const blob = await new Promise<Blob | null>((done) => canvas.toBlob(done, 'image/jpeg', 0.85));
  if (!blob) throw new Error('Could not shrink that image.');
  return { blob, ext: 'jpg' };
}

/** A local service sits on the sync URL's host at the given port (default 8446 for reader). */
export function readerUrl(syncUrl: string, path = '/extract', port = 8446): string {
  const u = new URL(syncUrl);
  return `${u.protocol}//${u.hostname}:${port}${path}`;
}

export async function readerFetch(
  path: string,
  body?: BodyInit,
  contentType?: string,
  service = 'receipt reader',
  port = 8446,
  method = 'POST',
): Promise<Response> {
  const creds = getStoredSyncCredentials();
  if (!creds || !creds.url.trim()) throw new Error(`Set up sync in Settings first; the ${service} uses the same login.`);
  let url: string;
  try {
    url = readerUrl(creds.url.trim(), path, port);
  } catch {
    throw new Error(`Sync URL in Settings is not valid for ${service}.`);
  }
  try {
    const login = Array.from(new TextEncoder().encode(`${creds.username}:${creds.password}`), (b) => String.fromCharCode(b)).join('');
    const headers: Record<string, string> = { Authorization: `Basic ${btoa(login)}` };
    if (contentType) headers['Content-Type'] = contentType;
    return await fetch(url, {
      method,
      headers,
      ...(body !== undefined ? { body } : {}),
    });
  } catch {
    throw new Error(`Could not reach the ${service}. Are you on the tailnet?`);
  }
}

/** Sends the receipt to the reader service (10-40 s). Throws a message fit to show. */
export async function extractReceipt(blob: Blob): Promise<ExtractedReceipt> {
  const res = await readerFetch('/extract', blob, blob.type);
  if (res.status === 401) throw new Error('The receipt reader rejected the sync login.');
  const body = (await res.json().catch(() => null)) as { receipt?: ExtractedReceipt; error?: string } | null;
  if (!res.ok || !body?.receipt) throw new Error(body?.error ?? `The receipt reader failed (${res.status}).`);
  return body.receipt;
}

async function roomReader<T>(path: '/room/questions' | '/room/design', request: RoomClaudeRequest): Promise<T> {
  const res = await readerFetch(path, JSON.stringify(request), 'application/json', 'room designer');
  if (res.status === 401) throw new Error('The room designer rejected the sync login.');
  const body = (await res.json().catch(() => null)) as (T & { error?: string }) | null;
  if (!res.ok || !body) throw new Error(body?.error ?? `The room designer failed (${res.status}).`);
  return body;
}

export async function requestRoomQuestions(request: RoomClaudeRequest): Promise<RoomQuestion[]> {
  return (await roomReader<{ questions: RoomQuestion[] }>('/room/questions', request)).questions;
}

export function requestRoomDesign(request: RoomClaudeRequest): Promise<{ model: string; design: RoomDesignResult }> {
  return roomReader('/room/design', request);
}
