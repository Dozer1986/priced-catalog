import { addDays } from '../tracker/billing';
import type { InvoiceLineItem, JobDoc, QuoteDoc, RoomDesignResult, RoomDoc, SettingsDoc } from '../tracker/types';
import { ROOM_CATALOG, type CatalogItem } from './catalog';

const MAX_SUMMARY_LENGTH = 280;

function trimSummary(concept: string, maxLength = MAX_SUMMARY_LENGTH): string {
  const clean = concept.trim().replace(/\s+/g, ' ');
  if (clean.length <= maxLength) return clean;
  const slice = clean.slice(0, maxLength - 1);
  const lastSpace = slice.lastIndexOf(' ');
  const cut = lastSpace >= Math.floor(maxLength / 2) ? slice.slice(0, lastSpace) : slice;
  return `${cut.trimEnd()}…`;
}

function findCatalogPart(name: string, catalog: readonly CatalogItem[]): CatalogItem | undefined {
  const key = name.trim().toLowerCase();
  if (!key) return undefined;
  return catalog.find((entry) => entry.id.toLowerCase() === key || entry.name.toLowerCase() === key);
}

function partToLineItem(
  part: RoomDesignResult['parts'][number],
  catalog: readonly CatalogItem[],
): InvoiceLineItem {
  const match = findCatalogPart(part.item, catalog);
  const hasPrice = match?.defaultPriceCents !== undefined;
  const title = part.item.trim() || 'Item';
  const unit = part.unit.trim();
  const note = part.note.trim();
  const base = unit ? `${title} (${unit})` : title;
  const withNote = note ? `${base} — ${note}` : base;

  return {
    kind: 'materials',
    description: hasPrice ? withNote : `${withNote} — price needed`,
    qty: part.qty,
    unitPriceCents: hasPrice ? match.defaultPriceCents! : 0,
  };
}

function formatNotes(openQuestions: readonly string[]): string {
  const questions = openQuestions.map((question) => question.trim()).filter(Boolean);
  if (!questions.length) return '';
  return `Open questions:\n${questions.map((question) => `- ${question}`).join('\n')}`;
}

/** Converts a room's generated design into a draft QuoteDoc without storing derived totals. */
export function designToQuote(
  room: Pick<RoomDoc, 'jobId' | 'name'>,
  design: RoomDesignResult,
  job: JobDoc | null | undefined,
  settings: SettingsDoc,
  nextNumber: string,
  today: string,
  catalog: readonly CatalogItem[] = ROOM_CATALOG,
): QuoteDoc {
  if (!room.jobId || !job || job._id !== room.jobId) {
    throw new Error('Link a KAMO Services job to this room before making a quote.');
  }

  return {
    _id: `quote:${crypto.randomUUID()}`,
    type: 'quote',
    jobId: job._id,
    number: nextNumber.trim(),
    date: today,
    validUntil: addDays(today, 30),
    summary: trimSummary(design.concept),
    notes: formatNotes(design.openQuestions),
    status: 'draft',
    businessName: settings.businessName,
    customer: job.customer,
    address: job.address,
    jobName: job.name,
    rateCents: Math.round((job.rate ?? settings.defaultRate) * 100),
    taxRate: settings.taxRate,
    taxLabel: settings.taxLabel,
    labor: design.labor
      .map((row) => ({ task: row.task.trim(), hours: row.hours }))
      .filter((row) => row.task || row.hours > 0),
    items: design.parts.map((part) => partToLineItem(part, catalog)),
    createdAt: new Date().toISOString(),
  };
}
