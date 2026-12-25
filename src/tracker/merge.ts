import type { TrackerDoc } from './types';

type Fields = Record<string, unknown>;

const same = (x: unknown, y: unknown) => JSON.stringify(x) === JSON.stringify(y);
type Photo = { digest?: string } | undefined;
// Two versions of a doc list the fields of one photo in a different order; the digest of its content tells whether it changed.
const samePhoto = (x: unknown, y: unknown) => (x as Photo)?.digest === (y as Photo)?.digest;
// _rev, _revisions, _conflicts and the like describe one revision. Attachments are room/receipt data.
const isData = (key: string) => key === '_id' || key === '_attachments' || !key.startsWith('_');

function mergePhotos(baseKnown: boolean, base: unknown, a: unknown, b: unknown, newer: unknown): Record<string, unknown> | undefined {
  const o = (base ?? {}) as Record<string, unknown>;
  const x = (a ?? {}) as Record<string, unknown>;
  const y = (b ?? {}) as Record<string, unknown>;
  const latest = (newer ?? {}) as Record<string, unknown>;
  const merged: Record<string, unknown> = {};
  for (const key of new Set([...Object.keys(o), ...Object.keys(x), ...Object.keys(y)])) {
    let value: unknown;
    if (samePhoto(x[key], y[key])) value = x[key];
    else if (baseKnown && samePhoto(x[key], o[key])) value = y[key];
    else if (baseKnown && samePhoto(y[key], o[key])) value = x[key];
    else value = latest[key];
    if (value !== undefined) merged[key] = value;
  }
  return Object.keys(merged).length ? merged : undefined;
}

/** True when two versions of a doc hold the same data. */
export function sameData(a: TrackerDoc, b: TrackerDoc): boolean {
  const [x, y] = [a, b] as unknown as [Fields, Fields];
  return [...new Set([...Object.keys(x), ...Object.keys(y)])]
    .filter(isData)
    .every((key) => same(x[key], y[key]));
}

/**
 * Merges two versions of a doc that were edited on different devices while offline. `base` is
 * the version both edits started from, when this device still has it. A field changed on one
 * side keeps that change; a field changed on both keeps the later save. A timer stopped on both
 * keeps the earlier stop, because the later one came from a device that still showed it running.
 * A receipt's `lines` array and a room's `inspiration` and `requirements` lists are one field each: if both
 * sides edited one, the later save's list wins whole.
 */
export function mergeEdits(base: TrackerDoc | undefined, a: TrackerDoc, b: TrackerDoc): TrackerDoc {
  const [x, y, o] = [a, b, base ?? {}] as unknown as [Fields, Fields, Fields];
  const newer = (b.updatedAt ?? '') > (a.updatedAt ?? '') ? y : x;
  const merged: Fields = {};
  for (const key of new Set([...Object.keys(x), ...Object.keys(y), ...Object.keys(o)])) {
    if (!isData(key) || key === '_attachments') continue;
    let value: unknown;
    if (same(x[key], y[key])) value = x[key];
    else if (base && same(x[key], o[key])) value = y[key];
    else if (base && same(y[key], o[key])) value = x[key];
    else value = newer[key]; // changed on both sides, or no base to tell which side changed it
    if (value !== undefined) merged[key] = value;
  }
  if (typeof x.end === 'string' && typeof y.end === 'string' && x.end !== y.end) {
    const first = x.end <= y.end ? x : y;
    merged.end = first.end;
    merged.minutes = first.minutes;
  }
  const attachments = mergePhotos(!!base, o._attachments, x._attachments, y._attachments, newer._attachments);
  if (attachments) merged._attachments = attachments;
  return merged as unknown as TrackerDoc;
}
