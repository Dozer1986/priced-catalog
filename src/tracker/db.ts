import PouchDB from 'pouchdb-browser';
import { useEffect, useState, useCallback } from 'react';
import type {
  TrackerDoc,
  SettingsDoc,
  JobDoc,
  EntryDoc,
  InvoiceDoc,
  QuoteDoc,
  ReceiptDoc,
  ListsDoc,
  RatesDoc,
  SyncCredentials,
} from './types';
import { getLocalDateString } from './billing';
import { mergeEdits, sameData } from './merge';

export const db = new PouchDB<TrackerDoc>('kamotec-time');

export const DEFAULT_SETTINGS: SettingsDoc = {
  _id: 'settings',
  type: 'settings',
  businessName: 'KAMOTec',
  defaultRate: 100,
  taxRate: 0.07,
  taxLabel: 'Indiana sales tax',
  paymentTerms: 'Payment due on receipt. Cash, check, Venmo or Zelle.',
};

const SYNC_STORAGE_KEY = 'kamotec_sync_creds';

export function getStoredSyncCredentials(): SyncCredentials | null {
  try {
    const raw = localStorage.getItem(SYNC_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed.url === 'string' && typeof parsed.username === 'string' && typeof parsed.password === 'string') {
      return parsed;
    }
  } catch {
    // ignore json parse error
  }
  return null;
}

export function saveStoredSyncCredentials(creds: SyncCredentials): void {
  localStorage.setItem(SYNC_STORAGE_KEY, JSON.stringify(creds));
  restartSync();
}

export function clearStoredSyncCredentials(): void {
  localStorage.removeItem(SYNC_STORAGE_KEY);
  restartSync();
}

let activeSync: PouchDB.Replication.Sync<TrackerDoc> | null = null;
let currentSyncStatus: string = getStoredSyncCredentials() ? 'Syncing…' : 'Sync not set up';
const syncListeners = new Set<(status: string) => void>();

function setSyncStatus(status: string) {
  currentSyncStatus = status;
  for (const listener of syncListeners) {
    listener(status);
  }
}

export function subscribeSyncStatus(listener: (status: string) => void): () => void {
  syncListeners.add(listener);
  listener(currentSyncStatus);
  return () => {
    syncListeners.delete(listener);
  };
}

const COMPACTED_KEY = 'kamotec-compacted-at';

/**
 * Once a day, frees the space old revisions hold (the importer removes a receipt's photo once it is filed).
 * Only with no conflict pending: compaction drops the base versions mergeEdits needs to merge one.
 */
async function compactWhenClean(): Promise<void> {
  if (Date.now() - Number(localStorage.getItem(COMPACTED_KEY) ?? 0) < 86_400_000) return;
  const { rows } = await db.allDocs({ conflicts: true, include_docs: true });
  if (rows.some((r) => r.doc?._conflicts?.length)) return;
  localStorage.setItem(COMPACTED_KEY, String(Date.now()));
  await db.compact();
}

export function restartSync(): void {
  if (activeSync) {
    activeSync.cancel();
    activeSync = null;
  }

  const creds = getStoredSyncCredentials();
  if (!creds || !creds.url.trim() || !creds.username.trim()) {
    setSyncStatus('Sync not set up');
    return;
  }

  setSyncStatus('Syncing…');

  try {
    const remote = new PouchDB<TrackerDoc>(creds.url, {
      auth: { username: creds.username, password: creds.password },
    });

    const sync = db.sync(remote, { live: true, retry: true });
    activeSync = sync;

    // Sync's own 'paused' event drops the error, so keep the pull side's to tell offline from
    // idle. Registered before sync.on('paused') so it runs first.
    let pullError: unknown = null;
    (sync as unknown as { pull: PouchDB.Replication.Replication<TrackerDoc> }).pull.on(
      'paused',
      (err) => {
        pullError = err;
      },
    );

    sync.on('active', () => {
      setSyncStatus('Syncing…');
    });

    sync.on('paused', () => {
      if (pullError) {
        setSyncStatus('Offline — saved on this device');
      } else {
        const timeStr = new Date().toLocaleTimeString('en-US', {
          hour: 'numeric',
          minute: '2-digit',
        });
        setSyncStatus(`Synced ${timeStr}`);
        compactWhenClean().catch((err) => console.warn('compaction failed', err));
      }
    });

    sync.on('denied', (err: { status?: number; message?: string }) => {
      if (err?.status === 401) {
        setSyncStatus('Sync error: login is wrong');
      } else {
        setSyncStatus(`Sync error: ${err?.message || 'access denied'}`);
      }
    });

    sync.on('error', (err: { status?: number; message?: string }) => {
      if (err?.status === 401) {
        setSyncStatus('Sync error: login is wrong');
      } else {
        setSyncStatus(`Sync error: ${err?.message || 'connection failed'}`);
      }
    });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    setSyncStatus(`Sync error: ${msg}`);
  }
}

// Start sync if credentials exist on initial load
if (typeof window !== 'undefined' && getStoredSyncCredentials()) {
  restartSync();
}

// A phone app sits in the background for hours; sync as soon as it is opened again instead of
// waiting out PouchDB's retry back-off, which grows to 10 minutes.
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && getStoredSyncCredentials()) restartSync();
});

/**
 * Writes `change(current)`. On a conflict (409: sync or another tap saved first) it reads the
 * doc again and re-applies `change`, so a save never overwrites a newer edit.
 * `change` returns undefined to skip the write (the doc is gone, or nothing to do).
 */
export async function saveDoc<T extends TrackerDoc>(
  id: string,
  change: (current: T | undefined) => T | undefined,
): Promise<void> {
  for (;;) {
    const current = await db.get(id).then(
      (doc) => doc as T,
      (err: { status?: number }) => {
        if (err.status === 404) return undefined;
        throw err;
      },
    );
    const next = change(current);
    if (!next) return;
    try {
      await db.put({ ...next, _rev: current?._rev, updatedAt: new Date().toISOString() } as TrackerDoc);
      return;
    } catch (err: unknown) {
      if ((err as { status?: number }).status !== 409) throw err;
    }
  }
}

/** Revision ids in a doc's history, newest first (the doc was read with `revs: true`). */
function revHistory(doc: { _revisions?: { start: number; ids: string[] } }): string[] {
  const { start, ids } = doc._revisions ?? { start: 0, ids: [] };
  return ids.map((hash, i) => `${start - i}-${hash}`);
}

/** How long a conflict waits for the device that still holds the version both edits started from. */
const WAIT_FOR_BASE = 30 * 86_400_000;

/**
 * Two devices that edit one doc while offline leave a conflict once they sync, and CouchDB shows
 * only one side. This folds the other sides into it (see mergeEdits) and deletes them.
 */
async function mergeConflicts(id: string): Promise<void> {
  // Attachment bodies are needed here: a stub from a losing revision cannot be saved onto the winner.
  const winner = await db.get(id, { conflicts: true, revs: true, attachments: true, binary: true });
  const losers = winner._conflicts ?? [];
  const history = new Set(revHistory(winner));
  let merged: TrackerDoc = winner;
  for (const rev of losers) {
    const loser = await db.get(id, { rev, revs: true, attachments: true, binary: true });
    const baseRev = revHistory(loser).find((r) => history.has(r));
    const base = baseRev
      ? await db.get(id, { rev: baseRev, attachments: true, binary: true }).catch((err: { status?: number }) => {
          if (err.status === 404) return undefined; // body compacted away
          throw err;
        })
      : undefined;
    // Without that version one side's edit would be dropped. The device that was offline still has it, so the merge is
    // left to that one, unless it stays away for good.
    const lastEdit = Math.max(...[winner, loser].map((doc) => Date.parse(doc.updatedAt ?? '') || 0));
    if (baseRev && !base && Date.now() - lastEdit < WAIT_FOR_BASE) return;
    merged = mergeEdits(base, merged, loser);
  }
  // Skip a no-op save: two devices merging at once would otherwise make a new conflict every round
  if (!sameData(merged, winner)) {
    try {
      await db.put({ ...merged, _rev: winner._rev });
    } catch (err: unknown) {
      if ((err as { status?: number }).status === 409) return; // changed meanwhile; that change merges again
      throw err;
    }
  }
  for (const rev of losers) {
    await db.remove(id, rev).catch((err: { status?: number }) => {
      if (err.status !== 404 && err.status !== 409) throw err; // another tab removed it first
    });
  }
}

let merging: Promise<void> = Promise.resolve();

/** Merges every doc in `rows` (read with `conflicts: true`) that has offline edits from another device. */
export function mergeConflictRows(rows: PouchDB.Core.AllDocsResponse<TrackerDoc>['rows']): void {
  for (const row of rows) {
    if (row.doc?._conflicts) {
      // One at a time; the merge's own save brings the next reload.
      merging = merging
        .then(() => mergeConflicts(row.id))
        .catch((err: unknown) => console.error('Merging offline edits failed', err));
    }
  }
}

/**
 * Deletes a document by ID, unless `keep` says the stored version must stay.
 */
export async function removeDoc(id: string, keep?: (doc: TrackerDoc) => boolean): Promise<void> {
  for (;;) {
    try {
      const doc = await db.get(id);
      if (keep?.(doc)) return;
      await db.remove(doc);
      return;
    } catch (err: unknown) {
      const status = (err as { status?: number }).status;
      if (status === 404) return;
      if (status !== 409) throw err;
    }
  }
}

let lastStart: Promise<void> = Promise.resolve();

/**
 * Starts a timer on a job unless one is already running there; stops timers on other jobs.
 * Starts run one at a time and read the database, not React state, so a fast double tap makes one timer.
 */
export function startJobTimer(jobId: string): Promise<void> {
  lastStart = lastStart.catch(() => undefined).then(() => startTimerNow(jobId));
  return lastStart;
}

async function startTimerNow(jobId: string): Promise<void> {
  const { rows } = await db.allDocs({ include_docs: true, startkey: 'entry:', endkey: 'entry:\ufff0' });
  const running = rows.map((r) => r.doc as EntryDoc).filter((e) => e.start && !e.end);
  if (running.some((e) => e.jobId === jobId)) return;
  for (const e of running) await stopEntryTimer(e._id);
  const now = new Date();
  const entry: EntryDoc = {
    _id: `entry:${crypto.randomUUID()}`,
    type: 'entry',
    jobId,
    date: getLocalDateString(now),
    task: '',
    start: now.toISOString(),
  };
  await saveDoc(entry._id, () => entry);
}

/**
 * Stops a running timer. `task` is text typed on the timer card that may not be saved yet.
 */
export async function stopEntryTimer(id: string, task?: string): Promise<void> {
  const end = new Date();
  await saveDoc<EntryDoc>(id, (e) =>
    e?.start && !e.end
      ? {
          ...e,
          task: task ?? e.task,
          end: end.toISOString(),
          minutes: Math.max(0, (end.getTime() - Date.parse(e.start)) / 60000),
        }
      : undefined,
  );
}

/**
 * Hook to consume live database state and sync status.
 */
export function useTrackerData() {
  const [docs, setDocs] = useState<TrackerDoc[] | null>(null); // null until the first load
  const [syncStatus, setStatusState] = useState<string>(currentSyncStatus);

  const reload = useCallback(async () => {
    const res = await db.allDocs({ include_docs: true, conflicts: true });
    const loaded: TrackerDoc[] = [];
    for (const row of res.rows) {
      if (row.doc && 'type' in row.doc) {
        loaded.push(row.doc as unknown as TrackerDoc);
      }
    }
    mergeConflictRows(res.rows);
    setDocs(loaded);
  }, []);

  useEffect(() => {
    reload();
    const changes = db.changes({ since: 'now', live: true }).on('change', () => {
      reload();
    });
    const unsub = subscribeSyncStatus(setStatusState);
    return () => {
      changes.cancel();
      unsub();
    };
  }, [reload]);

  const all = docs ?? [];
  const settingsDoc = (all.find((d) => d._id === 'settings' && d.type === 'settings') as SettingsDoc | undefined) ?? DEFAULT_SETTINGS;
  const jobs = all.filter((d): d is JobDoc => d.type === 'job');
  const entries = all.filter((d): d is EntryDoc => d.type === 'entry');
  const invoices = all.filter((d): d is InvoiceDoc => d.type === 'invoice');
  const quotes = all.filter((d): d is QuoteDoc => d.type === 'quote');
  const receipts = all.filter((d): d is ReceiptDoc => d.type === 'receipt');
  const lists = all.find((d): d is ListsDoc => d._id === 'lists' && d.type === 'lists');
  const rates = all.find((d): d is RatesDoc => d._id === 'rates' && d.type === 'rates');

  return {
    loaded: docs !== null,
    settings: settingsDoc,
    jobs,
    entries,
    invoices,
    quotes,
    receipts,
    lists,
    rates,
    syncStatus,
  };
}
