import type { EntryDoc, InvoiceDoc } from '../types';
import { formatMoney, invoiceProblems, unpaidCents } from '../billing';

interface InvoicesListScreenProps {
  invoices: InvoiceDoc[];
  entries: EntryDoc[];
}

export function InvoicesListScreen({ invoices, entries }: InvoicesListScreenProps) {
  const sortedInvoices = [...invoices].sort((a, b) => {
    return b.date.localeCompare(a.date) || b.number.localeCompare(a.number);
  });
  const unpaidCount = invoices.filter((inv) => !inv.paidDate).length;

  return (
    <div className="mx-auto max-w-4xl px-4 py-6">
      <div className="mb-6 flex items-center justify-between">
        <h1 className="text-2xl font-bold tracking-tight text-ink">Invoices</h1>
        <a
          href="#/"
          className="rounded border border-rule px-3 py-1.5 text-xs text-ink-2 hover:text-ink"
        >
          View jobs
        </a>
      </div>

      {unpaidCount > 0 && (
        <p className="mb-4 text-sm text-ink-2">
          Unpaid: <span className="fig font-bold text-ink">{formatMoney(unpaidCents(invoices))}</span> on {unpaidCount}{' '}
          {unpaidCount === 1 ? 'invoice' : 'invoices'}
        </p>
      )}

      {sortedInvoices.length === 0 ? (
        <div className="rounded border border-dashed border-rule p-8 text-center text-ink-2">
          <p>No invoices created yet.</p>
          <p className="mt-1 text-xs text-ink-2/80">
            Open a job and tap &quot;Create invoice&quot; to generate an invoice from its time entries.
          </p>
        </div>
      ) : (
        <div className="overflow-x-auto rounded border border-rule bg-field">
          <table className="w-full text-left text-sm max-sm:block">
            <thead className="border-b border-rule bg-paper text-xs uppercase tracking-wider text-ink-2 max-sm:hidden">
              <tr>
                <th className="px-4 py-3">Number</th>
                <th className="px-4 py-3">Customer</th>
                <th className="px-4 py-3">Date</th>
                <th className="px-4 py-3 text-right">Amount Due</th>
                <th className="px-4 py-3">Status</th>
                <th className="px-4 py-3 text-right">Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-rule max-sm:block">
              {/* Older Safari ignores position: relative on a table row (WebKit bug 240961), so the row gets a transform to keep the stretched link inside it. */}
              {sortedInvoices.map((inv) => (
                <tr key={inv._id} className="[transform:translate(0)] hover:bg-paper/40 transition-colors max-sm:grid max-sm:grid-cols-[minmax(0,1fr)_auto] max-sm:gap-x-3 max-sm:gap-y-1 max-sm:px-4 max-sm:py-3 max-sm:[&>td]:p-0">
                  <td className="px-4 py-3 whitespace-nowrap font-semibold text-mark">
                    <a href={`#/invoice/${inv._id}`} className="hover:underline after:absolute after:inset-0">
                      {inv.number}
                    </a>
                    {invoiceProblems(inv, invoices, entries).length > 0 && <span className="block text-xs text-red-500">Needs a look</span>}
                  </td>
                  <td className="px-4 py-3 text-ink max-sm:order-first">
                    <span className="font-medium">{inv.customer}</span>
                    <span className="block text-xs text-ink-2 truncate max-w-xs">
                      {inv.jobName}
                    </span>
                  </td>
                  <td className="fig px-4 py-3 whitespace-nowrap text-xs text-ink-2 max-sm:text-right">
                    {inv.date}
                  </td>
                  <td className="fig px-4 py-3 whitespace-nowrap text-right font-bold text-ink max-sm:order-first">
                    {formatMoney(inv.totals.dueCents)}
                  </td>
                  <td className="px-4 py-3 whitespace-nowrap text-xs">
                    {inv.paidDate ? <span className="text-ink-2">Paid</span> : <span className="font-semibold text-mark">Unpaid</span>}
                  </td>
                  <td className="px-4 py-3 whitespace-nowrap text-right text-xs">
                    <a
                      href={`#/invoice/${inv._id}`}
                      className="relative rounded border border-rule bg-paper px-3 py-1.5 font-medium text-ink hover:border-ink-2"
                    >
                      View
                    </a>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
