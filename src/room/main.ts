import { db, mergeConflictRows, removeDoc, saveDoc, subscribeSyncStatus } from '../tracker/db';
import type { JobDoc, RoomDoc } from '../tracker/types';
import { alertUnhandled } from '../tracker/unhandled';
import { requestRoomDesign, requestRoomQuestions } from '../tracker/reader';
import { buildRoomRequest } from './claude';
import { start, update } from './ui.js';

if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  navigator.serviceWorker
    .register(`${import.meta.env.BASE_URL}tracker-sw.js`, { scope: `${import.meta.env.BASE_URL}room-design.html` })
    .catch((err) => console.error('ServiceWorker registration failed: ', err));
}

window.addEventListener('unhandledrejection', alertUnhandled);

async function reload() {
  const [rooms, jobs] = await Promise.all(
    ['room:', 'job:'].map((prefix) =>
      db.allDocs({ include_docs: true, conflicts: true, startkey: prefix, endkey: `${prefix}￰` }),
    ),
  );
  mergeConflictRows([...rooms!.rows, ...jobs!.rows]);
  update(
    rooms!.rows.map((row) => row.doc as unknown as RoomDoc),
    jobs!.rows.map((row) => row.doc as unknown as JobDoc),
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
  onSyncStatus: subscribeSyncStatus,
  refresh: reload,
});
db.changes({ since: 'now', live: true }).on('change', reload);
reload();
