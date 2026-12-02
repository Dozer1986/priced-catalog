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
  catalog: { id: string; name: string; category: string; w: number; d: number; h: number }[];
  room: Omit<RoomDoc, '_attachments'>;
  photos: RoomPhotoPayload[];
}

export function appendDecision(room: RoomDoc, question: string, answer: string, date: string): RoomDoc {
  return { ...room, decisions: [...room.decisions, { question, answer, date }] };
}

/**
 * Claude's SVG as an <img> data URL: an image can't run scripts or load anything, so no sanitizer is needed.
 * An <img> only renders SVG that declares its namespace, which Claude often leaves out, so add it.
 */
export function svgImageSrc(svg: string): string {
  const namespaced = /<svg\b[^>]*\sxmlns\s*=/i.test(svg) ? svg : svg.replace(/<svg\b/i, '<svg xmlns="http://www.w3.org/2000/svg"');
  return `data:image/svg+xml;base64,${btoa(unescape(encodeURIComponent(namespaced)))}`;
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
  const catalog = ROOM_CATALOG.map(({ id, name, category, size }) => ({ id, name, category, w: size.width, d: size.depth, h: size.height }));
  return { catalog, room: roomData, photos };
}

export function designPlacements(placements: RoomDesignPlacement[]): { items: RoomPlacedItem[]; unplaced: string[] } {
  const items: RoomPlacedItem[] = [];
  const unplaced: string[] = [];
  for (const placement of placements) {
    const catalog = ROOM_CATALOG.find((item) => item.id === placement.catalogId);
    if (!catalog || catalog.category === 'flooring') {
      unplaced.push(placement.catalogId);
      continue;
    }
    items.push({
      id: crypto.randomUUID(),
      catalogId: catalog.id,
      name: catalog.name,
      category: catalog.category,
      x: placement.x,
      y: placement.y,
      width: placement.w,
      depth: placement.d,
      height: catalog.size.height,
      rotation: placement.rotation,
    });
  }
  return { items, unplaced };
}
