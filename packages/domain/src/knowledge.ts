export interface KnowledgeEntry {
  title: string;
  questionPatterns: string[];
  approvedAnswer: string;
  languageOverrides?: Record<string, string>;
  sourceLabel?: string;
  validFrom?: string;
  validUntil?: string;
  status?: 'approved' | 'draft';
}

export function matchKnowledge(
  entries: KnowledgeEntry[],
  question: string,
  now = new Date(),
): { title: string; answer: string; confidence: number } | null {
  const q = question.toLowerCase();
  let best: { title: string; answer: string; confidence: number } | null = null;
  for (const entry of entries) {
    if (entry.status && entry.status !== 'approved') continue;
    if (entry.validFrom && now < new Date(entry.validFrom)) continue;
    if (entry.validUntil && now > new Date(entry.validUntil)) continue;
    for (const pattern of entry.questionPatterns) {
      const p = pattern.toLowerCase();
      if (q.includes(p) || p.includes(q)) {
        const confidence = Math.min(1, p.length / Math.max(q.length, 1) + 0.4);
        if (!best || confidence > best.confidence) {
          best = { title: entry.title, answer: entry.approvedAnswer, confidence };
        }
      }
    }
  }
  if (best && best.confidence >= 0.55) return best;
  return null;
}
