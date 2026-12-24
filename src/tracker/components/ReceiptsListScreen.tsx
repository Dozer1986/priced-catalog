import type { ListsDoc, ReceiptDoc } from '../types';
import { formatMoney, getLocalDateString } from '../billing';
import { linesTotalCents, needsProject } from '../receipt';

interface ReceiptsListScreenProps {
  receipts: ReceiptDoc[];
  lists?: ListsDoc;
}

/** Where a receipt is on its way to the ledger; a line without a usable project keeps it out until it is fixed. */
function LedgerStatus({ receipt, lists }: { receipt: ReceiptDoc; lists?: ListsDoc }) {
  if (receipt.importedAt) return <span className="text-xs text-mark">In ledger</span>;
  const missing = receipt.lines.filter((l) => needsProject(l, lists?.projects)).length;
  if (missing > 0) {
    return <span className="text-xs font-semibold text-red-500">{missing} {missing === 1 ? 'line needs' : 'lines need'} a project</span>;
  }
  const saved = getLocalDateString(new Date(receipt.createdAt));
  return <span className="text-xs text-ink-2">Waiting for ledger{saved < getLocalDateString() && ` since ${saved}`}</span>;
}

export function ReceiptsListScreen({ receipts, lists }: ReceiptsListScreenProps) {
  const sorted = [...receipts].sort((a, b) => b.date.localeCompare(a.date) || b.createdAt.localeCompare(a.createdAt));

  return (
    <div className="mx-auto max-w-4xl px-4 py-6">
      <div className="mb-6 flex items-center justify-between">
        <h1 className="text-2xl font-bold tracking-tight text-ink">Receipts</h1>
        <a
          href="#/receipt/new"
          className="flex min-h-[44px] items-center justify-center rounded bg-mark px-4 py-2 text-sm font-semibold text-on-mark hover:opacity-90 transition-opacity"
        >
          + New receipt
        </a>
      </div>

      {sorted.length === 0 ? (
        <div className="rounded border border-dashed border-rule p-8 text-center text-ink-2">
          <p>No receipts yet.</p>
          <p className="mt-1 text-xs text-ink-2/80">Tap &quot;New receipt&quot; and take a photo of a store receipt.</p>
        </div>
      ) : (
        <div className="space-y-3">
          {sorted.map((r) => (
            <a
              key={r._id}
              href={`#/receipt/${r._id}`}
              className="flex items-center justify-between gap-3 rounded border border-rule bg-field p-4 hover:border-ink-2"
            >
              <div className="min-w-0">
                <span className="fig text-xs text-ink-2">{r.date}</span>
                <span className="block truncate font-bold text-ink">{r.vendor || 'Unknown store'}</span>
                <span className="block truncate text-xs text-ink-2">
                  {[r.storeCity, r.storeState].filter(Boolean).join(', ')} · {r.lines.length} lines
                </span>
              </div>
              <div className="text-right">
                <span className="fig block font-bold text-ink">{formatMoney(r.totalCents ?? linesTotalCents(r.lines))}</span>
                <LedgerStatus receipt={r} lists={lists} />
              </div>
            </a>
          ))}
        </div>
      )}
    </div>
  );
}
