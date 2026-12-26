import { z } from 'zod';

export const object = z.record(z.string(), z.json());
export type ObjectJson = z.infer<typeof object>;

export const usage = z.object({
  input: z.int().nonnegative(),
  cachedInput: z.int().nonnegative().optional(),
  output: z.int().nonnegative(),
});

export const reply = z.object({
  answer: z.string(),
  session: z.string().min(1).optional(),
  usage: usage.optional(),
  otherTools: z.array(z.string()).optional(),
  clientMcpFailures: z.array(object).optional(),
});
export type Reply = z.infer<typeof reply>;

export const toolMatch = z.strictObject({
  tool: z.string().min(1),
  args: object.optional(),
  results: z.array(object).min(1).optional(),
  dryRun: z.boolean().optional(),
  turn: z.int().positive().optional(),
});

const select = z.string().regex(/^\s*SELECT\b/i);
const judgment = z.strictObject({
  kind: z.literal('judged'),
  name: z.string().min(1),
  question: z.string().trim().min(1),
  source: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('answer'), turn: z.int().positive() }),
    z.strictObject({ kind: z.literal('archive'), sql: select }),
  ]),
  examples: z.array(z.strictObject({ text: z.string(), expected: z.enum(['yes', 'no']) })).min(2)
    .refine(examples => examples.some(e => e.expected === 'yes') && examples.some(e => e.expected === 'no'),
      'Include both a yes and a no example'),
});
export type Judgment = z.infer<typeof judgment>;
export const judgeInput = z.strictObject({
  messages: z.array(z.string()).min(1),
  text: z.string().nullable(),
  question: z.string(),
});
export type JudgeInput = z.infer<typeof judgeInput>;

export const scenario = z.strictObject({
  name: z.string().regex(/^[a-z][a-z0-9-]*$/),
  seed: z.array(z.strictObject({ tool: z.string().min(1), args: object })).default([]),
  messages: z.array(z.string().trim().min(1)).min(1),
  checks: z.array(z.discriminatedUnion('kind', [
    z.strictObject({
      kind: z.literal('sql'),
      name: z.string().min(1),
      sql: select,
      afterTurn: z.int().positive().optional(),
    }),
    z.strictObject({ kind: z.literal('ordered'), name: z.string().min(1), calls: z.array(toolMatch).min(1) }),
    judgment,
  ])).min(1),
});
export type Scenario = z.infer<typeof scenario>;

export const packet = z.object({
  connection: z.string().min(1),
  direction: z.enum(['client', 'server']),
  message: object,
});
export type Packet = z.infer<typeof packet>;
export type Call = {
  turn: number;
  connection: string;
  tool: string;
  args: ObjectJson;
  response: ObjectJson | null;
};

export type Size = { characters: number; approximateTokens: number };
export type Guidance = {
  instructions: string | null;
  toolDescriptions: Record<string, string[]>;
  guideFetches: { turn: number; tool: string; text: string }[];
  instructionsSize: Size;
  descriptionsSize: Size;
  fetchedSize: Size;
  total: Size;
};
