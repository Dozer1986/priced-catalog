import type { RoomDesignPlacement, RoomDoc, RoomPlacedItem } from '../tracker/types';
import { ROOM_CATALOG } from './catalog';

export interface RoomPhotoPayload {
  type: string;
  data: string;
  tag: RoomDoc['inspiration'][number]['tag'];
  note: string;
  referenceOnly: boolean;
}

export interface RoomClaudeRequest {
  room: Omit<RoomDoc, '_attachments'>;
  photos: RoomPhotoPayload[];
}

export function appendDecision(room: RoomDoc, question: string, answer: string, date: string): RoomDoc {
  return { ...room, decisions: [...room.decisions, { question, answer, date }] };
}

/** Claude's SVG as an <img> data URL: an image can't run scripts or load anything, so no sanitizer is needed. */
export function svgImageSrc(svg: string): string {
  return `data:image/svg+xml;base64,${btoa(unescape(encodeURIComponent(svg)))}`;
}

async function blobBase64(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  }
  return btoa(binary);
}

export async function buildRoomRequest(
  room: RoomDoc,
  getAttachment: (name: string) => Promise<Blob>,
): Promise<RoomClaudeRequest> {
  const roomData = { ...room };
  delete roomData._attachments;
  const photos = await Promise.all(room.inspiration.map(async ({ attachmentName, tag, note, referenceOnly }) => {
    const blob = await getAttachment(attachmentName);
    return { type: blob.type, data: await blobBase64(blob), tag, note, referenceOnly };
  }));
  return { room: roomData, photos };
}

export function designPlacements(placements: RoomDesignPlacement[]): RoomPlacedItem[] {
  return placements.map((placement) => {
    const catalog = ROOM_CATALOG.find((item) => item.id === placement.catalogId);
    return {
      id: crypto.randomUUID(),
      catalogId: placement.catalogId,
      name: catalog?.name ?? placement.catalogId,
      category: catalog?.category ?? 'furniture',
      x: placement.x,
      y: placement.y,
      width: placement.w,
      depth: placement.d,
      height: catalog?.size.height ?? 0,
      rotation: placement.rotation,
    };
  });
}
