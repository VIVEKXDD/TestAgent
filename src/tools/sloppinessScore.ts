import type { AuditCategory, AuditFinding } from './aiAuditTools.js';

export type SloppinessLabel =
  | 'Spotless'
  | 'Low Sloppiness'
  | 'Moderate Sloppiness'
  | 'High Sloppiness'
  | 'Severe Sloppiness';

export interface SloppinessRating {
  /** 0.0 (spotless) to 10.0 (extremely sloppy) */
  score: number;
  /** 10.0 - score (higher is cleaner) */
  cleanlinessScore: number;
  label: SloppinessLabel;
  /** Visual 10-block meter, e.g. "███░░░░░░░ 3.2/10" */
  meter: string;
  /** Top contributing categories with points added */
  breakdown: Array<{ category: AuditCategory; count: number; points: number }>;
  note: string;
}

const SEVERITY_BASE_WEIGHT: Record<AuditFinding['severity'], number> = {
  high: 1.35,
  medium: 0.55,
  low: 0.18,
};

const CATEGORY_MAX_POINTS: Partial<Record<AuditCategory, number>> = {
  stub_placeholder: 2.2,
  tests_not_updated: 1.0,
  claim_mismatch: 1.5,
};

function ratingLabelFor(score: number): SloppinessLabel {
  if (score === 0) return 'Spotless';
  if (score < 2.5) return 'Low Sloppiness';
  if (score < 5.0) return 'Moderate Sloppiness';
  if (score < 7.5) return 'High Sloppiness';
  return 'Severe Sloppiness';
}

function buildMeter(score: number): string {
  const filled = Math.min(10, Math.max(0, Math.round(score)));
  return `${'█'.repeat(filled)}${'░'.repeat(10 - filled)} ${score.toFixed(1)}/10`;
}

export function computeSloppinessScore(
  findings: AuditFinding[],
  scannedFiles: number,
  truncated = false
): SloppinessRating {
  if (findings.length === 0) {
    return {
      score: 0,
      cleanlinessScore: 10,
      label: 'Spotless',
      meter: buildMeter(0),
      breakdown: [],
      note: truncated
        ? '0 findings in scanned subset (scan hit walk cap; score reflects partial repo).'
        : 'No AI-slop or safety findings detected.',
    };
  }

  const sizeDivisor = Math.max(1, Math.log10(Math.max(scannedFiles, 10)));
  const seenPerCategory = new Map<AuditCategory, number>();
  const pointsPerCategory = new Map<AuditCategory, number>();
  const countsPerCategory = new Map<AuditCategory, number>();

  for (const f of findings) {
    const idx = (seenPerCategory.get(f.category) ?? 0) + 1;
    seenPerCategory.set(f.category, idx);
    countsPerCategory.set(f.category, (countsPerCategory.get(f.category) ?? 0) + 1);

    const base = SEVERITY_BASE_WEIGHT[f.severity];
    const diminishing = 1 / (1 + 0.35 * (idx - 1));
    // High-severity defects retain at least 0.65x weight even in huge repositories
    const sizeFactor = f.severity === 'high' ? Math.max(0.65, 1 / sizeDivisor) : 1 / sizeDivisor;
    const rawDelta = base * diminishing * sizeFactor;

    const currentCatPts = pointsPerCategory.get(f.category) ?? 0;
    const cap = CATEGORY_MAX_POINTS[f.category] ?? 4.5;
    pointsPerCategory.set(f.category, Math.min(cap, currentCatPts + rawDelta));
  }

  let total = 0;
  const breakdown: Array<{ category: AuditCategory; count: number; points: number }> = [];
  for (const [category, pts] of pointsPerCategory.entries()) {
    const roundedPts = Number(pts.toFixed(2));
    total += pts;
    breakdown.push({
      category,
      count: countsPerCategory.get(category) ?? 0,
      points: roundedPts,
    });
  }

  breakdown.sort((a, b) => b.points - a.points);

  const score = Number(Math.min(10, Math.max(0, total)).toFixed(1));
  const cleanlinessScore = Number((10 - score).toFixed(1));
  const label = ratingLabelFor(score);

  return {
    score,
    cleanlinessScore,
    label,
    meter: buildMeter(score),
    breakdown,
    note: truncated
      ? `Based on ${findings.length} finding(s) across ${scannedFiles} scanned files (walk cap reached — partial repo).`
      : `Based on ${findings.length} finding(s) across ${scannedFiles} scanned file(s).`,
  };
}
