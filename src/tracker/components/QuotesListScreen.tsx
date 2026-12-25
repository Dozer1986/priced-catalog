import type { QuoteDoc } from '../types';
import { formatMoney, quoteTotals } from '../billing';

export function QuotesListScreen({ quotes }: { quotes: QuoteDoc[] }) {
  const sorted = [...quotes].sort((a, b) => b.date.localeCompare(a.date) || b.number.localeCompare(a.number));

  return (
    <div className="mx-auto max-w-4xl px-4 py-6">
      <div className="mb-6 flex items-center justify-between">
        <h1 className="text-2xl font-bold tracking-tight text-ink">Quotes</h1>
        <a href="#/" className="rounded border border-rule px-3 py-1.5 text-xs text-ink-2 hover:text-ink">
          View jobs
        </a>
      </div>

      {sorted.length === 0 ? (
        <div className="rounded border border-dashed border-rule p-8 text-center text-ink-2">
          <p>No quotes yet.</p>
          <p className="mt-1 text-xs text-ink-2/80">Open a job and tap &quot;New quote&quot;.</p>
        </div>
      ) : (
        <div className="overflow-x-auto rounded border border-rule bg-field">
          <table className="w-full text-left text-sm max-sm:block">
            <thead className="border-b border-rule bg-paper text-xs uppercase tracking-wider text-ink-2 max-sm:hidden">
              <tr>
                <th className="px-4 py-3">Number</th>
                <th className="px-4 py-3">Customer</th>
                <th className="px-4 py-3">Date</th>
                <th className="px-4 py-3">Status</th>
                <th className="px-4 py-3 text-right">Estimated Total</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-rule max-sm:block">
              {sorted.map((q) => (
                <tr key={q._id} className="[transform:translate(0)] hover:bg-paper/40 transition-colors max-sm:grid max-sm:grid-cols-[minmax(0,1fr)_auto] max-sm:gap-x-3 max-sm:gap-y-1 max-sm:px-4 max-sm:py-3 max-sm:[&>td]:p-0">
                  <td className="px-4 py-3 whitespace-nowrap font-semibold text-mark">
                    <a href={`#/quote/${q._id}`} className="hover:underline after:absolute after:inset-0">
                      {q.number}
                    </a>
                  </td>
                  <td className="px-4 py-3 text-ink max-sm:order-first">
                    <span className="font-medium">{q.customer}</span>
                    <span className="block text-xs text-ink-2 truncate max-w-xs">{q.jobName}</span>
                  </td>
                  <td className="fig px-4 py-3 whitespace-nowrap text-xs text-ink-2 max-sm:text-right">{q.date}</td>
                  <td className="px-4 py-3 text-xs capitalize text-ink-2">{q.status}</td>
                  <td className="fig px-4 py-3 whitespace-nowrap text-right font-bold text-ink max-sm:order-first">
                    {formatMoney(quoteTotals(q).dueCents)}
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
