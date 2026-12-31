import { readerFetch } from '../tracker/reader';
import type { JobDoc, RoomDoc } from '../tracker/types';
import { formatRoomLength, parseRoomLength } from './geometry';

export const WORKER_PORT = 8470;
export const POLL_INTERVAL_MS = 5000;
export const STUDIO_AREAS = ['Carmel', 'Monticello', 'Frankfort', 'Mount'] as const;
export type StudioArea = (typeof STUDIO_AREAS)[number];
export const WORK_KINDS = ['basic', 'skilled', 'specialty'] as const;
export type WorkKind = (typeof WORK_KINDS)[number];

export const STUDIO_STEPS = [
  { step: 'observe', label: 'Read photos' },
  { step: 'solve', label: 'Solve measurements' },
  { step: 'confirm', label: 'Confirm measurements' },
  { step: 'design', label: 'Design options' },
  { step: 'prices', label: 'Fetch prices' },
  { step: 'render', label: 'Render views' },
  { step: 'layers', label: 'Cut layers' },
  { step: 'page', label: 'Build page and PDF' },
  { step: 'check', label: 'Run checks' },
] as const;

export type StudioScreenKind = 'intake' | 'working' | 'confirm' | 'failed' | 'ready';

export interface TapedLengthItem {
  what: string;
  inches: number;
}

export interface StudioJobMeta {
  title: string;
  client?: string;
  wishes: string;
  area: string;
  taped_lengths: TapedLengthItem[];
  pays_travel: boolean;
  created?: string;
}

export interface StudioHistoryEntry {
  step: string;
  started: string;
  ended: string;
  ok: boolean;
  message: string;
}

export interface StudioJobStatus {
  step: string;
  state: string;
  message: string;
  updated?: string;
  confirmed?: boolean;
  history?: StudioHistoryEntry[];
}

export interface StudioNumberValue {
  value: number;
  source?: 'taped' | 'fitted' | 'guessed';
  pm?: number;
}

export interface StudioRoomWall {
  id: string;
  name?: string;
  length: StudioNumberValue;
  turn?: number;
}

export interface StudioRoomOpening {
  id: string;
  kind?: string;
  wall: string;
  at: number;
  width: number;
  height: number;
  z: number;
  source?: 'taped' | 'fitted' | 'guessed';
  taped?: string[];
  guessed?: string[];
  pm?: Partial<Record<'at' | 'width' | 'height' | 'z', number>>;
}

export interface StudioRoomThing {
  id: string;
  part?: string;
  wall: string;
  at: number;
  z: number;
  off?: number;
  size: [number, number, number];
  source?: 'taped' | 'fitted' | 'guessed';
  taped?: string[];
  guessed?: string[];
  pm?: {
    at?: number;
    z?: number;
    off?: number;
    size?: [number, number, number];
  };
}

export interface StudioRoomJson {
  ceiling?: StudioNumberValue | number;
  walls?: StudioRoomWall[];
  openings?: StudioRoomOpening[];
  things?: StudioRoomThing[];
}

export interface StudioDesignOption {
  id: string;
  name: string;
  text?: string;
  hours?: number;
  materials?: number;
  work?: string;
  drying_days?: number;
  private?: { name: string; hours?: number; materials?: number }[] | null;
  [key: string]: unknown;
}

export interface StudioDesignJson {
  version?: number;
  title?: string;
  options: StudioDesignOption[];
  [key: string]: unknown;
}

export interface StudioJobDetail {
  id: string;
  job: StudioJobMeta;
  status: StudioJobStatus;
  photos: string[];
  room?: StudioRoomJson | null;
  design?: StudioDesignJson | null;
  proof?: string[];
  files?: {
    proof?: string[];
    shots?: string[];
    site?: string[];
    doc?: string[];
  };
  preview?: string | null;
}

export interface ConfirmNumberItem {
  key: string;
  label: string;
  value: number;
  pm: number | null;
  source: 'taped' | 'fitted' | 'guessed';
  allowZero: boolean;
}

export interface StepProgressItem {
  step: string;
  label: string;
  phase: 'done' | 'now' | 'todo';
}

export interface StudioOptionEdit {
  id: string;
  name: string;
  text: string;
  hours: string;
  materials: string;
  work: string;
  drying_days: string;
}

export type SaveStudioJob = (roomId: string, studioJob: string | undefined) => Promise<void>;

/** Normalizes any caught error or worker message into one plain sentence without stacks or bare codes. */
export function plainError(err: unknown, fallback = 'Room Studio could not complete that request.'): string {
  const raw = err instanceof Error ? err.message : typeof err === 'string' ? err : '';
  const firstLine = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line && !line.startsWith('at ') && !line.startsWith('Traceback'));
  if (!firstLine) return fallback;
  const cleaned = firstLine.replace(/^(?:Error|TypeError|SyntaxError):\s*/i, '').trim();
  if (!cleaned || /^\d{3}$/.test(cleaned)) return fallback;
  return /[.!?]$/.test(cleaned) ? cleaned : `${cleaned}.`;
}

/** Maps worker job detail to which of the 5 Studio screens to show. */
export function studioScreenState(detail: StudioJobDetail | null): StudioScreenKind {
  if (!detail) return 'intake';
  const { state, step } = detail.status;
  if (state === 'failed') return 'failed';
  if (state === 'ready') return 'ready';
  if (step === 'intake' && state === 'waiting') return 'intake';
  if (step === 'confirm' && state === 'waiting') return 'confirm';
  return 'working';
}

/** Builds done / now / to-come step list from the worker status. */
export function buildStepProgress(status: StudioJobStatus): StepProgressItem[] {
  const currentIdx = STUDIO_STEPS.findIndex((item) => item.step === status.step);
  return STUDIO_STEPS.map((item, idx) => {
    let phase: 'done' | 'now' | 'todo';
    if (status.state === 'ready') phase = 'done';
    else if (currentIdx < 0) phase = 'todo';
    else if (idx < currentIdx) phase = 'done';
    else if (idx === currentIdx) phase = 'now';
    else if (status.confirmed && item.step === 'confirm') phase = 'done';
    else phase = 'todo';
    return { step: item.step, label: item.label, phase };
  });
}

function normalizeSource(source: unknown): 'taped' | 'fitted' | 'guessed' {
  if (source === 'taped' || source === 'guessed') return source;
  return 'fitted';
}

function finiteOrNull(val: unknown): number | null {
  return typeof val === 'number' && Number.isFinite(val) ? val : null;
}

function resolveFieldSource(
  entitySource: unknown,
  taped: ReadonlySet<string>,
  guessed: ReadonlySet<string>,
  field: string,
  rawPm: unknown,
  extraTapedKey?: string,
): { source: 'taped' | 'fitted' | 'guessed'; pm: number | null } {
  const pmVal = finiteOrNull(rawPm);
  if (taped.has(field) || (extraTapedKey && taped.has(extraTapedKey)) || entitySource === 'taped') {
    return { source: 'taped', pm: null };
  }
  if (guessed.has(field) || (entitySource === 'guessed' && pmVal === null)) {
    return { source: 'guessed', pm: null };
  }
  return { source: 'fitted', pm: pmVal };
}

/** Extracts ceiling, walls, openings, and things from room.json in worker confirm-key format. */
export function extractConfirmNumbers(room: StudioRoomJson | null | undefined): ConfirmNumberItem[] {
  if (!room) return [];
  const items: ConfirmNumberItem[] = [];

  if (room.ceiling !== undefined) {
    if (typeof room.ceiling === 'number') {
      items.push({ key: 'ceiling', label: 'Ceiling height', value: room.ceiling, pm: null, source: 'taped', allowZero: false });
    } else {
      const src = normalizeSource(room.ceiling.source);
      items.push({
        key: 'ceiling',
        label: 'Ceiling height',
        value: Number(room.ceiling.value ?? 0),
        pm: src === 'fitted' ? finiteOrNull(room.ceiling.pm) : null,
        source: src,
        allowZero: false,
      });
    }
  }

  for (const wall of room.walls ?? []) {
    const src = normalizeSource(wall.length?.source);
    const title = wall.name?.trim() ? `${wall.name} (${wall.id})` : `Wall ${wall.id}`;
    items.push({
      key: `wall.${wall.id}`,
      label: title,
      value: Number(wall.length?.value ?? 0),
      pm: src === 'fitted' ? finiteOrNull(wall.length?.pm) : null,
      source: src,
      allowZero: false,
    });
  }

  const openingFields: { field: 'at' | 'width' | 'height' | 'z'; label: string; allowZero: boolean }[] = [
    { field: 'width', label: 'width', allowZero: false },
    { field: 'height', label: 'height', allowZero: false },
    { field: 'at', label: 'from wall start', allowZero: true },
    { field: 'z', label: 'above floor', allowZero: true },
  ];
  for (const op of room.openings ?? []) {
    const taped = new Set(op.taped ?? []);
    const guessed = new Set(op.guessed ?? []);
    const baseName = op.kind ? `${op.kind} (${op.id})` : `Opening ${op.id}`;
    for (const f of openingFields) {
      const { source, pm } = resolveFieldSource(op.source, taped, guessed, f.field, op.pm?.[f.field]);
      items.push({
        key: `opening.${op.id}.${f.field}`,
        label: `${baseName} — ${f.label}`,
        value: Number(op[f.field] ?? 0),
        pm,
        source,
        allowZero: f.allowZero,
      });
    }
  }

  const thingSizeLabels: { field: 'w' | 'd' | 'h'; idx: 0 | 1 | 2; label: string }[] = [
    { field: 'w', idx: 0, label: 'width' },
    { field: 'd', idx: 1, label: 'depth' },
    { field: 'h', idx: 2, label: 'height' },
  ];
  const thingPosFields: { field: 'at' | 'z'; label: string }[] = [
    { field: 'at', label: 'from wall start' },
    { field: 'z', label: 'above floor' },
  ];
  for (const th of room.things ?? []) {
    const taped = new Set(th.taped ?? []);
    const guessed = new Set(th.guessed ?? []);
    const baseName = th.part ? `${th.part.replace(/_/g, ' ')} (${th.id})` : `Thing ${th.id}`;

    for (const f of thingPosFields) {
      const { source, pm } = resolveFieldSource(th.source, taped, guessed, f.field, th.pm?.[f.field]);
      items.push({
        key: `thing.${th.id}.${f.field}`,
        label: `${baseName} — ${f.label}`,
        value: Number(th[f.field] ?? 0),
        pm,
        source,
        allowZero: true,
      });
    }

    if (Number(th.off ?? 0) > 0) {
      const { source, pm } = resolveFieldSource(th.source, taped, guessed, 'off', th.pm?.off);
      items.push({
        key: `thing.${th.id}.off`,
        label: `${baseName} — from the wall`,
        value: Number(th.off),
        pm,
        source,
        allowZero: true,
      });
    }

    for (const s of thingSizeLabels) {
      const { source, pm } = resolveFieldSource(th.source, taped, guessed, s.field, th.pm?.size?.[s.idx], 'size');
      items.push({
        key: `thing.${th.id}.${s.field}`,
        label: `${baseName} — ${s.label}`,
        value: Number(th.size?.[s.idx] ?? 0),
        pm,
        source,
        allowZero: false,
      });
    }
  }

  return items;
}

/**
 * "Please tape these": the uncertain numbers (guessed or plus/minus > 1") that set the room's shape. Those of the
 * things in the room come first in the rest. An opening put on the floor is not a guess worth taping.
 */
export function partitionConfirmNumbers(items: readonly ConfirmNumberItem[]): {
  tapeFirst: ConfirmNumberItem[];
  rest: ConfirmNumberItem[];
} {
  const tapeFirst: ConfirmNumberItem[] = [];
  const unsureThings: ConfirmNumberItem[] = [];
  const rest: ConfirmNumberItem[] = [];
  for (const item of items) {
    const onFloor = item.key.endsWith('.z') && item.value === 0;
    const unsure = item.source === 'guessed' || (item.source !== 'taped' && item.pm !== null && item.pm > 1);
    if (!unsure || onFloor) rest.push(item);
    else if (item.key.startsWith('thing.')) unsureThings.push(item);
    else tapeFirst.push(item);
  }
  const rank = (item: ConfirmNumberItem) => (item.source === 'guessed' ? Infinity : item.pm ?? 0);
  const leastSureFirst = (a: ConfirmNumberItem, b: ConfirmNumberItem) => (rank(a) === rank(b) ? 0 : rank(b) - rank(a));
  tapeFirst.sort(leastSureFirst);
  unsureThings.sort(leastSureFirst);
  return { tapeFirst, rest: [...unsureThings, ...rest] };
}

/** Builds POST /confirm `numbers` from only the non-empty fields the user typed. */
export function buildConfirmPayload(
  items: readonly ConfirmNumberItem[],
  rawInputs: Record<string, string>,
): { numbers: Record<string, number>; errors: Record<string, string> } {
  const numbers: Record<string, number> = {};
  const errors: Record<string, string> = {};
  for (const item of items) {
    const raw = (rawInputs[item.key] ?? '').trim();
    if (!raw) continue;
    const parsed = parseRoomLength(raw);
    if (parsed === null || Number.isNaN(parsed) || (item.allowZero ? parsed < 0 : parsed <= 0)) {
      errors[item.key] = item.allowZero
        ? `Enter a valid measurement for ${item.label} (0" or more).`
        : `Enter a positive measurement for ${item.label}.`;
      continue;
    }
    numbers[item.key] = parsed;
  }
  return { numbers, errors };
}

/** Validates edited options and returns a full updated design object ready for PUT /design. */
export function buildDesignUpdate(
  original: StudioDesignJson,
  edits: readonly StudioOptionEdit[],
): { design?: StudioDesignJson; error?: string } {
  const next = structuredClone(original);
  const byId = new Map(edits.map((e) => [e.id, e]));
  for (let i = 0; i < (next.options ?? []).length; i++) {
    const opt = next.options[i]!;
    const edit = byId.get(opt.id);
    if (!edit) continue;
    const name = edit.name.trim();
    if (!name) return { error: `Option ${i + 1} needs a name.` };

    const hoursRaw = edit.hours.trim();
    const hours = hoursRaw === '' ? 0 : Number(hoursRaw);
    if (!Number.isFinite(hours) || hours < 0) return { error: `Hours for "${name}" must be 0 or more.` };

    const matRaw = edit.materials.trim();
    const materials = matRaw === '' ? 0 : Number(matRaw);
    if (!Number.isFinite(materials) || materials < 0) return { error: `Materials for "${name}" must be 0 or more.` };

    const work = edit.work.trim() || 'skilled';
    if (!WORK_KINDS.includes(work as WorkKind)) {
      return { error: `Work kind for "${name}" must be basic, skilled, or specialty.` };
    }

    const dryRaw = edit.drying_days.trim();
    const dryingDays = dryRaw === '' ? 0 : Number(dryRaw);
    if (!Number.isInteger(dryingDays) || dryingDays < 0) {
      return { error: `Drying days for "${name}" must be a whole number (0 or more).` };
    }

    opt.name = name;
    opt.text = edit.text.trim();
    opt.hours = hours;
    opt.materials = materials;
    opt.work = work;
    opt.drying_days = dryingDays;
  }
  return { design: next };
}

/** Picks the next numeric photo slot that will not collide with existing photos on the worker. */
export function nextPhotoSlot(existingNames: readonly string[], localSlots: readonly number[]): number {
  let maxSlot = 0;
  for (const name of existingNames) {
    const m = name.match(/(\d+)/);
    if (m) maxSlot = Math.max(maxSlot, Number(m[1]));
  }
  for (const slot of localSlots) {
    if (Number.isFinite(slot)) maxSlot = Math.max(maxSlot, slot);
  }
  return maxSlot + 1;
}

/** Picks a default service area from the linked KAMO job when available. */
export function defaultAreaForRoom(
  room: Pick<RoomDoc, 'jobId'>,
  jobs: readonly Pick<JobDoc, '_id' | 'area'>[],
): StudioArea {
  const linked = room.jobId ? jobs.find((j) => j._id === room.jobId) : undefined;
  const raw = (linked?.area ?? '').trim().toLowerCase();
  const match = STUDIO_AREAS.find((area) => raw.startsWith(area.toLowerCase()));
  return match ?? 'Carmel';
}

interface LocalPhotoEntry {
  key: string;
  slot: number;
  filename: string | null;
  file: File | null;
  thumbUrl: string | null;
  status: 'queued' | 'uploading' | 'uploaded' | 'failed';
  error: string;
}

interface TapedRowDraft {
  id: string;
  what: string;
  lengthText: string;
}

async function workerJson<T>(path: string, method: string, payload?: unknown): Promise<T> {
  const body = payload !== undefined ? JSON.stringify(payload) : undefined;
  const contentType = payload !== undefined ? 'application/json' : undefined;
  const res = await readerFetch(path, body, contentType, 'Room Studio worker', WORKER_PORT, method);
  const data = (await res.json().catch(() => null)) as (T & { error?: string }) | null;
  if (res.status === 401) {
    throw new Error(plainError(data?.error, 'Room Studio rejected the sync login.'));
  }
  if (!res.ok || !data) {
    const fallback = res.status === 404
      ? 'That Room Studio job was not found on the worker.'
      : 'Room Studio could not complete that request.';
    throw new WorkerHttpError(res.status, plainError(data?.error, fallback));
  }
  return data;
}

async function workerBlob(path: string): Promise<Blob> {
  const res = await readerFetch(path, undefined, undefined, 'Room Studio worker', WORKER_PORT, 'GET');
  if (res.status === 401) throw new Error('Room Studio rejected the sync login.');
  if (!res.ok) {
    const data = (await res.json().catch(() => null)) as { error?: string } | null;
    throw new WorkerHttpError(res.status, plainError(data?.error, 'Could not load that file from Room Studio.'));
  }
  return await res.blob();
}

class WorkerHttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs?: { className?: string; text?: string; type?: string; role?: string },
  ...children: (Node | string)[]
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (attrs?.className) node.className = attrs.className;
  if (attrs?.text !== undefined) node.textContent = attrs.text;
  if (attrs?.type && 'type' in node) (node as HTMLInputElement | HTMLButtonElement).type = attrs.type;
  if (attrs?.role) node.setAttribute('role', attrs.role);
  for (const child of children) {
    node.append(typeof child === 'string' ? document.createTextNode(child) : child);
  }
  return node;
}

function formatPm(pm: number | null): string {
  if (pm === null || pm <= 0) return '';
  return `± ${pm.toFixed(1)}"`;
}

function formatSince(iso: string | undefined): string {
  if (!iso) return 'Just now';
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return 'Just now';
  const d = new Date(ms);
  const sameDay = d.toDateString() === new Date().toDateString();
  return sameDay
    ? d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', second: '2-digit' })
    : d.toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

class StudioController {
  private root: HTMLElement;
  private room: RoomDoc;
  private jobs: readonly JobDoc[];
  private saveStudioJob: SaveStudioJob;
  private generation = 0;
  private detail: StudioJobDetail | null = null;
  private activeJobId: string | undefined;
  private pollTimer: number | null = null;
  private pollInFlight = false;
  private uploadRunning = false;
  private photoEntries: LocalPhotoEntry[] = [];
  private blobUrls = new Set<string>();
  private modalEl: HTMLElement | null = null;
  private visibilityHandler: () => void;
  private keyHandler: (e: KeyboardEvent) => void;

  // Retained references for non-destructive updates during polling/upload
  private lastRenderedScreen: StudioScreenKind | null = null;
  private editing = false; // the photos and details are open on a job that is past them
  private pollSummaryEl: HTMLElement | null = null;
  private pollStepsEl: HTMLElement | null = null;
  private photoListEl: HTMLElement | null = null;
  private photoCountEl: HTMLElement | null = null;
  private screenAlertEl: HTMLElement | null = null;

  // Form drafts (kept across upload updates / failed saves)
  private titleValue = '';
  private wishesValue = '';
  private areaValue: StudioArea = 'Carmel';
  private paysTravelValue = true;
  private tapedRows: TapedRowDraft[] = [];

  constructor(root: HTMLElement, room: RoomDoc, jobs: readonly JobDoc[], saveStudioJob: SaveStudioJob) {
    this.root = root;
    this.room = room;
    this.jobs = jobs;
    this.saveStudioJob = saveStudioJob;
    this.activeJobId = room.studioJob;
    this.visibilityHandler = () => {
      if (document.hidden) {
        this.clearPollTimer();
      } else if (this.lastRenderedScreen === 'working') {
        void this.pollOnce();
      }
    };
    this.keyHandler = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && this.modalEl) this.closeModal();
    };
    document.addEventListener('visibilitychange', this.visibilityHandler);
    document.addEventListener('keydown', this.keyHandler);
    this.initIntakeDefaults();
    void this.loadInitial();
  }

  syncRoom(room: RoomDoc, jobs: readonly JobDoc[]): void {
    this.room = room;
    this.jobs = jobs;
    if (room.studioJob && room.studioJob !== this.activeJobId && !this.uploadRunning) {
      this.activeJobId = room.studioJob;
      void this.loadInitial();
    }
  }

  destroy(): void {
    this.generation++;
    this.clearPollTimer();
    this.closeModal();
    this.revokeAllBlobs();
    document.removeEventListener('visibilitychange', this.visibilityHandler);
    document.removeEventListener('keydown', this.keyHandler);
  }

  private trackBlob(url: string): string {
    this.blobUrls.add(url);
    return url;
  }

  private releaseBlob(url: string | null): void {
    if (!url) return;
    if (this.blobUrls.delete(url)) URL.revokeObjectURL(url);
  }

  private revokeAllBlobs(): void {
    for (const url of this.blobUrls) URL.revokeObjectURL(url);
    this.blobUrls.clear();
  }

  private clearPollTimer(): void {
    if (this.pollTimer !== null) {
      window.clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
  }

  private initIntakeDefaults(detail?: StudioJobDetail | null): void {
    if (detail) {
      this.titleValue = detail.job.title || this.room.name || 'Room';
      this.wishesValue = detail.job.wishes ?? '';
      const matched = STUDIO_AREAS.find((a) => a.toLowerCase() === (detail.job.area ?? '').trim().toLowerCase());
      this.areaValue = matched ?? defaultAreaForRoom(this.room, this.jobs);
      this.paysTravelValue = detail.job.pays_travel !== false;
      this.tapedRows = (detail.job.taped_lengths ?? []).map((item) => ({
        id: crypto.randomUUID(),
        what: item.what,
        lengthText: formatRoomLength(item.inches),
      }));
      if (!this.tapedRows.length) this.tapedRows = [{ id: crypto.randomUUID(), what: '', lengthText: '' }];
      this.syncPhotosFromWorker(detail.photos);
      return;
    }
    this.titleValue = this.room.name || 'Room';
    this.wishesValue = (this.room.requirements ?? []).map((r) => r.trim()).filter(Boolean).join('\n');
    this.areaValue = defaultAreaForRoom(this.room, this.jobs);
    this.paysTravelValue = true;
    this.tapedRows = [{ id: crypto.randomUUID(), what: '', lengthText: '' }];
    this.photoEntries = [];
  }

  private syncPhotosFromWorker(workerPhotos: readonly string[]): void {
    const existingByName = new Map(
      this.photoEntries.filter((p) => p.filename).map((p) => [p.filename!, p]),
    );
    const localUnuploaded = this.photoEntries.filter((p) => p.status !== 'uploaded');
    const next: LocalPhotoEntry[] = [];
    for (const filename of workerPhotos) {
      const kept = existingByName.get(filename);
      if (kept) {
        next.push(kept);
      } else {
        const m = filename.match(/(\d+)/);
        next.push({
          key: `worker:${filename}`,
          slot: m ? Number(m[1]) : 0,
          filename,
          file: null,
          thumbUrl: null,
          status: 'uploaded',
          error: '',
        });
      }
    }
    for (const local of localUnuploaded) {
      if (!local.filename || !workerPhotos.includes(local.filename)) next.push(local);
    }
    this.photoEntries = next;
  }

  private async loadInitial(): Promise<void> {
    const gen = this.generation;
    if (!this.activeJobId) {
      this.detail = null;
      this.renderScreen();
      return;
    }
    this.root.replaceChildren(el('section', undefined, el('h2', { text: 'Room Studio' }), el('p', { className: 'muted', text: 'Loading job status…' })));
    try {
      const detail = await workerJson<StudioJobDetail>(`/jobs/${encodeURIComponent(this.activeJobId)}`, 'GET');
      if (gen !== this.generation) return;
      this.detail = detail;
      const screen = studioScreenState(detail);
      if (screen === 'intake' || screen === 'failed') {
        this.initIntakeDefaults(detail);
      }
      this.renderScreen();
    } catch (err) {
      if (gen !== this.generation) return;
      this.renderConnectionError(err);
    }
  }

  private renderConnectionError(err: unknown): void {
    this.clearPollTimer();
    this.lastRenderedScreen = null;
    const is404 = err instanceof WorkerHttpError && err.status === 404;
    const actions = el('div', { className: 'actions' });
    const retryBtn = el('button', { type: 'button', className: 'primary', text: 'Try again' });
    retryBtn.onclick = () => void this.loadInitial();
    actions.append(retryBtn);
    if (is404) {
      const newJobBtn = el('button', { type: 'button', text: 'Start a new job' });
      newJobBtn.onclick = async () => {
        this.activeJobId = undefined;
        this.detail = null;
        this.initIntakeDefaults(null);
        await this.saveStudioJob(this.room._id, undefined).catch(() => undefined);
        this.renderScreen();
      };
      actions.append(newJobBtn);
    }
    this.root.replaceChildren(
      el(
        'section',
        undefined,
        el('h2', { text: 'Room Studio' }),
        el('div', { className: 'studio-alert', role: 'alert', text: plainError(err) }),
        actions,
      ),
    );
  }

  private showScreenError(message: string): void {
    if (!this.screenAlertEl) return;
    this.screenAlertEl.textContent = message;
    this.screenAlertEl.hidden = false;
    this.screenAlertEl.scrollIntoView?.({ block: 'nearest' });
  }

  private clearScreenError(): void {
    if (!this.screenAlertEl) return;
    this.screenAlertEl.textContent = '';
    this.screenAlertEl.hidden = true;
  }

  private renderScreen(): void {
    this.clearPollTimer();
    this.closeModal();
    this.pollSummaryEl = null;
    this.pollStepsEl = null;
    this.photoListEl = null;
    this.photoCountEl = null;
    const screen = this.editing ? 'intake' : studioScreenState(this.detail);
    this.lastRenderedScreen = screen;

    if (screen === 'intake') this.renderIntakeOrFailed(false);
    else if (screen === 'failed') this.renderIntakeOrFailed(true);
    else if (screen === 'working') this.renderWorking();
    else if (screen === 'confirm') this.renderConfirm();
    else if (screen === 'ready') this.renderReady();
  }

  private collectTapedLengths(): { items: TapedLengthItem[]; error?: string } {
    const items: TapedLengthItem[] = [];
    for (const row of this.tapedRows) {
      const what = row.what.trim();
      const rawLen = row.lengthText.trim();
      if (!what && !rawLen) continue;
      if (!what) return { items: [], error: 'Name each taped length before continuing.' };
      if (!rawLen) return { items: [], error: `Enter a length for "${what}".` };
      const inches = parseRoomLength(rawLen);
      if (inches === null || Number.isNaN(inches) || inches <= 0) {
        return { items: [], error: `Enter a positive length like 8' 0" or 96 for "${what}".` };
      }
      items.push({ what, inches });
    }
    return { items };
  }

  private async ensureWorkerJob(): Promise<string> {
    if (this.activeJobId) {
      if (this.room.studioJob !== this.activeJobId) {
        await this.saveStudioJob(this.room._id, this.activeJobId);
      }
      return this.activeJobId;
    }
    const title = this.titleValue.trim() || this.room.name || 'Room';
    const parsed = this.collectTapedLengths();
    const created = await workerJson<{ id: string; job: StudioJobMeta; status: StudioJobStatus }>('/jobs', 'POST', {
      title,
      wishes: this.wishesValue.trim(),
      area: this.areaValue,
      pays_travel: this.paysTravelValue,
      taped_lengths: parsed.error ? [] : parsed.items,
    });
    this.activeJobId = created.id;
    this.detail = {
      id: created.id,
      job: created.job,
      status: created.status,
      photos: [],
    };
    await this.saveStudioJob(this.room._id, created.id);
    return created.id;
  }

  private handlePickedFiles(files: FileList | null): void {
    if (!files || !files.length) return;
    const existingNames = this.photoEntries.map((p) => p.filename).filter((n): n is string => Boolean(n));
    const usedSlots = this.photoEntries.map((p) => p.slot);
    for (const file of Array.from(files)) {
      const slot = nextPhotoSlot(existingNames, usedSlots);
      usedSlots.push(slot);
      this.photoEntries.push({
        key: `local:${crypto.randomUUID()}`,
        slot,
        filename: null,
        file,
        thumbUrl: this.trackBlob(URL.createObjectURL(file)),
        status: 'queued',
        error: '',
      });
    }
    this.refreshPhotoListDom();
    void this.drainUploadQueue();
  }

  private async drainUploadQueue(): Promise<void> {
    if (this.uploadRunning) return;
    this.uploadRunning = true;
    const gen = this.generation;
    try {
      for (;;) {
        const next = this.photoEntries.find((p) => p.status === 'queued' && p.file);
        if (!next || gen !== this.generation) break;
        await this.uploadSingleEntry(next, gen);
      }
    } finally {
      this.uploadRunning = false;
    }
  }

  private async uploadSingleEntry(entry: LocalPhotoEntry, gen: number): Promise<void> {
    if (!entry.file) return;
    entry.status = 'uploading';
    entry.error = '';
    this.refreshPhotoListDom();
    try {
      const jobId = await this.ensureWorkerJob();
      if (gen !== this.generation) return;
      const res = await readerFetch(
        `/jobs/${encodeURIComponent(jobId)}/photos/${encodeURIComponent(String(entry.slot))}`,
        entry.file,
        entry.file.type || 'application/octet-stream',
        'Room Studio worker',
        WORKER_PORT,
        'PUT',
      );
      const data = (await res.json().catch(() => null)) as { photo?: string; error?: string } | null;
      if (gen !== this.generation) return;
      if (res.status === 401) throw new Error(plainError(data?.error, 'Room Studio rejected the sync login.'));
      if (!res.ok || !data?.photo) {
        throw new Error(plainError(data?.error, 'Could not upload that photo.'));
      }
      entry.status = 'uploaded';
      entry.filename = data.photo;
      entry.error = '';
      if (this.detail && !this.detail.photos.includes(data.photo)) {
        this.detail.photos = [...this.detail.photos, data.photo];
      }
      this.clearScreenError();
    } catch (err) {
      if (gen !== this.generation) return;
      entry.status = 'failed';
      entry.error = plainError(err, 'Photo upload failed.');
    }
    this.refreshPhotoListDom();
  }

  private async removePhotoEntry(entry: LocalPhotoEntry): Promise<void> {
    if (entry.status === 'uploading') return;
    if (entry.filename && this.activeJobId) {
      try {
        const res = await readerFetch(
          `/jobs/${encodeURIComponent(this.activeJobId)}/photos/${encodeURIComponent(entry.filename)}`,
          undefined,
          undefined,
          'Room Studio worker',
          WORKER_PORT,
          'DELETE',
        );
        const data = (await res.json().catch(() => null)) as { photos?: string[]; error?: string } | null;
        if (!res.ok && res.status !== 404) {
          this.showScreenError(plainError(data?.error, 'Could not remove that photo.'));
          return;
        }
        if (this.detail && data?.photos) this.detail.photos = data.photos;
      } catch (err) {
        this.showScreenError(plainError(err, 'Could not remove that photo.'));
        return;
      }
    }
    this.releaseBlob(entry.thumbUrl);
    this.photoEntries = this.photoEntries.filter((p) => p.key !== entry.key);
    this.refreshPhotoListDom();
  }

  private refreshPhotoListDom(): void {
    if (!this.photoListEl || !this.photoCountEl) return;
    const uploadedCount = this.photoEntries.filter((p) => p.status === 'uploaded').length;
    this.photoCountEl.textContent = `${uploadedCount} of 4 minimum photos uploaded`;

    if (!this.photoEntries.length) {
      this.photoListEl.replaceChildren(el('p', { className: 'muted', text: 'No photos added yet.' }));
      return;
    }

    const grid = el('div', { className: 'photos' });
    for (const entry of this.photoEntries) {
      const card = el('div', { className: 'photo' });
      if (entry.thumbUrl) {
        const img = el('img');
        img.src = entry.thumbUrl;
        img.alt = entry.file?.name || entry.filename || 'Room photo';
        card.append(img);
      } else {
        card.append(el('div', { className: 'studio-thumb-placeholder', text: entry.filename || 'Saved photo' }));
      }

      const name = entry.file?.name || entry.filename || `Photo ${entry.slot}`;
      const statusText =
        entry.status === 'queued'
          ? 'Waiting…'
          : entry.status === 'uploading'
            ? 'Uploading…'
            : entry.status === 'uploaded'
              ? 'Uploaded'
              : entry.error || 'Failed.';
      card.append(
        el(
          'div',
          { className: 'studio-photo-meta' },
          el('span', { className: 'studio-photo-name', text: name }),
          el('span', {
            className: `studio-photo-state ${entry.status === 'failed' ? 'bad' : entry.status === 'uploaded' ? 'ok' : 'muted'}`,
            text: statusText,
          }),
        ),
      );

      const actions = el('div', { className: 'actions' });
      if (entry.status === 'failed' && entry.file) {
        const retryBtn = el('button', { type: 'button', text: 'Retry' });
        retryBtn.onclick = () => {
          entry.status = 'queued';
          entry.error = '';
          this.refreshPhotoListDom();
          void this.drainUploadQueue();
        };
        actions.append(retryBtn);
      }
      const removeBtn = el('button', { type: 'button', className: 'del', text: 'Remove' });
      removeBtn.disabled = entry.status === 'uploading';
      removeBtn.onclick = () => void this.removePhotoEntry(entry);
      actions.append(removeBtn);
      card.append(actions);
      grid.append(card);
    }
    this.photoListEl.replaceChildren(grid);
  }

  private editSection(hint: string): HTMLElement {
    const btn = el('button', { type: 'button', text: 'Change photos or details' });
    btn.onclick = () => {
      this.editing = true;
      this.initIntakeDefaults(this.detail);
      this.renderScreen();
      window.scrollTo(0, 0);
    };
    return el('section', undefined, el('p', { className: 'muted', text: hint }), el('div', { className: 'actions' }, btn));
  }

  private renderIntakeOrFailed(isFailed: boolean): void {
    const sections: HTMLElement[] = [];
    if (this.editing) {
      const backBtn = el('button', { type: 'button', text: 'Back' });
      backBtn.onclick = () => {
        this.editing = false;
        this.renderScreen();
      };
      sections.push(
        el(
          'section',
          undefined,
          el('p', { text: 'Start again reads the photos from scratch. Measurements and options you changed are replaced.' }),
          el('div', { className: 'actions' }, backBtn),
        ),
      );
    }
    this.screenAlertEl = el('div', { className: 'studio-alert', role: 'alert' });
    this.screenAlertEl.hidden = true;

    if (isFailed && this.detail) {
      const retryBtn = el('button', { type: 'button', className: 'primary', text: 'Try again' });
      retryBtn.onclick = async () => {
        retryBtn.disabled = true;
        this.clearScreenError();
        try {
          const res = await workerJson<{ status: StudioJobStatus }>(`/jobs/${encodeURIComponent(this.detail!.id)}/retry`, 'POST', {});
          this.detail!.status = res.status;
          this.renderScreen();
        } catch (err) {
          retryBtn.disabled = false;
          this.showScreenError(plainError(err));
        }
      };
      sections.push(
        el(
          'section',
          undefined,
          el('h2', { text: 'Room Studio stopped' }),
          el('p', { className: 'muted', text: `Stopped at step: ${this.detail.status.step}` }),
          el('div', { className: 'studio-alert', role: 'alert', text: plainError(this.detail.status.message, 'That step failed.') }),
          el('div', { className: 'actions' }, retryBtn),
        ),
      );
    }

    // Job details section
    const titleInput = el('input', { type: 'text' });
    titleInput.value = this.titleValue;
    titleInput.oninput = () => { this.titleValue = titleInput.value; };

    const wishesInput = el('textarea');
    wishesInput.rows = 3;
    wishesInput.value = this.wishesValue;
    wishesInput.placeholder = 'What do you want done in this room?';
    wishesInput.oninput = () => { this.wishesValue = wishesInput.value; };

    const areaSelect = el('select');
    for (const area of STUDIO_AREAS) {
      const opt = el('option', { text: area });
      opt.value = area;
      opt.selected = area === this.areaValue;
      areaSelect.append(opt);
    }
    areaSelect.onchange = () => { this.areaValue = areaSelect.value as StudioArea; };

    const travelCheck = el('input', { type: 'checkbox' });
    travelCheck.checked = this.paysTravelValue;
    travelCheck.onchange = () => { this.paysTravelValue = travelCheck.checked; };
    const travelLabel = el('label', { className: 'studio-check' }, travelCheck, 'Charge travel');

    const detailsSection = el(
      'section',
      undefined,
      el('h2', { text: isFailed || this.editing ? 'Edit and start again' : 'Room details' }),
      this.screenAlertEl,
      el('label', undefined, 'Room title', titleInput),
      el('label', undefined, 'Wishes', wishesInput),
      el('label', undefined, 'Area', areaSelect),
      travelLabel,
    );
    sections.push(detailsSection);

    // Taped lengths section
    const lengthsList = el('div');
    const renderLengths = () => {
      lengthsList.replaceChildren();
      this.tapedRows.forEach((row) => {
        const whatInput = el('input', { type: 'text' });
        whatInput.placeholder = 'What (e.g. Back wall or Ceiling)';
        whatInput.value = row.what;
        whatInput.setAttribute('aria-label', 'What was taped');
        whatInput.oninput = () => { row.what = whatInput.value; };

        const lenInput = el('input', { type: 'text' });
        lenInput.placeholder = 'e.g. 8\' 0" or 96';
        lenInput.value = row.lengthText;
        lenInput.setAttribute('aria-label', 'Taped length');
        lenInput.oninput = () => { row.lengthText = lenInput.value; };

        const delBtn = el('button', { type: 'button', className: 'del', text: 'Remove' });
        delBtn.onclick = () => {
          this.tapedRows = this.tapedRows.filter((item) => item.id !== row.id);
          if (!this.tapedRows.length) this.tapedRows.push({ id: crypto.randomUUID(), what: '', lengthText: '' });
          renderLengths();
        };

        lengthsList.append(
          el(
            'div',
            { className: 'studio-row' },
            el('label', undefined, 'What', whatInput),
            el('label', undefined, 'Length (feet/inches or inches)', lenInput),
            delBtn,
          ),
        );
      });
    };
    renderLengths();

    const addLenBtn = el('button', { type: 'button', text: '+ Add length' });
    addLenBtn.onclick = () => {
      this.tapedRows.push({ id: crypto.randomUUID(), what: '', lengthText: '' });
      renderLengths();
    };
    sections.push(
      el(
        'section',
        undefined,
        el('h2', { text: 'Taped lengths' }),
        el('p', { className: 'muted', text: 'Measure at least one wall or ceiling height with a tape measure.' }),
        lengthsList,
        el('div', { className: 'actions' }, addLenBtn),
      ),
    );

    // Photos section
    const rollInput = el('input', { type: 'file' });
    rollInput.accept = 'image/*';
    rollInput.multiple = true;
    rollInput.hidden = true;
    rollInput.onchange = () => {
      this.handlePickedFiles(rollInput.files);
      rollInput.value = '';
    };

    const camInput = el('input', { type: 'file' });
    camInput.accept = 'image/*';
    camInput.setAttribute('capture', 'environment');
    camInput.hidden = true;
    camInput.onchange = () => {
      this.handlePickedFiles(camInput.files);
      camInput.value = '';
    };

    const pickBtn = el('button', { type: 'button', className: 'primary', text: 'Choose photos' });
    pickBtn.onclick = () => rollInput.click();
    const camBtn = el('button', { type: 'button', text: 'Take photo' });
    camBtn.onclick = () => camInput.click();

    this.photoCountEl = el('p', { className: 'muted' });
    this.photoListEl = el('div');
    this.refreshPhotoListDom();

    const tipsList = el(
      'ul',
      { className: 'studio-tips' },
      el('li', { text: 'Stand in the corners of the room.' }),
      el('li', { text: 'Get floor and ceiling corners in each shot.' }),
      el('li', { text: 'Overlap each photo with the next one.' }),
      el('li', { text: 'Do not use the ultra-wide 0.5x lens.' }),
    );

    const startBtn = el('button', {
      type: 'button',
      className: 'primary',
      text: isFailed || this.editing ? 'Start again' : 'Start',
    });
    startBtn.onclick = async () => {
      this.clearScreenError();
      const title = this.titleValue.trim();
      if (!title) {
        this.showScreenError('Enter a room title before starting.');
        titleInput.focus();
        return;
      }
      const taped = this.collectTapedLengths();
      if (taped.error) {
        this.showScreenError(taped.error);
        return;
      }
      if (!taped.items.length) {
        this.showScreenError('Add at least one taped length before starting.');
        return;
      }
      if (this.photoEntries.some((p) => p.status === 'uploading' || p.status === 'queued')) {
        this.showScreenError('Wait for the photo uploads to finish before starting.');
        return;
      }
      if (this.photoEntries.some((p) => p.status === 'failed')) {
        this.showScreenError('Retry or remove failed photos before starting.');
        return;
      }
      const uploadedCount = this.photoEntries.filter((p) => p.status === 'uploaded').length;
      if (uploadedCount < 4) {
        this.showScreenError('Add at least 4 photos before starting.');
        return;
      }

      startBtn.disabled = true;
      try {
        const jobId = await this.ensureWorkerJob();
        const updated = await workerJson<{ id: string; job: StudioJobMeta; status: StudioJobStatus }>(
          `/jobs/${encodeURIComponent(jobId)}`,
          'PUT',
          {
            title,
            wishes: this.wishesValue.trim(),
            area: this.areaValue,
            pays_travel: this.paysTravelValue,
            taped_lengths: taped.items,
          },
        );
        const started = await workerJson<{ status: StudioJobStatus }>(
          `/jobs/${encodeURIComponent(jobId)}/start`,
          'POST',
          {},
        );
        this.detail = {
          ...(this.detail ?? { id: jobId, photos: [] }),
          id: jobId,
          job: updated.job,
          status: started.status,
          photos: this.photoEntries.map((p) => p.filename).filter((n): n is string => Boolean(n)),
        };
        this.editing = false;
        this.renderScreen();
      } catch (err) {
        startBtn.disabled = false;
        this.showScreenError(plainError(err));
      }
    };

    sections.push(
      el(
        'section',
        undefined,
        el('h2', { text: 'Photos (4 or more)' }),
        tipsList,
        el('div', { className: 'actions' }, pickBtn, camBtn, rollInput, camInput),
        this.photoCountEl,
        this.photoListEl,
        el('div', { className: 'actions' }, startBtn),
      ),
    );

    this.root.replaceChildren(...sections);
  }

  private renderWorking(): void {
    const detail = this.detail!;
    this.pollSummaryEl = el('div');
    this.pollStepsEl = el('ul', { className: 'studio-steps' });
    this.screenAlertEl = el('div', { className: 'studio-alert', role: 'alert' });
    this.screenAlertEl.hidden = true;

    this.updateWorkingDom(detail.status);

    this.root.replaceChildren(
      el(
        'section',
        undefined,
        el('h2', { text: detail.job.title || 'Room Studio' }),
        this.screenAlertEl,
        this.pollSummaryEl,
        this.pollStepsEl,
      ),
    );

    this.scheduleNextPoll();
  }

  private updateWorkingDom(status: StudioJobStatus): void {
    if (!this.pollSummaryEl || !this.pollStepsEl) return;
    const stateWord = status.state === 'running' ? 'Running' : 'Queued';
    this.pollSummaryEl.replaceChildren(
      el('p', { className: 'progress', text: `${stateWord} — since ${formatSince(status.updated)}` }),
      el('p', { className: 'muted', text: status.message || '' }),
    );
    const steps = buildStepProgress(status);
    this.pollStepsEl.replaceChildren(
      ...steps.map((s) => {
        const badgeText = s.phase === 'done' ? 'Done' : s.phase === 'now' ? 'Now' : 'To come';
        return el(
          'li',
          { className: 'studio-step' },
          el('span', { text: s.label }),
          el('span', { className: `studio-badge ${s.phase}`, text: badgeText }),
        );
      }),
    );
  }

  private scheduleNextPoll(): void {
    this.clearPollTimer();
    if (document.hidden || this.lastRenderedScreen !== 'working' || !this.activeJobId) return;
    this.pollTimer = window.setTimeout(() => {
      void this.pollOnce();
    }, POLL_INTERVAL_MS);
  }

  private async pollOnce(): Promise<void> {
    if (this.pollInFlight || document.hidden || this.lastRenderedScreen !== 'working' || !this.activeJobId) return;
    this.pollInFlight = true;
    const gen = this.generation;
    const jobId = this.activeJobId;
    try {
      const next = await workerJson<StudioJobDetail>(`/jobs/${encodeURIComponent(jobId)}`, 'GET');
      if (gen !== this.generation || this.lastRenderedScreen !== 'working') return;
      this.detail = next;
      const nextScreen = studioScreenState(next);
      if (nextScreen !== 'working') {
        if (nextScreen === 'failed') this.initIntakeDefaults(next);
        this.renderScreen();
        return;
      }
      this.clearScreenError();
      this.updateWorkingDom(next.status);
    } catch (err) {
      if (gen !== this.generation || this.lastRenderedScreen !== 'working') return;
      this.showScreenError(plainError(err));
    } finally {
      this.pollInFlight = false;
      if (gen === this.generation && this.lastRenderedScreen === 'working') {
        this.scheduleNextPoll();
      }
    }
  }

  private openModal(url: string, label: string): void {
    this.closeModal();
    const img = el('img');
    img.src = url;
    img.alt = label;
    const closeBtn = el('button', { type: 'button', className: 'primary', text: 'Close' });
    closeBtn.onclick = () => this.closeModal();
    const modal = el(
      'div',
      { className: 'studio-modal', role: 'dialog' },
      el('div', { className: 'row-title' }, el('span', { text: `${label} — lines should sit on the real edges.` }), closeBtn),
      img,
    );
    modal.onclick = (e) => {
      if (e.target === modal) this.closeModal();
    };
    this.modalEl = modal;
    document.body.append(modal);
  }

  private closeModal(): void {
    if (this.modalEl) {
      this.modalEl.remove();
      this.modalEl = null;
    }
  }

  private renderConfirm(): void {
    const detail = this.detail!;
    this.screenAlertEl = el('div', { className: 'studio-alert', role: 'alert' });
    this.screenAlertEl.hidden = true;

    const sections: HTMLElement[] = [];

    const lastSolve = [...(detail.status.history ?? [])].reverse().find((h) => h.step === 'solve');
    const hasRefusal = Boolean((lastSolve && !lastSolve.ok) || detail.status.confirmed) && Boolean(detail.status.message);
    if (hasRefusal) {
      sections.push(
        el('section', undefined, el('div', { className: 'studio-alert', role: 'alert', text: plainError(detail.status.message) })),
      );
    }

    // Proof pictures
    const proofsGrid = el('div', { className: 'studio-proofs' });
    const proofNames = detail.proof ?? [];
    if (proofNames.length) {
      const gen = this.generation;
      for (const fname of proofNames) {
        const tile = el('button', { type: 'button', className: 'studio-proof-tile' });
        const placeholder = el('div', { className: 'studio-thumb-placeholder', text: 'Loading proof…' });
        tile.append(placeholder, el('span', { className: 'muted', text: `${fname} · tap to enlarge` }));
        proofsGrid.append(tile);

        void workerBlob(`/jobs/${encodeURIComponent(detail.id)}/files/proof/${encodeURIComponent(fname)}`)
          .then((blob) => {
            if (gen !== this.generation || !tile.isConnected) return;
            const url = this.trackBlob(URL.createObjectURL(blob));
            const img = el('img');
            img.src = url;
            img.alt = `Proof ${fname}`;
            placeholder.replaceWith(img);
            tile.onclick = () => this.openModal(url, fname);
          })
          .catch(() => {
            if (gen !== this.generation || !tile.isConnected) return;
            placeholder.textContent = 'Proof unavailable';
          });
      }
    } else {
      proofsGrid.append(el('p', { className: 'muted', text: 'No proof pictures available.' }));
    }

    sections.push(
      el(
        'section',
        undefined,
        el('h2', { text: 'Proof pictures' }),
        el('p', { className: 'muted', text: 'Tap to enlarge. Lines should sit on the real edges.' }),
        proofsGrid,
      ),
    );

    // Numbers to confirm
    const allNumbers = extractConfirmNumbers(detail.room);
    const { tapeFirst, rest } = partitionConfirmNumbers(allNumbers);
    const inputMap = new Map<string, HTMLInputElement>();
    const rawValues: Record<string, string> = {};

    const renderGroup = (title: string, hint: string, groupItems: ConfirmNumberItem[]) => {
      const sec = el('section', undefined, el('h2', { text: title }), el('p', { className: 'muted', text: hint }));
      for (const item of groupItems) {
        const input = el('input', { type: 'text' });
        input.placeholder = 'Typed taped length (optional)';
        input.setAttribute('aria-label', item.label);
        input.oninput = () => { rawValues[item.key] = input.value; };
        inputMap.set(item.key, input);

        const pmText = formatPm(item.pm);
        const meta = el(
          'div',
          { className: 'studio-num-meta' },
          el('span', { text: item.label }),
          el('span', { className: 'studio-num-val', text: formatRoomLength(item.value) }),
          ...(pmText ? [el('span', { className: item.pm !== null && item.pm > 1 ? 'bad' : 'muted', text: pmText })] : []),
          el('span', { className: item.source === 'guessed' ? 'bad' : 'muted', text: item.source }),
        );
        sec.append(el('div', { className: 'card' }, meta, el('label', undefined, 'Taped value', input)));
      }
      return sec;
    };

    let restFold: HTMLDetailsElement | null = null;
    if (tapeFirst.length) {
      sections.push(
        renderGroup('Please tape these', 'The photos do not show these well enough. They set the size of the room, so tape what you can.', tapeFirst),
      );
    }
    if (rest.length) {
      const group = renderGroup('Other measurements', 'Leave blank unless you taped a new number.', rest);
      restFold = el('details', undefined, el('summary', { text: `Show all other measurements (${rest.length})` }), group);
      sections.push(restFold);
    }

    const confirmBtn = el('button', { type: 'button', className: 'primary', text: 'Confirm' });
    confirmBtn.onclick = async () => {
      this.clearScreenError();
      const { numbers, errors } = buildConfirmPayload(allNumbers, rawValues);
      const firstErrKey = Object.keys(errors)[0];
      if (firstErrKey) {
        this.showScreenError(errors[firstErrKey]!);
        if (restFold && rest.some((item) => item.key === firstErrKey)) restFold.open = true;
        inputMap.get(firstErrKey)?.focus();
        return;
      }
      if (Object.keys(numbers).length === 0) {
        if (!window.confirm('Go on with fitted numbers? The price stays an estimate.')) return;
      }
      confirmBtn.disabled = true;
      try {
        const res = await workerJson<{ status: StudioJobStatus; room: StudioRoomJson }>(
          `/jobs/${encodeURIComponent(detail.id)}/confirm`,
          'POST',
          { numbers },
        );
        detail.status = res.status;
        detail.room = res.room;
        this.renderScreen();
      } catch (err) {
        confirmBtn.disabled = false;
        this.showScreenError(plainError(err));
      }
    };

    sections.push(
      el(
        'section',
        undefined,
        this.screenAlertEl,
        el('p', { className: 'muted', text: 'Only the measurements you typed above will be sent.' }),
        el('div', { className: 'actions' }, confirmBtn),
      ),
      this.editSection('Lines not on the real edges? Add a better photo or fix a taped length.'),
    );

    this.root.replaceChildren(...sections);
  }

  private renderReady(): void {
    const detail = this.detail!;
    this.screenAlertEl = el('div', { className: 'studio-alert', role: 'alert' });
    this.screenAlertEl.hidden = true;

    const previewActions = el('div', { className: 'actions' });
    const previewErr = el('div', { className: 'studio-alert', role: 'alert' });
    previewErr.hidden = true;

    const attachFileLink = (slot: HTMLElement, path: string, label: string, primary: boolean) => {
      const gen = this.generation;
      const status = el('span', { className: 'muted', text: `Loading ${label}…` });
      slot.append(status);
      const load = () => {
        status.textContent = `Loading ${label}…`;
        void workerBlob(`/jobs/${encodeURIComponent(detail.id)}/files/${path}`)
          .then((blob) => {
            if (gen !== this.generation || !slot.isConnected) return;
            const url = this.trackBlob(URL.createObjectURL(blob));
            const link = el('a', { className: primary ? 'btn primary' : 'btn', text: label });
            link.href = url;
            link.target = '_blank';
            link.rel = 'noopener';
            status.replaceWith(link);
          })
          .catch((err) => {
            if (gen !== this.generation || !slot.isConnected) return;
            previewErr.textContent = plainError(err);
            previewErr.hidden = false;
            const retryBtn = el('button', { type: 'button', text: `Retry ${label}` });
            retryBtn.onclick = () => {
              previewErr.hidden = true;
              retryBtn.replaceWith(status);
              load();
            };
            status.replaceWith(retryBtn);
          });
      };
      load();
    };

    if (detail.preview) {
      attachFileLink(previewActions, detail.preview, 'Open preview', true);
    }
    const docFiles = detail.files?.doc ?? [];
    if (docFiles.includes('proposal.pdf')) {
      attachFileLink(previewActions, 'doc/proposal.pdf', 'PDF', false);
    }
    if (!previewActions.childElementCount) {
      previewActions.append(el('p', { className: 'muted', text: 'No preview files found for this job.' }));
    }

    const filesSection = el(
      'section',
      undefined,
      el('h2', { text: detail.job.title || 'Preview ready' }),
      el('p', { className: 'muted', text: 'Total and working days are inside the preview.' }),
      previewErr,
      previewActions,
    );

    const changeSection = this.editSection('Wrong size or something missing? Change the photos or details.');
    const design = detail.design;
    if (!design) {
      this.root.replaceChildren(filesSection, changeSection);
      return;
    }

    const edits: StudioOptionEdit[] = (design.options ?? []).map((opt) => ({
      id: opt.id,
      name: opt.name ?? '',
      text: opt.text ?? '',
      hours: opt.hours !== undefined ? String(opt.hours) : '0',
      materials: opt.materials !== undefined ? String(opt.materials) : '0',
      work: typeof opt.work === 'string' && opt.work ? opt.work : 'skilled',
      drying_days: opt.drying_days !== undefined ? String(opt.drying_days) : '0',
    }));

    const optionsSection = el(
      'section',
      undefined,
      el('h2', { text: 'Options (Aaron only)' }),
      this.screenAlertEl,
    );

    for (const edit of edits) {
      const card = el('div', { className: 'studio-opt' }, el('h3', { text: edit.name || edit.id }));

      const nameIn = el('input', { type: 'text' });
      nameIn.value = edit.name;
      nameIn.oninput = () => { edit.name = nameIn.value; };

      const textIn = el('textarea');
      textIn.rows = 2;
      textIn.value = edit.text;
      textIn.oninput = () => { edit.text = textIn.value; };

      const hoursIn = el('input', { type: 'text' });
      hoursIn.value = edit.hours;
      hoursIn.oninput = () => { edit.hours = hoursIn.value; };

      const matIn = el('input', { type: 'text' });
      matIn.value = edit.materials;
      matIn.oninput = () => { edit.materials = matIn.value; };

      const workSel = el('select');
      for (const kind of WORK_KINDS) {
        const o = el('option', { text: kind });
        o.value = kind;
        o.selected = kind === edit.work;
        workSel.append(o);
      }
      workSel.onchange = () => { edit.work = workSel.value; };

      const dryIn = el('input', { type: 'text' });
      dryIn.value = edit.drying_days;
      dryIn.oninput = () => { edit.drying_days = dryIn.value; };

      card.append(
        el('label', undefined, 'Name', nameIn),
        el('label', undefined, 'Text', textIn),
        el(
          'div',
          { className: 'grid' },
          el('label', undefined, 'Hours', hoursIn),
          el('label', undefined, 'Materials ($)', matIn),
          el('label', undefined, 'Work kind', workSel),
          el('label', undefined, 'Drying days', dryIn),
        ),
      );
      const extra = design.options.find((o) => o.id === edit.id)?.private ?? [];
      if (extra.length) {
        const list = extra.map((x) => `${x.name} (${x.hours ?? 0} h, $${x.materials ?? 0})`).join('; ');
        card.append(el('p', { className: 'muted', text: `Also in the price, not shown to the client: ${list}` }));
      }
      optionsSection.append(card);
    }

    const rebuildBtn = el('button', { type: 'button', className: 'primary', text: 'Save and rebuild' });
    rebuildBtn.onclick = async () => {
      this.clearScreenError();
      const built = buildDesignUpdate(design, edits);
      if (built.error || !built.design) {
        this.showScreenError(built.error ?? 'Check the option values before saving.');
        return;
      }
      rebuildBtn.disabled = true;
      try {
        const res = await workerJson<{ status: StudioJobStatus; design: StudioDesignJson }>(
          `/jobs/${encodeURIComponent(detail.id)}/design`,
          'PUT',
          built.design,
        );
        detail.status = res.status;
        detail.design = res.design;
        this.renderScreen();
      } catch (err) {
        rebuildBtn.disabled = false;
        this.showScreenError(plainError(err));
      }
    };

    optionsSection.append(
      el('p', { className: 'muted', text: 'A rebuild takes 10 to 60 minutes.' }),
      el('div', { className: 'actions' }, rebuildBtn),
    );

    this.root.replaceChildren(filesSection, optionsSection, changeSection);
  }
}

let activeController: StudioController | null = null;

export function mountStudio(
  root: HTMLElement | null,
  room: RoomDoc,
  jobs: readonly JobDoc[],
  saveStudioJob: SaveStudioJob,
): void {
  unmountStudio();
  if (!root) return;
  activeController = new StudioController(root, room, jobs, saveStudioJob);
}

export function syncStudioRoom(room: RoomDoc, jobs: readonly JobDoc[]): void {
  activeController?.syncRoom(room, jobs);
}

export function unmountStudio(): void {
  activeController?.destroy();
  activeController = null;
}
