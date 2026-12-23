import { SONNET } from '../mock-vendors/anthropic.ts';

export type JobOptions = {
  unitId?: string;
  source: string;
  context?: string[];
  model?: string;
  effort?: string;
  target?: string;
  script?: string;
  glossary?: { term: string }[];
  glossaryVersion?: number;
};

/** One translation job in the worker's shape; context sentences are given as earlier sources with their translations. */
export function jobFor(o: JobOptions): Record<string, unknown> {
  return {
    lane: 'speak', unitId: o.unitId ?? 'unit-1', model: o.model ?? SONNET, effort: o.effort ?? 'high',
    target: { bcp47: o.target ?? 'en', script: o.script ?? 'Latn', region: null },
    source_text: o.source, source_language: null,
    context: (o.context ?? []).map((sentence) => ({ source: sentence, translation: sentence })),
    glossary: o.glossary ?? [], glossary_version: o.glossaryVersion ?? 1,
  };
}
