export const designFixture = {
  concept: 'A work-first bar office with concealed storage.',
  zones: [{ name: 'Work', purpose: 'Seats six people for meetings.' }],
  placements: [
    { catalogId: 'counter-table-72', x: 36, y: 72, rotation: 90, w: 36, d: 72, note: 'Centered in the work zone.' },
  ],
  elevations: [{ wall: 0, svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 144 96"><text x="10" y="20">12' 0"</text></svg>` }],
  lighting: {
    fixtures: [{ name: 'Existing can light', x: 48, y: 48, note: 'Keep.' }],
    scenes: [{ name: 'work', settings: 'All cans at 100%.' }],
  },
  electrical: ['Keep the existing north-wall outlet.'],
  finishes: [{ area: 'North wall', material: 'Paint', color: 'Warm white', note: 'Match the sample.' }],
  parts: [{ item: 'Paint', qty: 2, unit: 'gal', note: 'Confirm after measuring wall area.' }],
  labor: [{ task: 'Paint walls', hours: 8 }],
  openQuestions: ['Confirm the paint sample in daylight.'],
};
