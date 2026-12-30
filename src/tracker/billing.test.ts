import { describe, it, expect } from 'vitest';
import type { EntryDoc, InvoiceDoc, InvoiceTotals, QuoteDoc, ReceiptDoc, ReceiptLine } from './types';
import {
  billableHours,
  byWorkOrder,
  parseHours,
  parsePriceCents,
  invoiceTotals,
  nextInvoiceNumber,
  nextQuoteNumber,
  quoteTotals,
  addDays,
  formatMoney,
  unpaidCents,
  PRIOR_ISSUED_INVOICE_NUMBERS,
  toEditableItems,
  toLineItems,
  unbilledQuoteItems,
  unbilledReceiptLines,
  invoiceProblems,
  invoicesBilling,
} from './billing';

const receiptLine = (billable = true): ReceiptLine => ({
  item: 'SCREWS',
  description: 'Screws',
  sku: '',
  qty: 2,
  unitPriceCents: 1250,
  taxRate: 0.07,
  category: '',
  project: '',
  billable,
});

const receipt = (id: string, jobId: string, lines: ReceiptLine[]): ReceiptDoc => ({
  _id: `receipt:${id}`,
  type: 'receipt',
  status: 'confirmed',
  jobId,
  date: '2026-06-01',
  vendor: 'Menards',
  storeCity: '',
  storeState: '',
  paidWith: '',
  subtotalCents: null,
  taxCents: null,
  totalCents: null,
  notes: '',
  lines,
  createdAt: '2026-06-01T10:00:00.000Z',
});

const invoiceWithReceiptLine = (receiptLineRef: string): InvoiceDoc => ({
  items: [{ kind: 'materials', description: 'Screws', qty: 2, unitPriceCents: 1250, receiptLine: receiptLineRef }],
} as InvoiceDoc);

// Two devices, both offline, bill hours of the same job; `a` also has a receipt line that `b` bills again.
const labor = (id: string, hours: number) => ({ entryId: `entry:${id}`, date: '2026-06-01', task: `Task ${id}`, hours });
const invoice = (id: string, rows: InvoiceDoc['labor'], extra: Partial<InvoiceDoc> = {}) =>
  ({ _id: `invoice:${id}`, number: `INV-${id}`, labor: rows, items: [], ...extra }) as unknown as InvoiceDoc;
const entry = (id: string, minutes: number) => ({ _id: `entry:${id}`, minutes }) as EntryDoc;

describe('billing pure functions', () => {
  describe('invoiceProblems', () => {
    const screws = invoiceWithReceiptLine('receipt:one#0').items;
    const a = invoice('a', [labor('1', 2.5), labor('2', 1)], { items: screws });
    const b = invoice('b', [labor('1', 2.5)], { items: screws });
    const c = invoice('c', [labor('3', 1)]);
    const entries = [entry('1', 150), entry('2', 60), entry('3', 60)];

    it('names the hours and receipt lines two invoices both bill, on each of the two', () => {
      expect(invoicesBilling('entry:1', [a, b, c])).toEqual([a, b]);
      expect(invoiceProblems(a, [a, b, c], entries)).toEqual([
        'Billed twice: INV-b also has 2026-06-01 Task 1, Screws. Keep one of the two invoices and delete the other.',
      ]);
      expect(invoiceProblems(b, [a, b, c], entries)[0]).toContain('INV-a also has 2026-06-01 Task 1, Screws');
      expect(invoiceProblems(c, [a, b, c], entries)).toEqual([]);

      const zero = invoice('z', [labor('3', 0)], { paidDate: '2026-06-02' });
      expect(invoiceProblems(c, [c, zero], entries)).toEqual([]);
      expect(invoiceProblems(zero, [c, zero], entries)).toEqual([]);
    });

    it('finds nothing once one of the two is deleted, and the hours are still billed', () => {
      expect(invoiceProblems(a, [a, c], entries)).toEqual([]);
      expect(invoicesBilling('entry:1', [a, c])).toEqual([a]);
    });

    it('says when the hours changed after billing, until the invoice is paid', () => {
      const edited = [entry('1', 240), entry('2', 60)];
      expect(invoiceProblems(a, [a], edited)).toEqual([expect.stringContaining('2026-06-01 Task 1 is 4 hrs now but 2.5 here')]);
      expect(invoiceProblems({ ...a, paidDate: '2026-06-02' }, [a], edited)).toEqual([]);
      expect(invoiceProblems(a, [a], [])).toEqual([]); // the entry was deleted: nothing to compare
    });
  });

  describe('toEditableItems', () => {
    it('turns saved lines into form rows that save back unchanged', () => {
      const items = [
        { kind: 'materials' as const, description: 'Breakers', qty: 2, unitPriceCents: 1250 },
        { kind: 'equipment' as const, description: 'Lift', qty: 1, unitPriceCents: 120000 },
      ];
      const rows = toEditableItems(items);
      expect(rows.map((r) => r.unitPriceStr)).toEqual(['12.50', '1200.00']);
      expect(toLineItems(rows)).toEqual(items);
    });

    it('keeps a receipt line reference through form conversion', () => {
      const items = [{ kind: 'materials' as const, description: 'Screws', qty: 2, unitPriceCents: 1250, receiptLine: 'receipt:abc#0' }];
      expect(toLineItems(toEditableItems(items))).toEqual(items);
    });

    it('keeps "price needed" on a part until it has a price', () => {
      const part = { kind: 'materials' as const, description: 'Can light (each) — 4 in — price needed', qty: 6, unitPriceCents: 0 };
      const [row] = toEditableItems([part]);
      expect(toLineItems([row!])).toEqual([part]);
      expect(toLineItems([{ ...row!, unitPriceStr: '18.50' }])).toEqual([{ ...part, description: 'Can light (each) — 4 in', unitPriceCents: 1850 }]);
    });
  });

  describe('unbilledQuoteItems', () => {
    const part = (description: string, qty: number) => ({ kind: 'materials' as const, description, qty, unitPriceCents: 1250 });
    const quote = { _id: 'quote:one', items: [part('Breaker', 4), part('Breaker', 0.3), part('Old panel credit', -1)] } as unknown as QuoteDoc;
    const billing = (quoteId: string, items: InvoiceDoc['items']) => ({ quoteId, items }) as InvoiceDoc;

    it('offers the whole quote until something is billed from it', () => {
      const other = billing('quote:two', [{ ...part('Breaker', 4), quoteLine: 0 }]);
      expect(unbilledQuoteItems(quote, [other])).toEqual(quote.items.map((item, quoteLine) => ({ ...item, quoteLine })));
    });

    it('leaves out what earlier invoices bill, by line and quantity, also when the text was changed', () => {
      const first = billing('quote:one', [
        { ...part('20 A breaker', 3), quoteLine: 0 },
        { ...part('Breaker', 0.1), quoteLine: 1 },
        { ...part('Old panel credit', -1), quoteLine: 2 },
        part('Breaker', 9), // added by hand, not from the quote
      ]);
      expect(unbilledQuoteItems(quote, [first]).map((item) => [item.quoteLine, item.qty])).toEqual([[0, 1], [1, 0.2]]);
      const second = billing('quote:one', [{ ...part('Breaker', 2), quoteLine: 0 }]);
      expect(unbilledQuoteItems(quote, [first, second]).map((item) => item.quoteLine)).toEqual([1]);
    });

    it('keeps the line of the quote through the invoice form', () => {
      expect(toLineItems(toEditableItems(unbilledQuoteItems(quote, []))).map((item) => item.quoteLine)).toEqual([0, 1, 2]);
    });
  });

  describe('unbilledReceiptLines', () => {
    const jobReceipt = receipt('one', 'job:one', [receiptLine(), receiptLine(false)]);
    const otherJobReceipt = receipt('two', 'job:two', [receiptLine()]);

    it('returns billable lines for the selected job', () => {
      expect(unbilledReceiptLines('job:one', [jobReceipt], []).map((line) => line.receiptLine)).toEqual(['receipt:one#0']);
    });

    it('ignores receipts assigned to another job', () => {
      expect(unbilledReceiptLines('job:one', [otherJobReceipt], [])).toEqual([]);
    });

    it('excludes a line referenced by an invoice', () => {
      expect(unbilledReceiptLines('job:one', [jobReceipt], [invoiceWithReceiptLine('receipt:one#0')])).toEqual([]);
    });

    it('offers the line again after the invoice is gone', () => {
      const invoices = [invoiceWithReceiptLine('receipt:one#0')];
      expect(unbilledReceiptLines('job:one', [jobReceipt], invoices)).toEqual([]);
      expect(unbilledReceiptLines('job:one', [jobReceipt], []).map((line) => line.receiptLine)).toEqual(['receipt:one#0']);
    });

    it('names a line without a description by its item', () => {
      const typed = receipt('typed', 'job:one', [{ ...receiptLine(), description: '' }]);
      expect(unbilledReceiptLines('job:one', [typed], [])[0]!.line.description).toBe('SCREWS');
    });

    it('drops a leftover discount once the receipt has no items left to bill', () => {
      const coupon = { ...receiptLine(), qty: 1, unitPriceCents: -500 };
      const withCoupon = receipt('three', 'job:one', [receiptLine(), coupon]);
      expect(unbilledReceiptLines('job:one', [withCoupon], []).map((line) => line.receiptLine)).toEqual(['receipt:three#0', 'receipt:three#1']);
      expect(unbilledReceiptLines('job:one', [withCoupon], [invoiceWithReceiptLine('receipt:three#0')])).toEqual([]);
    });
  });

  it('puts work in the order it was done, also within a day', () => {
    const work = (task: string, date: string, times: Partial<EntryDoc>) => ({ task, date, ...times }) as EntryDoc;
    const entries = [
      work('Set the tub', '2026-06-02', { updatedAt: '2026-06-02T21:05:00.000Z' }),
      work('Plumbing', '2026-06-02', { start: '2026-06-02T17:00:00.000Z', updatedAt: '2026-06-03T09:00:00.000Z' }),
      work('Cleanup', '2026-06-03', {}),
      work('Tore out the old tub', '2026-06-02', { start: '2026-06-02T12:00:00.000Z' }),
      work('Bought the tub', '2026-05-30', { updatedAt: '2026-06-04T09:00:00.000Z' }),
    ];
    expect(entries.sort(byWorkOrder).map((e) => e.task)).toEqual(['Bought the tub', 'Tore out the old tub', 'Plumbing', 'Set the tub', 'Cleanup']);
  });

  describe('billableHours', () => {
    it('rounds minutes to the nearest 15 minutes as specified', () => {
      expect(billableHours(67)).toBe(1);
      expect(billableHours(68)).toBe(1.25);
      expect(billableHours(8)).toBe(0.25);
      expect(billableHours(150)).toBe(2.5);
      expect(billableHours(0)).toBe(0);
    });

    it('bills short work as a quarter hour, but not a timer tapped by mistake', () => {
      expect(billableHours(7)).toBe(0.25);
      expect(billableHours(1)).toBe(0.25);
      expect(billableHours(0.4)).toBe(0);
    });
  });

  describe('parseHours', () => {
    it('parses valid decimal hours into minutes', () => {
      expect(parseHours('2.5')).toBe(150);
      expect(parseHours('.5')).toBe(30);
      expect(parseHours('.')).toBeNull();
    });

    it('parses valid colon format into minutes', () => {
      expect(parseHours('2:30')).toBe(150);
      expect(parseHours('0:45')).toBe(45);
    });

    it('returns null on invalid, empty, negative, or invalid-minute inputs', () => {
      expect(parseHours('')).toBeNull();
      expect(parseHours('   ')).toBeNull();
      expect(parseHours('abc')).toBeNull();
      expect(parseHours('-1')).toBeNull();
      expect(parseHours('-2.5')).toBeNull();
      expect(parseHours('2:60')).toBeNull();
      expect(parseHours('1:75')).toBeNull();
    });
  });

  describe('invoiceTotals', () => {
    it('matches the exact specified financial calculation', () => {
      const result = invoiceTotals(
        [1.25, 2.5],
        10000,
        [
          { kind: 'equipment', description: 'Item 1', qty: 1, unitPriceCents: 24999 },
          { kind: 'materials', description: 'Item 2', qty: 3, unitPriceCents: 410 },
        ],
        0.07
      );

      expect(result).toEqual({
        equipmentCents: 24999,
        materialsCents: 1230,
        laborHours: 3.75,
        laborCents: 37500,
        subtotalCents: 63729,
        taxCents: 1836,
        dueCents: 65565,
      });
    });

    it('rounds a line, the hours, the labor and the tax to the nearest cent, never just down', () => {
      const materials = (qty: number, unitPriceCents: number) => [{ kind: 'materials' as const, description: 'Trim', qty, unitPriceCents }];
      expect(invoiceTotals([], 0, materials(2.5, 503), 0).materialsCents).toBe(1258); // 1257.5
      expect(invoiceTotals([], 0, materials(1, 1099), 0.07).taxCents).toBe(77); // 76.93
      expect(invoiceTotals([1.25], 8750, [], 0).laborCents).toBe(10938); // 10937.5
      expect(invoiceTotals([0.2, 0.7], 10000, [], 0)).toMatchObject({ laborHours: 0.9, laborCents: 9000 }); // adds up to 0.8999999999999999
    });
  });

  describe('nextInvoiceNumber', () => {
    it('generates sequential numbers accounting for prior issued constant', () => {
      expect(PRIOR_ISSUED_INVOICE_NUMBERS).toContain('INV-2026-001');

      expect(nextInvoiceNumber([], '2026-11-10')).toBe('INV-2026-004');
      expect(nextInvoiceNumber(['INV-2026-002', 'INV-2026-007'], '2026-11-10')).toBe('INV-2026-008');
      expect(nextInvoiceNumber([], '2027-01-03')).toBe('INV-2027-001');
    });
  });

  describe('nextQuoteNumber', () => {
    it('counts up per year from the quotes already written', () => {
      expect(nextQuoteNumber([], '2026-11-26')).toBe('Q-2026-001');
      expect(nextQuoteNumber(['Q-2026-002', 'Q-2026-009', 'Q-2025-040', 'INV-2026-050'], '2026-11-26')).toBe('Q-2026-010');
      expect(nextQuoteNumber(['Q-2026-009'], '2027-01-02')).toBe('Q-2027-001');
    });
  });

  describe('addDays', () => {
    it('crosses month and year ends', () => {
      expect(addDays('2026-11-26', 30)).toBe('2026-12-26');
      expect(addDays('2026-12-15', 30)).toBe('2027-01-14');
      expect(addDays('2028-02-01', 28)).toBe('2028-02-29');
    });
  });

  describe('parsePriceCents', () => {
    it('reads plain, dollar-sign and comma prices', () => {
      expect(parsePriceCents('45')).toBe(4500);
      expect(parsePriceCents(' 19.99 ')).toBe(1999);
      expect(parsePriceCents('.99')).toBe(99);
      expect(parsePriceCents('$.')).toBeNull();
      expect(parsePriceCents('$1,200.00')).toBe(120000);
      expect(parsePriceCents('')).toBe(0);
    });

    it('rejects anything that is not a price', () => {
      expect(parsePriceCents('twelve hundred')).toBeNull();
      expect(parsePriceCents('-5')).toBeNull();
      expect(parsePriceCents('1.2.3')).toBeNull();
      expect(parsePriceCents('12,50')).toBeNull();
    });
  });

  describe('formatMoney', () => {
    it('formats cents into USD currency strings', () => {
      expect(formatMoney(123456)).toBe('$1,234.56');
      expect(formatMoney(26316)).toBe('$263.16');
      expect(formatMoney(0)).toBe('$0.00');
    });
  });

  describe('unpaidCents', () => {
    it('sums the amount due on unpaid invoices only, in cents', () => {
      const inv = (dueCents: number, paidDate?: string) => ({ paidDate, totals: { dueCents } as InvoiceTotals });
      expect(unpaidCents([])).toBe(0);
      expect(unpaidCents([inv(26316), inv(10001), inv(50000, '2026-11-27')])).toBe(36317);
      expect(unpaidCents([inv(50000, '2026-11-27')])).toBe(0);
    });
  });
});

describe('quoteTotals', () => {
  it('adds set prices to hours at the quote rate, and never taxes them', () => {
    const labor = [{ task: 'Trim', hours: 2.5 }, { task: 'Storm door', hours: 0, priceCents: 24500 }];
    const items = [{ kind: 'materials' as const, description: 'Door', qty: 1, unitPriceCents: 10000 }];
    expect(quoteTotals({ labor, items, rateCents: 8000, taxRate: 0.07 })).toMatchObject({
      laborHours: 2.5, laborCents: 44500, subtotalCents: 54500, taxCents: 700, dueCents: 55200,
    });
  });
});
