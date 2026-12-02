import type { RoomItemCategory } from '../tracker/types';

export interface CatalogItem {
  id: string;
  name: string;
  category: RoomItemCategory;
  size: { width: number; depth: number; height: number };
  clearance: { front: number; sides: number };
  defaultPriceCents?: number;
}

export const ROOM_CATALOG: readonly CatalogItem[] = [
  { id: 'counter-table-72', name: 'Counter-height table, seats 6', category: 'furniture', size: { width: 72, depth: 36, height: 36 }, clearance: { front: 0, sides: 0 } },
  { id: 'counter-stool', name: 'Counter stool with back and footrest', category: 'furniture', size: { width: 18, depth: 20, height: 40 }, clearance: { front: 24, sides: 0 } },
  { id: 'lounge-chair', name: 'Lounge chair', category: 'furniture', size: { width: 32, depth: 34, height: 34 }, clearance: { front: 0, sides: 0 } },
  { id: 'side-table', name: 'Side table', category: 'furniture', size: { width: 20, depth: 20, height: 24 }, clearance: { front: 0, sides: 0 } },
  { id: 'tv-65-wall', name: '65-inch TV on wall', category: 'electronics', size: { width: 57, depth: 4, height: 33 }, clearance: { front: 0, sides: 0 } },
  { id: 'tv-console', name: 'TV console', category: 'furniture', size: { width: 72, depth: 18, height: 26 }, clearance: { front: 0, sides: 0 } },
  { id: 'under-counter-fridge-24', name: '24-inch under-counter fridge', category: 'electronics', size: { width: 24, depth: 24, height: 34 }, clearance: { front: 0, sides: 0 } },
  { id: 'base-cabinet-24', name: '24-inch base cabinet', category: 'built-in', size: { width: 24, depth: 24, height: 34.5 }, clearance: { front: 0, sides: 0 } },
  { id: 'base-cabinet-30', name: '30-inch base cabinet', category: 'built-in', size: { width: 30, depth: 24, height: 34.5 }, clearance: { front: 0, sides: 0 } },
  { id: 'base-cabinet-36', name: '36-inch base cabinet', category: 'built-in', size: { width: 36, depth: 24, height: 34.5 }, clearance: { front: 0, sides: 0 } },
  { id: 'upper-cabinet', name: 'Upper cabinet', category: 'built-in', size: { width: 30, depth: 12, height: 30 }, clearance: { front: 0, sides: 0 } },
  { id: 'lateral-file-36', name: '36-inch two-drawer lateral file cabinet', category: 'furniture', size: { width: 36, depth: 20, height: 29 }, clearance: { front: 0, sides: 0 } },
  { id: 'pocket-door-cabinet-front', name: 'Pocket-door cabinet front (bar hide)', category: 'built-in', size: { width: 72, depth: 3, height: 84 }, clearance: { front: 0, sides: 0 } },
  { id: 'recessed-can-light', name: 'Recessed can light', category: 'lighting', size: { width: 6, depth: 6, height: 4 }, clearance: { front: 0, sides: 0 } },
  { id: 'led-strip', name: 'LED strip', category: 'lighting', size: { width: 48, depth: 1, height: 1 }, clearance: { front: 0, sides: 0 } },
  { id: 'dimmer-switch', name: 'Dimmer switch', category: 'electrical', size: { width: 3, depth: 1, height: 5 }, clearance: { front: 0, sides: 0 } },
  { id: 'duplex-outlet', name: 'Duplex outlet', category: 'electrical', size: { width: 3, depth: 1, height: 5 }, clearance: { front: 0, sides: 0 } },
  { id: 'carpet-area', name: 'Carpet area', category: 'flooring', size: { width: 48, depth: 48, height: 0.25 }, clearance: { front: 0, sides: 0 } },
  { id: 'lvp-area', name: 'LVP flooring area', category: 'flooring', size: { width: 48, depth: 48, height: 0.25 }, clearance: { front: 0, sides: 0 } },
];

export function catalogItem(id: string): CatalogItem {
  const item = ROOM_CATALOG.find((candidate) => candidate.id === id);
  if (!item) throw new Error(`Catalog item not found: ${id}`);
  return item;
}
