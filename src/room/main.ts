import { DEFAULT_SETTINGS, db, mergeConflictRows, removeDoc, saveDoc, subscribeSyncStatus } from '../tracker/db';
import type { JobDoc, QuoteDoc, RoomDoc, SettingsDoc } from '../tracker/types';
import { getLocalDateString, nextQuoteNumber } from '../tracker/billing';
import { alertUnhandled } from '../tracker/unhandled';
import { requestRoomDesign, requestRoomQuestions } from '../tracker/reader';
import { buildRoomRequest } from './claude';
import { designToQuote } from './quote';
import { start, update } from './ui.js';

if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  navigator.serviceWorker
    .register(`${import.meta.env.BASE_URL}tracker-sw.js`, { scope: `${import.meta.env.BASE_URL}room-design.html` })
    .catch((err) => console.error('ServiceWorker registration failed: ', err));
}

window.addEventListener('unhandledrejection', alertUnhandled);

async function getOptionalDoc<T>(id: string): Promise<T | undefined> {
  try {
    return (await db.get(id)) as unknown as T;
  } catch (err: unknown) {
    if ((err as { status?: number }).status === 404) return undefined;
    throw err;
  }
}

async function reload() {
  const [rooms, jobs, quotes, settings] = await Promise.all(
    [
      { startkey: 'room:', endkey: 'room:\ufff0' },
      { startkey: 'job:', endkey: 'job:\ufff0' },
      { startkey: 'quote:', endkey: 'quote:\ufff0' },
      { startkey: 'settings', endkey: 'settings' },
    ].map((range) => db.allDocs({ include_docs: true, conflicts: true, ...range })),
  );
  mergeConflictRows([...rooms!.rows, ...jobs!.rows, ...quotes!.rows, ...settings!.rows]);
  update(
    rooms!.rows.map((row) => row.doc as unknown as RoomDoc),
    jobs!.rows.map((row) => row.doc as unknown as JobDoc),
    quotes!.rows.map((row) => row.doc as unknown as QuoteDoc),
  );
}

start({
  save: (id, change) => saveDoc<RoomDoc>(id, change),
  remove: removeDoc,
  getAttachment: async (id, name) => (await db.getAttachment(id, name)) as Blob,
  askQuestions: async (room) => requestRoomQuestions(await buildRoomRequest(
    room,
    async (name) => (await db.getAttachment(room._id, name)) as Blob,
  )),
  generateDesign: async (room) => requestRoomDesign(await buildRoomRequest(
    room,
    async (name) => (await db.getAttachment(room._id, name)) as Blob,
  )),
  makeQuote: async (room) => {
    if (!room.design) throw new Error('Generate a design before making a quote.');
    if (!room.jobId) throw new Error('Link a KAMO Services job to this room before making a quote.');
    const [job, settingsDoc, quotesRes] = await Promise.all([
      getOptionalDoc<JobDoc>(room.jobId),
      getOptionalDoc<SettingsDoc>('settings'),
      db.allDocs({ include_docs: true, startkey: 'quote:', endkey: 'quote:\ufff0' }),
    ]);
    const today = getLocalDateString();
    const existingNumbers = quotesRes.rows
      .map((row) => (row.doc as unknown as QuoteDoc | undefined)?.number)
      .filter((num): num is string => Boolean(num));
    const quote = designToQuote(
      room,
      room.design,
      job,
      settingsDoc ?? DEFAULT_SETTINGS,
      nextQuoteNumber(existingNumbers, today),
      today,
    );
    await saveDoc<QuoteDoc>(quote._id, () => quote);
    return quote;
  },
  onSyncStatus: subscribeSyncStatus,
  refresh: reload,
});
db.changes({ since: 'now', live: true }).on('change', reload);
reload();
