import { afterEach, describe, expect, it, vi } from 'vitest';
import { getStoredSyncCredentials } from './db';
import { readerFetch, readerUrl, requestRoomDesign, requestRoomQuestions } from './reader';

vi.mock('./db', () => ({ getStoredSyncCredentials: vi.fn() }));

const payload = {
  catalog: [],
  room: {
    _id: 'room:sample' as const,
    type: 'room' as const,
    jobId: '',
    name: 'Basement office',
    site: 'Sample home',
    date: '2026-12-02',
    existing: { walls: [], openings: [], ceiling: { kind: 'drywall' as const, height: 96 }, floorKind: 'carpet', points: [] },
    proposed: null,
    inspiration: [],
    requirements: [],
    decisions: [],
    design: null,
    createdAt: '2026-12-02T12:00:00Z',
  },
  photos: [],
};

afterEach(() => vi.unstubAllGlobals());

describe('room reader client', () => {
  it('uses the reader host and the requested room endpoint', () => {
    expect(readerUrl('https://kamo.example:5984/kamotec-time', '/room/questions')).toBe('https://kamo.example:8446/room/questions');
    expect(readerUrl('https://kamo.example:5984/kamotec-time', '/jobs', 8470)).toBe('https://kamo.example:8470/jobs');
  });

  it('passes custom port and HTTP method through readerFetch', async () => {
    vi.mocked(getStoredSyncCredentials).mockReturnValue({ url: 'https://kamo.example:5984/db', username: 'kamotec', password: 'secret' });
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    await readerFetch('/jobs/job-1', undefined, undefined, 'Room Studio', 8470, 'GET');

    expect(fetchMock).toHaveBeenCalledWith('https://kamo.example:8470/jobs/job-1', {
      method: 'GET',
      headers: { Authorization: `Basic ${btoa('kamotec:secret')}` },
    });
  });

  it('uses the sync login for questions and returns the question list', async () => {
    vi.mocked(getStoredSyncCredentials).mockReturnValue({ url: 'https://kamo.example:5984/db', username: 'kamotec', password: 'secret' });
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ questions: [{ id: 'q', question: 'Which?', why: 'Layout', choices: ['A', 'B'], allowOther: true }] }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    const questions = await requestRoomQuestions(payload);

    expect(questions).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledWith('https://kamo.example:8446/room/questions', expect.objectContaining({
      method: 'POST',
      headers: { Authorization: `Basic ${btoa('kamotec:secret')}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }));
  });

  it('returns the model and design from the streaming design endpoint', async () => {
    vi.mocked(getStoredSyncCredentials).mockReturnValue({ url: 'https://kamo.example:5984/db', username: 'kamotec', password: 'secret' });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ model: 'claude-fable-5-2', design: { concept: 'Work first' } }), { status: 200 })));

    await expect(requestRoomDesign(payload)).resolves.toEqual({ model: 'claude-fable-5-2', design: { concept: 'Work first' } });
  });
});
