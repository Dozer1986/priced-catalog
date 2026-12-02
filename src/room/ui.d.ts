import type { JobDoc, RoomDoc } from '../tracker/types';

export interface RoomStore {
  save(id: string, change: (current: RoomDoc | undefined) => RoomDoc | undefined): Promise<void>;
  remove(id: string): Promise<void>;
  getAttachment(id: string, name: string): Promise<Blob>;
  onSyncStatus(listener: (status: string) => void): void;
  refresh(): void;
}

export function start(store: RoomStore): void;
export function update(rooms: RoomDoc[], jobs: JobDoc[]): void;
