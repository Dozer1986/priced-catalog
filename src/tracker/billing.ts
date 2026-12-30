import type { EntryDoc, InvoiceDoc, InvoiceLineItem, InvoiceTotals, QuoteDoc, ReceiptDoc, ReceiptLine } from './types';

export const PRIOR_ISSUED_INVOICE_NUMBERS: readonly string[] = ['INV-2026-001', 'INV-2026-002', 'INV-2026-003']; // issued outside the app

/**
 * Rounds duration in minutes to billable hours (nearest 15 minutes = 0.25 h). Any work bills at least a quarter hour;
 * under half a minute is a timer tapped by mistake.
 */
export function billableHours(minutes: number): number {
  return minutes < 0.5 ? 0 : Math.max(1, Math.round(minutes / 15)) / 4;
}

/** False when the hours typed are more than a long day and the user says they are a slip (25 for 2.5). */
export function confirmLongDay(minutes: number): boolean {
  return minutes <= 16 * 60 || window.confirm(`Really ${hoursLabel(billableHours(minutes))}?`);
}

/**
 * Oldest work first: by date, and within a day by when it was timed or typed in.
 * shortcut: editing an entry typed by hand moves it to the end of its day, store when it was made if that bothers him.
 */
export function byWorkOrder(a: EntryDoc, b: EntryDoc): number {
  return a.date.localeCompare(b.date) || (a.start ?? a.updatedAt ?? '').localeCompare(b.start ?? b.updatedAt ?? '');
}

/**
 * Parses user input in decimal hours ("2.5") or colon format ("2:30", "0:45")
 * into total minutes. Returns null on invalid format, empty input, negatives,
 * or minutes >= 60 in colon format.
 */
export function parseHours(text: string): number | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('-')) return null;

  // Check colon format: H:MM or HH:MM
  const colonMatch = trimmed.match(/^(\d+):(\d{1,2})$/);
  if (colonMatch && colonMatch[1] !== undefined && colonMatch[2] !== undefined) {
    const hours = parseInt(colonMatch[1], 10);
    const mins = parseInt(colonMatch[2], 10);
    if (mins >= 60 || mins < 0 || hours < 0) return null;
    return hours * 60 + mins;
  }

  // Check decimal format: e.g. "2.5", "2", "0.75", ".75"
  const decimalMatch = trimmed.match(/^(\d+\.?\d*|\.\d+)$/);
  if (decimalMatch) {
    const val = parseFloat(trimmed);
    if (Number.isNaN(val) || val < 0) return null;
    return Math.round(val * 60);
  }

  return null;
}

/**
 * Parses a price typed as "45", "19.99" or "$1,200.00" into cents. Blank is $0; anything else is null.
 */
export function parsePriceCents(text: string): number | null {
  const clean = text.trim().replace(/^\$\s*/, '');
  if (!clean) return 0;
  // Commas only as thousands separators, so "12,50" is an error instead of $1,250.
  if (!/^((\d+|\d{1,3}(,\d{3})+)(\.\d*)?|\.\d+)$/.test(clean)) return null;
  return Math.round(parseFloat(clean.replace(/,/g, '')) * 100);
}

/** An equipment or materials row on the invoice / quote form, price as typed. */
export interface EditableItem {
  id: string;
  kind: 'equipment' | 'materials';
  description: string;
  qty: number;
  unitPriceStr: string;
  receiptLine?: string;
  quoteLine?: number;
}

export const PRICE_ERROR = 'Enter each price as a number, like 45 or 1,200.00.';

export const hasBadPrice = (items: EditableItem[]) => items.some((item) => parsePriceCents(item.unitPriceStr) === null);

/** Ends a part's description on a quote made from a room, until the part has a price. */
export const PRICE_NEEDED = ' — price needed';

/** The rows worth saving: blank rows are dropped. */
export function toLineItems(items: EditableItem[]): InvoiceLineItem[] {
  return items
    .filter((item) => item.description.trim() || (parsePriceCents(item.unitPriceStr) ?? 0) > 0)
    .map((item) => {
      const unitPriceCents = parsePriceCents(item.unitPriceStr) ?? 0;
      return {
        kind: item.kind,
        description: unitPriceCents ? item.description.replace(PRICE_NEEDED, '').trim() : item.description.trim(),
        qty: Number(item.qty) || 0,
        unitPriceCents,
        ...(item.receiptLine && { receiptLine: item.receiptLine }),
        ...(item.quoteLine !== undefined && { quoteLine: item.quoteLine }),
      };
    });
}

/** Saved lines back into form rows, so a saved quote can be edited or billed. */
export function toEditableItems(items: InvoiceLineItem[]): EditableItem[] {
  return items.map((item) => ({
    id: crypto.randomUUID(),
    kind: item.kind,
    description: item.description,
    qty: item.qty,
    unitPriceStr: (item.unitPriceCents / 100).toFixed(2),
    ...(item.receiptLine && { receiptLine: item.receiptLine }),
    ...(item.quoteLine !== undefined && { quoteLine: item.quoteLine }),
  }));
}

/** A quote's lines for its next invoice, without what its earlier invoices already bill. */
export function unbilledQuoteItems(quote: QuoteDoc, invoices: InvoiceDoc[]): InvoiceLineItem[] {
  const billed = invoices.filter((invoice) => invoice.quoteId === quote._id).flatMap((invoice) => invoice.items);
  return quote.items.flatMap((item, quoteLine) => {
    const qty = billed.filter((b) => b.quoteLine === quoteLine).reduce((left, b) => left - b.qty, item.qty);
    const left = Math.round(qty * 1000) / 1000; // 0.3 - 0.1 is not quite 0.2
    return left === item.qty || left * item.qty > 0 ? [{ ...item, qty: left, quoteLine }] : [];
  });
}

export interface UnbilledReceiptLine {
  receipt: ReceiptDoc;
  line: ReceiptLine;
  lineIndex: number;
  receiptLine: string;
}

/** Billable receipt lines assigned to a job that are not referenced by a saved invoice. */
// shortcut: lines are keyed by position, so deleting a line on a not-yet-filed receipt after billing it can re-offer
// another line; filed receipts can't be edited. Upgrade to a stable line id if that ever bites.
export function unbilledReceiptLines(jobId: string, receipts: ReceiptDoc[], invoices: InvoiceDoc[]): UnbilledReceiptLine[] {
  const billed = new Set(invoices.flatMap((invoice) => invoice.items.map((item) => item.receiptLine).filter(Boolean)));
  return receipts
    .filter((receipt) => receipt.jobId === jobId)
    .flatMap((receipt) => {
      const open = receipt.lines.flatMap((line, lineIndex) => {
        const receiptLine = `${receipt._id}#${lineIndex}`;
        const named = { ...line, description: line.description.trim() || line.item }; // typed by hand, often only the item
        return line.billable && !billed.has(receiptLine) ? [{ receipt, line: named, lineIndex, receiptLine }] : [];
      });
      // A discount left off the invoice stays with the owner; once the receipt's items are all billed, stop offering it.
      return open.some(({ line }) => !isDiscount(line)) ? open : [];
    });
}

/** The invoices that bill a time entry: none, one, or two when two devices billed it while offline. */
export function invoicesBilling(entryId: string, invoices: InvoiceDoc[]): InvoiceDoc[] {
  return invoices.filter((invoice) => invoice.labor.some((row) => row.entryId === entryId));
}

/**
 * What is wrong with an invoice after two devices worked offline, as messages for the user. Each device saved
 * correctly on its own, so this only shows once they have synced.
 */
export function invoiceProblems(invoice: InvoiceDoc, invoices: InvoiceDoc[], entries: EntryDoc[]): string[] {
  const problems: string[] = [];
  for (const other of invoices) {
    if (other._id === invoice._id) continue;
    const hours = invoice.labor.filter((row) => row.hours > 0 && other.labor.some((o) => o.entryId === row.entryId && o.hours > 0));
    const items = invoice.items.filter((item) => item.receiptLine && other.items.some((o) => o.receiptLine === item.receiptLine));
    const twice = [...hours.map((row) => `${row.date} ${row.task || 'Labor'}`), ...items.map((item) => item.description)];
    if (twice.length > 0) {
      problems.push(`Billed twice: ${other.number} also has ${twice.join(', ')}. Keep one of the two invoices and delete the other.`);
    }
  }
  for (const row of invoice.paidDate ? [] : invoice.labor) {
    const entry = entries.find((e) => e._id === row.entryId);
    const now = billableHours(entry?.minutes ?? 0);
    if (entry && now !== row.hours) {
      problems.push(
        `Hours changed after billing: ${row.date} ${row.task || 'Labor'} is ${now} hrs now but ${row.hours} here. To bill the change, delete this invoice and make it again.`,
      );
    }
  }
  return problems;
}

/** A coupon, instant rebate or discount line (a return is a negative qty instead). */
export function isDiscount(line: ReceiptLine): boolean {
  return line.unitPriceCents < 0;
}

/**
 * Calculates invoice financial totals in integer cents.
 * Labor is never taxed.
 */
export function invoiceTotals(
  laborHours: number[],
  rateCents: number,
  items: InvoiceLineItem[],
  taxRate: number
): InvoiceTotals {
  let equipmentCents = 0;
  let materialsCents = 0;

  for (const item of items) {
    const lineCents = Math.round(item.qty * item.unitPriceCents);
    if (item.kind === 'equipment') {
      equipmentCents += lineCents;
    } else if (item.kind === 'materials') {
      materialsCents += lineCents;
    }
  }

  const rawLaborHours = laborHours.reduce((sum, h) => sum + h, 0);
  const roundedLaborHours = Math.round(rawLaborHours * 100) / 100;
  const laborCents = Math.round(roundedLaborHours * rateCents);
  const subtotalCents = equipmentCents + materialsCents + laborCents;
  const taxCents = Math.round((equipmentCents + materialsCents) * taxRate);
  const dueCents = subtotalCents + taxCents;

  return {
    equipmentCents,
    materialsCents,
    laborHours: roundedLaborHours,
    laborCents,
    subtotalCents,
    taxCents,
    dueCents,
  };
}

/** What one labor row of a quote costs: its set price, or its hours at the quote's rate. */
export function quoteLaborCents(row: QuoteDoc['labor'][number], rateCents: number): number {
  return row.priceCents ?? Math.round(row.hours * rateCents);
}

/** A quote's totals, worked out from its labor and items. Labor is the sum of the row prices the customer sees. */
export function quoteTotals(quote: Pick<QuoteDoc, 'labor' | 'rateCents' | 'items' | 'taxRate'>): InvoiceTotals {
  const hours = quote.labor.filter((row) => row.priceCents === undefined).map((row) => row.hours);
  const totals = invoiceTotals(hours, quote.rateCents, quote.items, quote.taxRate);
  const laborCents = quote.labor.reduce((sum, row) => sum + quoteLaborCents(row, quote.rateCents), 0);
  const added = laborCents - totals.laborCents;
  return { ...totals, laborCents, subtotalCents: totals.subtotalCents + added, dueCents: totals.dueCents + added };
}

/**
 * Generates the next sequential invoice number for a given year.
 * Format: INV-<year>-<3-digit seq>
 * Sequence starts after any prior issued invoices (e.g. INV-2026-001).
 */
export function nextInvoiceNumber(existingNumbers: string[], date: string | Date): string {
  let year: number;
  if (typeof date === 'string') {
    const match = date.match(/^(\d{4})/);
    year = match && match[1] !== undefined ? parseInt(match[1], 10) : new Date(date).getFullYear();
  } else {
    year = date.getFullYear();
  }

  const allNumbers = [...PRIOR_ISSUED_INVOICE_NUMBERS, ...existingNumbers];
  let maxSeq = 0;
  const prefix = `INV-${year}-`;
  for (const num of allNumbers) {
    if (num.startsWith(prefix)) {
      const seqPart = parseInt(num.slice(prefix.length), 10);
      if (!Number.isNaN(seqPart) && seqPart > maxSeq) {
        maxSeq = seqPart;
      }
    }
  }

  const nextSeq = maxSeq + 1;
  return `INV-${year}-${String(nextSeq).padStart(3, '0')}`;
}

/** Q-<year>-<3-digit seq>, one past the highest quote number of the date's year. */
export function nextQuoteNumber(existingNumbers: string[], date: string): string {
  const prefix = `Q-${date.slice(0, 4)}-`;
  const seqs = existingNumbers.filter((n) => n.startsWith(prefix)).map((n) => parseInt(n.slice(prefix.length), 10) || 0);
  return `${prefix}${String(Math.max(0, ...seqs) + 1).padStart(3, '0')}`;
}

/** Cents still owed: the amount due on every invoice with no paidDate. */
export function unpaidCents(invoices: Pick<InvoiceDoc, 'paidDate' | 'totals'>[]): number {
  return invoices.filter((inv) => !inv.paidDate).reduce((sum, inv) => sum + inv.totals.dueCents, 0);
}

/** 'YYYY-MM-DD' plus `days` days, in local time. */
export function addDays(date: string, days: number): string {
  const [y, m, d] = date.split('-').map(Number);
  return getLocalDateString(new Date(y!, m! - 1, d! + days));
}

/**
 * Formats an integer cent amount into standard USD currency format ($1,234.56).
 */
export function formatMoney(cents: number): string {
  return new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: 'USD',
  }).format(cents / 100);
}

/** "1 hour", "2.5 hours". */
export function hoursLabel(hours: number): string {
  return `${hours} ${hours === 1 ? 'hour' : 'hours'}`;
}

/**
 * Returns YYYY-MM-DD in local time.
 */
export function getLocalDateString(d: Date = new Date()): string {
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}
