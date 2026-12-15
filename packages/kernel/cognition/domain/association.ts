import { cognitiveTerms, type MemoryUnit } from './memory';

// Frozen on-wire feature order. Only aggregate numbers may leave the knowledge owner.
export const RANK_SCHEMA = 'cognitive-overlap-v1';
export function associationFeatures(query: string, memory: Pick<MemoryUnit, 'canonicalText' | 'concepts'>): number[] {
  const terms = [...cognitiveTerms(query)].slice(0, 96);
  const coverage = (text: string) => {
    const words = cognitiveTerms(text);
    const matches = terms.filter((term) => words.has(term));
    return [
      matches.length / Math.max(1, terms.length),
      matches.length / Math.sqrt(Math.max(1, terms.length * words.size)),
      matches.reduce((sum, term) => sum + Math.min(12, term.length), 0) /
        Math.max(
          1,
          terms.reduce((sum, term) => sum + Math.min(12, term.length), 0),
        ),
    ];
  };
  return [...coverage(memory.canonicalText), ...coverage(memory.concepts.join(' '))];
}

export function rankDelta(features: readonly number[], weights: readonly number[]): number {
  if (features.length !== 6 || weights.length !== 6) throw new Error('COGNITION_HEAD_DIMENSION');
  const raw = features.reduce((sum, x, i) => sum + x * weights[i]!, 0);
  if (!Number.isFinite(raw)) throw new Error('COGNITION_HEAD_NONFINITE');
  return 0.25 * Math.tanh(raw);
}
