import type { BsArea, BsCutout, BsSpec } from '../backsplash/layout';
import type { MeasureFlight, MeasureSettings } from './measure';
export interface SettingsDoc {
  _id: 'settings';
  _rev?: string;
  updatedAt?: string; // ISO time of the last save; the later edit wins when offline edits collide
  type: 'settings';
  businessName: string;
  defaultRate: number; // e.g. 100 ($/hr)
  taxRate: number; // e.g. 0.07 (7%)
  taxLabel: string; // e.g. "Indiana sales tax"
  paymentTerms: string; // e.g. "Payment due on receipt. Cash, check, Venmo or Zelle."
}

export interface JobDoc {
  _id: `job:${string}`;
  _rev?: string;
  updatedAt?: string;
  type: 'job';
  customer: string;
  address: string;
  area?: string; // one of RatesDoc.areas
  name: string;
  rate: number; // hourly rate, e.g. 100 ($/hr)
  status: 'open' | 'closed';
  createdAt: string; // ISO timestamp
}

export interface EntryDoc {
  _id: `entry:${string}`;
  _rev?: string;
  updatedAt?: string;
  type: 'entry';
  jobId: string; // references job._id
  date: string; // LOCAL date 'YYYY-MM-DD'
  task: string;
  minutes?: number; // unrounded or manual minutes
  start?: string; // ISO string
  end?: string; // ISO string
  invoiceId?: string; // the last invoice made from it; what bills it is read from the invoices (invoicesBilling)
}

export interface InvoiceLaborItem {
  entryId: string;
  date: string; // 'YYYY-MM-DD'
  task: string;
  hours: number; // billable hours
}

export interface InvoiceLineItem {
  kind: 'equipment' | 'materials';
  description: string;
  qty: number;
  unitPriceCents: number;
  receiptLine?: string; // `${receiptId}#${lineIndex}`
  quoteLine?: number; // the line of the invoice's quote that this bills
}

export interface InvoiceTotals {
  equipmentCents: number;
  materialsCents: number;
  laborHours: number;
  laborCents: number;
  subtotalCents: number;
  taxCents: number;
  dueCents: number;
}

export interface InvoiceDoc {
  _id: `invoice:${string}`;
  _rev?: string;
  updatedAt?: string;
  type: 'invoice';
  jobId: string;
  quoteId?: string;
  number: string; // e.g. 'INV-2026-002'
  date: string; // invoice date 'YYYY-MM-DD'
  completedDate: string; // work completed date 'YYYY-MM-DD'
  summary: string;
  notes?: string;
  businessName: string;
  customer: string;
  address: string;
  jobName: string;
  rateCents: number; // hourly rate in cents, e.g. 10000
  taxRate: number; // e.g. 0.07
  taxLabel: string;
  paymentTerms: string;
  labor: InvoiceLaborItem[];
  items: InvoiceLineItem[];
  totals: InvoiceTotals;
  paidDate?: string; // 'YYYY-MM-DD'; no paidDate = unpaid
  paidMethod?: string; // e.g. "Check #1042", "Cash", "Zelle"
}

export interface QuoteDoc {
  _id: `quote:${string}`;
  _rev?: string;
  updatedAt?: string;
  type: 'quote';
  jobId: string;
  number: string; // e.g. 'Q-2026-001'
  date: string; // quote date 'YYYY-MM-DD'
  validUntil: string; // 'YYYY-MM-DD'
  summary: string; // scope of work
  notes: string; // exclusions and conditions
  status: 'draft' | 'sent' | 'accepted' | 'declined';
  businessName: string;
  customer: string;
  address: string;
  jobName: string;
  rateCents: number;
  taxRate: number;
  taxLabel: string;
  labor: { task: string; hours: number; priceCents?: number }[]; // estimated hours at rateCents, or a set price from the rate table
  items: InvoiceLineItem[];
  createdAt: string;
}

export interface ReceiptLine {
  item: string; // as printed on the receipt
  description: string; // plain English
  sku: string;
  qty: number; // negative for a return
  unitPriceCents: number;
  taxRate: number; // e.g. 0.07
  category: string;
  project: string;
  billable: boolean;
}

export interface ReceiptDoc {
  _id: `receipt:${string}`;
  _rev?: string;
  updatedAt?: string;
  type: 'receipt';
  status: 'confirmed';
  jobId?: string;
  date: string; // 'YYYY-MM-DD'
  vendor: string;
  storeCity: string;
  storeState: string;
  paidWith: string;
  subtotalCents: number | null; // as printed on the receipt
  taxCents: number | null;
  totalCents: number | null;
  notes: string;
  lines: ReceiptLine[];
  createdAt: string;
  photoName?: string; // set by the ledger importer: where the photo was filed
  importedAt?: string; // set by the ledger importer: the lines are in the ledger
  ledgerRows?: number[];
  _attachments?: PouchDB.Core.Attachments; // the photo or PDF, as original.<ext>; the importer removes it once filed
}

/** Dropdown choices published from the ledger by the importer. */
export interface ListsDoc {
  _id: 'lists';
  _rev?: string;
  updatedAt?: string;
  type: 'lists';
  projects: string[];
  categories: string[];
  paidWith: string[];
}

/** Prices by area, published from the rates workbook by the importer. Arrays follow the order of `areas`. */
export interface RatesDoc {
  _id: 'rates';
  _rev?: string;
  updatedAt?: string;
  type: 'rates';
  areas: string[];
  skilled: number[]; // $/hr, the rate a new customer's job starts with
  smallestVisit: number; // $
  services: { group: string; name: string; unit: string; prices: number[] }[]; // $ per unit
}

/** A stair handrail site-measure job from the Measure page (handrail-measure.html). Lengths are tape text, e.g. "5-5/8". */
export interface MeasureDoc {
  _id: `measure:${string}`;
  _rev?: string;
  updatedAt?: string;
  type: 'measure';
  name: string;
  site: string;
  date: string; // 'YYYY-MM-DD'
  jobId: string; // references job._id, '' when not linked
  width: string;
  inset: string;
  notes: string;
  settings: MeasureSettings;
  // shortcut: flights merge as one field, so two devices editing different flights offline keep only the later save; split per flight if two people ever measure at once
  flights: MeasureFlight[];
  createdAt: string;
}

export type RoomWallKind = 'stud' | 'block' | 'stair';
export type RoomTurn = 'left' | 'right';

export interface RoomWall {
  id: string;
  length: number; // inches
  turn: RoomTurn; // 90 degrees after this wall
  kind: RoomWallKind;
  note: string;
  status?: 'existing' | 'new' | 'removed';
  start?: [number, number]; // independent proposed wall, in room inches
  end?: [number, number];
}

export interface RoomOpening {
  id: string;
  wallId: string;
  kind: 'door' | 'closet' | 'window' | 'pass-through';
  offset: number; // inches from the start of the wall
  width: number; // inches
  height: number; // inches
  swing?: 'left-in' | 'right-in' | 'left-out' | 'right-out';
}

export interface RoomCeiling {
  kind: 'drop' | 'drywall' | 'sloped';
  height: number; // inches; the level height, or the typical height for a sloped ceiling
  lowHeight?: number; // inches, sloped ceilings only
  highHeight?: number; // inches, sloped ceilings only
}

export interface RoomPoint {
  id: string;
  kind: 'outlet' | 'switch' | 'light' | 'hvac-vent';
  surface: 'wall' | 'ceiling';
  wallId?: string;
  offset?: number; // inches from wall start
  height?: number; // inches above floor
  x?: number; // inches, ceiling points only
  y?: number; // inches, ceiling points only
  note: string;
}

export interface RoomPlan {
  walls: RoomWall[];
  openings: RoomOpening[];
  ceiling: RoomCeiling;
  floorKind: string;
  points: RoomPoint[];
  items?: RoomPlacedItem[];
  flooringAreas?: RoomFlooringArea[];
}

export type RoomItemCategory = 'furniture' | 'built-in' | 'electronics' | 'lighting' | 'electrical' | 'flooring';
export type RoomItemRotation = 0 | 90 | 180 | 270;

export interface RoomPlacedItem {
  id: string;
  catalogId: string;
  name: string;
  category: RoomItemCategory;
  x: number;
  y: number;
  width: number;
  depth: number;
  height: number;
  rotation: RoomItemRotation;
}

export interface RoomFlooringArea {
  id: string;
  catalogId: string;
  x: number;
  y: number;
  width: number;
  depth: number;
}

export interface RoomInspiration {
  id: string;
  attachmentName: string;
  tag: 'design' | 'furniture' | 'color' | 'material' | 'other';
  note: string;
  referenceOnly: boolean;
  addedAt: string;
}

export interface RoomDecision {
  question: string;
  answer: string;
  date: string; // 'YYYY-MM-DD'
}

export interface RoomQuestion {
  id: string;
  question: string;
  why: string;
  choices: string[];
  allowOther: boolean;
}

export interface RoomDesignPlacement {
  catalogId: string;
  x: number;
  y: number;
  rotation: RoomItemRotation;
  w: number;
  d: number;
  note: string;
}

export interface RoomDesignResult {
  concept: string;
  zones: { name: string; purpose: string }[];
  placements: RoomDesignPlacement[];
  elevations: { wall: number; svg: string }[];
  lighting: {
    fixtures: { catalogId?: string; name?: string; x: number; y: number; note: string }[];
    scenes: { name: string; settings: string }[];
  };
  electrical: string[];
  finishes: { area: string; material: string; color: string; note: string }[];
  parts: { item: string; qty: number; unit: string; note: string }[];
  labor: { task: string; hours: number }[];
  openQuestions: string[];
}

export interface RoomDesign extends RoomDesignResult {
  model: string;
  date: string; // ISO timestamp
}

/** One room-remodel design job. All measurements are stored in inches. */
export interface RoomDoc {
  _id: `room:${string}`;
  _rev?: string;
  updatedAt?: string;
  type: 'room';
  jobId: string; // references job._id, '' when not linked
  name: string;
  site: string;
  date: string; // 'YYYY-MM-DD'
  existing: RoomPlan;
  proposed: RoomPlan | null;
  // shortcut: inspiration and requirements merge as whole fields, so photos or requirements added offline on two devices keep only the later save's list (orphaned photo blobs stay on the doc); merge by id if two people ever edit one room offline
  inspiration: RoomInspiration[];
  requirements: string[];
  decisions: RoomDecision[];
  design: RoomDesign | null;
  studioJob?: string;
  createdAt: string;
  _attachments?: PouchDB.Core.Attachments;
}

/** A tile layout from the Tiling page (backsplash.html). Lengths in inches. */
export interface BacksplashDoc {
  _id: `backsplash:${string}`;
  _rev?: string;
  updatedAt?: string;
  type: 'backsplash';
  surface?: 'wall' | 'floor';
  name: string;
  site: string;
  spec: BsSpec;
  look: { tileColor: string; groutColor: string; grout: string; caulk: string; trim: string };
  // shortcut: areas and cutouts merge as one field each, so two devices sketching offline keep only the later save; merge by id if two people ever sketch at once
  areas: BsArea[];
  cutouts: BsCutout[];
  notes: string;
  createdAt: string;
}

export type TrackerDoc = SettingsDoc | JobDoc | EntryDoc | InvoiceDoc | QuoteDoc | ReceiptDoc | ListsDoc | RatesDoc | MeasureDoc | RoomDoc | BacksplashDoc;

export interface SyncCredentials {
  url: string;
  username: string;
  password: string;
}
