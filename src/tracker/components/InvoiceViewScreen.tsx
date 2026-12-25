import { useState, type ReactNode } from 'react';
import type { InvoiceDoc, EntryDoc } from '../types';
import { removeDoc, saveDoc } from '../db';
import { formatMoney, getLocalDateString, hoursLabel, invoiceProblems, nextInvoiceNumber } from '../billing';
import { SheetItemSections, SheetTotals } from './InvoiceParts';
import '../invoice.css';

interface InvoiceViewScreenProps {
  invoiceId: string;
  invoices: InvoiceDoc[];
  entries: EntryDoc[];
}

function Warning({ children }: { children: ReactNode }) {
  return (
    <div role="alert" className="no-print mx-auto mb-6 max-w-[760px] px-4">
      <div className="flex flex-wrap items-center justify-between gap-3 rounded border border-red-500/50 p-3 text-sm text-red-400">
        {children}
      </div>
    </div>
  );
}

export function InvoiceViewScreen({
  invoiceId,
  invoices,
  entries,
}: InvoiceViewScreenProps) {
  const invoice = invoices.find((inv) => inv._id === invoiceId);
  const [paidDate, setPaidDate] = useState(getLocalDateString);
  const [paidMethod, setPaidMethod] = useState('');

  if (!invoice) {
    return (
      <div className="mx-auto max-w-xl px-4 py-8 text-center text-ink">
        <p className="text-ink-2">Invoice not found.</p>
        <a href="#/invoices" className="mt-4 inline-block text-mark hover:underline">
          View all invoices
        </a>
      </div>
    );
  }

  // Two devices offline can each give out the same next number.
  const sharesNumber = invoices.some((inv) => inv._id !== invoice._id && inv.number === invoice.number);
  const renumber = () => {
    const number = nextInvoiceNumber(invoices.map((inv) => inv.number), invoice.date);
    return saveDoc<InvoiceDoc>(invoice._id, (inv) => inv && { ...inv, number });
  };

  // Omit 0-hour labor rows
  const laborRows = invoice.labor.filter((row) => row.hours > 0);

  const handleDelete = async () => {
    if (
      window.confirm(
        `Delete invoice ${invoice.number}? Its hours become unbilled, unless another invoice has them too.`
      )
    ) {
      // Find matching entries
      const associated = entries.filter((e) => e.invoiceId === invoice._id);
      for (const entry of associated) {
        await saveDoc<EntryDoc>(entry._id, (e) => e && { ...e, invoiceId: undefined });
      }
      await removeDoc(invoice._id);
      window.location.hash = '#/invoices';
    }
  };

  // Only the paid fields change; the totals stay as issued.
  const setPaid = (paid: Pick<InvoiceDoc, 'paidDate' | 'paidMethod'>) =>
    saveDoc<InvoiceDoc>(invoice._id, (inv) => inv && { ...inv, ...paid });

  return (
    <div className="invoice-container py-6">
      {/* Action Toolbar (Hidden on print) */}
      <div className="no-print mx-auto mb-6 flex max-w-[760px] flex-wrap items-center justify-between gap-3 px-4">
        <div className="flex items-center gap-3">
          <a
            href={`#/job/${invoice.jobId}`}
            className="text-sm text-ink-2 hover:text-ink transition-colors"
          >
            ← Back to job
          </a>
          <span className="text-rule">|</span>
          <a
            href="#/invoices"
            className="text-sm text-ink-2 hover:text-ink transition-colors"
          >
            All invoices
          </a>
        </div>

        <div className="flex items-center gap-3">
          <button
            type="button"
            onClick={handleDelete}
            className="rounded border border-red-500/50 px-3 py-1.5 text-xs font-semibold text-red-400 hover:bg-red-950/20 transition-colors"
          >
            Delete invoice
          </button>
          <button
            type="button"
            onClick={() => window.print()}
            className="flex min-h-[38px] items-center justify-center rounded bg-mark px-4 py-1.5 text-xs font-bold text-on-mark hover:opacity-90 transition-opacity"
          >
            Print / Save as PDF
          </button>
        </div>
      </div>

      <div className="no-print mx-auto mb-6 flex max-w-[760px] flex-wrap items-center gap-3 px-4 text-sm">
        {invoice.paidDate ? (
          <>
            <span className="font-semibold text-ink-2">
              Paid {invoice.paidDate}{invoice.paidMethod && ` · ${invoice.paidMethod}`}
            </span>
            <button
              type="button"
              onClick={() => setPaid({ paidDate: undefined, paidMethod: undefined })}
              className="rounded border border-rule px-3 py-1.5 text-xs font-semibold text-ink-2 hover:border-ink-2"
            >
              Mark unpaid
            </button>
          </>
        ) : (
          <>
            <span className="font-semibold text-mark">Unpaid</span>
            <label className="sr-only" htmlFor="paid-date">Paid date</label>
            <input
              id="paid-date"
              type="date"
              value={paidDate}
              onChange={(e) => setPaidDate(e.target.value)}
              className="rounded border border-rule bg-paper px-2 py-1 text-xs text-ink"
            />
            <label className="sr-only" htmlFor="paid-method">Paid by</label>
            <input
              id="paid-method"
              type="text"
              placeholder="Check #1042, Cash, Zelle"
              value={paidMethod}
              onChange={(e) => setPaidMethod(e.target.value)}
              className="rounded border border-rule bg-paper px-2 py-1 text-xs text-ink placeholder:text-ink-2/60"
            />
            <button
              type="button"
              disabled={!paidDate}
              onClick={() => setPaid({ paidDate, paidMethod: paidMethod.trim() || undefined })}
              className="rounded border border-rule px-3 py-1.5 text-xs font-semibold text-ink-2 hover:border-ink-2 disabled:opacity-50"
            >
              Mark paid
            </button>
          </>
        )}
      </div>
      {sharesNumber && (
        <Warning>
          <span>Another invoice also has number {invoice.number}. If you haven't sent this one, give it a new number.</span>
          <button
            type="button"
            onClick={renumber}
            className="rounded border border-red-500/50 px-3 py-1.5 text-xs font-semibold hover:bg-red-950/20"
          >
            Renumber
          </button>
        </Warning>
      )}
      {invoiceProblems(invoice, invoices, entries).map((problem, i) => <Warning key={i}>{problem}</Warning>)}

      {/* Invoice Sheet */}
      <div className="invoice-sheet">
        <header className="masthead">
          <div className="eyebrow">Invoice &nbsp;·&nbsp; {invoice.number}</div>
          <h1>{invoice.jobName}</h1>
          <p className="subtitle">{invoice.summary}</p>
          <dl className="facts">
            <div className="fact">
              <dt>Billed to</dt>
              <dd>
                {invoice.customer}
                {invoice.address && <><br />{invoice.address}</>}
              </dd>
            </div>
            <div className="fact">
              <dt>From</dt>
              <dd>{invoice.businessName}</dd>
            </div>
            <div className="fact">
              <dt>Invoice date</dt>
              <dd className="num">{invoice.date}</dd>
            </div>
            <div className="fact">
              <dt>Work completed</dt>
              <dd className="num">{invoice.completedDate}</dd>
            </div>
          </dl>
        </header>

        <SheetItemSections items={invoice.items} totals={invoice.totals} />

        {/* Section Labor (omit 0-hour rows) */}
        <section className="group">
          <div className="group-head">
            <h2>Labor</h2>
          </div>
          <div className="hours">
            <table>
              <caption>Labor, {hoursLabel(invoice.totals.laborHours)}</caption>
              <thead>
                <tr>
                  <th>Task</th>
                  <th>Date</th>
                  <th className="hrs">Hours</th>
                </tr>
              </thead>
              <tbody>
                {laborRows.length === 0 ? (
                  <tr>
                    <td colSpan={3} className="text-ink-soft italic">
                      No billed labor hours.
                    </td>
                  </tr>
                ) : (
                  laborRows.map((row, idx) => (
                    <tr key={idx}>
                      <td>{row.task || 'Labor'}</td>
                      <td className="num">{row.date}</td>
                      <td className="hrs num">{row.hours}</td>
                    </tr>
                  ))
                )}
              </tbody>
              <tfoot>
                <tr>
                  <td colSpan={2}>
                    {hoursLabel(invoice.totals.laborHours)} @ {formatMoney(invoice.rateCents)}
                  </td>
                  <td className="hrs num">{formatMoney(invoice.totals.laborCents)}</td>
                </tr>
              </tfoot>
            </table>
          </div>
          <div className="subtotal">
            <span>Labor subtotal</span>
            <span className="num">{formatMoney(invoice.totals.laborCents)}</span>
          </div>
        </section>

        <SheetTotals totals={invoice.totals} taxLabel={invoice.taxLabel} taxRate={invoice.taxRate} dueLabel="Amount due" />

        {/* Notes (if any) */}
        {invoice.notes && (
          <section>
            <div className="group-head" style={{ marginBottom: '12px' }}>
              <h2>Notes</h2>
            </div>
            <p style={{ whiteSpace: 'pre-line', color: 'var(--ink-soft)' }}>
              {invoice.notes}
            </p>
          </section>
        )}

        {/* Payment Terms & Footer */}
        <section className="terms">
          <p>
            <b>Payment due</b> {invoice.paymentTerms.replace(/^payment due[\s:]*/i, '')}
          </p>
          <p>
            <b>Thank you.</b> Questions about anything on this invoice or the system are welcome at any time.
          </p>
        </section>
      </div>
    </div>
  );
}
