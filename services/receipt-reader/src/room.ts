import Anthropic from '@anthropic-ai/sdk';
import { betaZodOutputFormat } from '@anthropic-ai/sdk/helpers/beta/zod';
import * as z from 'zod/v4';

export const QuestionsSchema = z.object({
  questions: z.array(z.object({
    id: z.string(),
    question: z.string(),
    why: z.string(),
    choices: z.array(z.string()).min(2).max(4),
    allowOther: z.boolean(),
  })).min(3).max(5),
});

const LightingFixtureSchema = z.union([
  z.object({ catalogId: z.string(), x: z.number(), y: z.number(), note: z.string() }),
  z.object({ name: z.string(), x: z.number(), y: z.number(), note: z.string() }),
]);

export const DesignSchema = z.object({
  concept: z.string(),
  zones: z.array(z.object({ name: z.string(), purpose: z.string() })),
  placements: z.array(z.object({
    catalogId: z.string(),
    x: z.number(),
    y: z.number(),
    rotation: z.union([z.literal(0), z.literal(90), z.literal(180), z.literal(270)]),
    w: z.number(),
    d: z.number(),
    note: z.string(),
  })),
  elevations: z.array(z.object({ wall: z.number().int(), svg: z.string() })),
  lighting: z.object({
    fixtures: z.array(LightingFixtureSchema),
    scenes: z.array(z.object({ name: z.string(), settings: z.string() })),
  }),
  electrical: z.array(z.string()),
  finishes: z.array(z.object({ area: z.string(), material: z.string(), color: z.string(), note: z.string() })),
  parts: z.array(z.object({ item: z.string(), qty: z.number(), unit: z.string(), note: z.string() })),
  labor: z.array(z.object({ task: z.string(), hours: z.number() })),
  openQuestions: z.array(z.string()),
});

export type RoomQuestions = z.infer<typeof QuestionsSchema>;
export type RoomDesign = z.infer<typeof DesignSchema>;

export const CatalogEntrySchema = z.object({
  id: z.string().max(100),
  name: z.string().max(200),
  category: z.string().max(50),
  w: z.number(),
  d: z.number(),
  h: z.number(),
});

export const RoomRequestSchema = z.object({
  catalog: z.array(CatalogEntrySchema).min(1).max(200),
  room: z.record(z.string(), z.unknown()),
  photos: z.array(z.object({
    type: z.enum(['image/jpeg', 'image/png', 'image/webp', 'image/gif']),
    data: z.string(),
    tag: z.enum(['design', 'furniture', 'color', 'material', 'other']),
    note: z.string(),
    referenceOnly: z.boolean(),
  })).max(20),
});

export type RoomRequest = z.infer<typeof RoomRequestSchema>;

export const QUESTIONS_PROMPT = `You are helping a contractor design this room interactively. Ask the next most decision-relevant questions given the room, requirements, previous decisions and photos.

Rules:
- Return 3 to 5 questions.
- Give each question 2 to 4 concrete choices and say briefly why the decision matters.
- Never ask what the room document already answers.
- Photos marked referenceOnly show the client's taste, not the plan.`;

export const DESIGN_PROMPT = `Write the contractor's full design for this room.

Rules:
- Every dimension must come from the room document. Put anything unknown in openQuestions; never guess a dimension.
- Keep the proposed plan's walls exactly as documented.
- Every placements[].catalogId MUST be one of the ids in the item catalog below. Anything that is not in the catalog goes in openQuestions or parts instead of placements.
- Flooring items (category flooring) are not placements; describe flooring in finishes and parts.
- Placement x and y coordinates and w and d dimensions are inches in the same coordinate system as RoomDoc.proposed.
- x and y are the top-left corner of the item's footprint, not its centre. w and d are the footprint after rotation: at rotation 90 or 270 give the catalog depth as w and the catalog width as d.
- An item's front faces -x at rotation 0, -y at 90, +x at 180 and +y at 270 (y grows downward); keep its front clearance open.
- SVG elevations must be simple line drawings with feet-inch labels. Each root <svg> must declare xmlns="http://www.w3.org/2000/svg". Do not include scripts or external references.`;

export class RoomClaudeError extends Error {
  readonly status = 422;
}

function content(request: RoomRequest, prompt: string): Anthropic.Beta.BetaContentBlockParam[] {
  const photos = request.photos.map((photo): Anthropic.Beta.BetaContentBlockParam => ({
    type: 'image',
    source: { type: 'base64', media_type: photo.type, data: photo.data },
  }));
  const photoNotes = request.photos.map(({ tag, note, referenceOnly }, index) => ({ index, tag, note, referenceOnly }));
  const room = { ...request.room };
  delete room._attachments;
  return [...photos, {
    type: 'text',
    text: `${prompt}\n\nRoom document:\n${JSON.stringify(room)}\n\nItem catalog (id, name, category, w, d, h in inches):\n${JSON.stringify(request.catalog)}\n\nPhoto metadata, in image order:\n${JSON.stringify(photoNotes)}`,
  }];
}

function logMessage(msg: { model: string; stop_reason: string | null; usage: { input_tokens?: number; output_tokens?: number } }): void {
  console.log(`claude: ${msg.model} stop=${msg.stop_reason} in=${msg.usage.input_tokens ?? 0} out=${msg.usage.output_tokens ?? 0}`);
}

function checkStop(msg: { stop_reason: string | null }, task: string): void {
  if (msg.stop_reason === 'refusal') throw new RoomClaudeError(`Claude declined to ${task}.`);
  if (msg.stop_reason === 'max_tokens') throw new RoomClaudeError(`Claude ran out of room while trying to ${task}.`);
}

export async function askRoomQuestions(client: Anthropic, request: RoomRequest): Promise<RoomQuestions> {
  const msg = await client.beta.messages.parse({
    model: 'claude-opus-5-5',
    max_tokens: 16000,
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default',
    output_config: { format: betaZodOutputFormat(QuestionsSchema), effort: 'medium' },
    messages: [{ role: 'user', content: content(request, QUESTIONS_PROMPT) }],
  });
  logMessage(msg);
  checkStop(msg, 'choose the next room-design questions');
  if (!msg.parsed_output) throw new RoomClaudeError('Claude could not produce room-design questions.');
  return QuestionsSchema.parse(msg.parsed_output);
}

export async function generateRoomDesign(client: Anthropic, request: RoomRequest): Promise<{ model: string; design: RoomDesign }> {
  const stream = client.beta.messages.stream({
    model: 'claude-fable-5-2',
    max_tokens: 64000,
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default',
    output_config: { format: betaZodOutputFormat(DesignSchema), effort: 'high' },
    messages: [{ role: 'user', content: content(request, DESIGN_PROMPT) }],
  });
  const msg = await stream.finalMessage();
  logMessage(msg);
  checkStop(msg, 'generate the room design');
  if (msg.parsed_output) return { model: msg.model, design: DesignSchema.parse(msg.parsed_output) };
  const text = msg.content.find((block) => block.type === 'text')?.text;
  if (text) {
    try {
      return { model: msg.model, design: DesignSchema.parse(JSON.parse(text)) };
    } catch {
      // The same no-output message below covers malformed fallback text.
    }
  }
  throw new RoomClaudeError('Claude could not produce a room design.');
}
