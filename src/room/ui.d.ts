import type { JobDoc, QuoteDoc, RoomDesignResult, RoomDoc, RoomQuestion } from '../tracker/types';

export interface RoomStore {
  save(id: string, change: (current: RoomDoc | undefined) => RoomDoc | undefined): Promise<void>;
  remove(id: string): Promise<void>;
  getAttachment(id: string, name: string): Promise<Blob>;
  askQuestions(room: RoomDoc): Promise<RoomQuestion[]>;
  generateDesign(room: RoomDoc): Promise<{ model: string; design: RoomDesignResult }>;
  makeQuote(room: RoomDoc): Promise<QuoteDoc>;
  onSyncStatus(listener: (status: string) => void): void;
  refresh(): void;
}

export function start(store: RoomStore): void;
export function update(rooms: RoomDoc[], jobs: JobDoc[], quotes?: QuoteDoc[]): void;
