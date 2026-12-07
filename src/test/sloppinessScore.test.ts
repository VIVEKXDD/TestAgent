import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { AuditFinding } from '../tools/aiAuditTools.js';
import { toSarifReport } from '../tools/sarifExport.js';
import { computeSloppinessScore } from '../tools/sloppinessScore.js';

test('computeSloppinessScore returns 0/10 Spotless when there are no findings', () => {
  const rating = computeSloppinessScore([], 42, false);
  assert.equal(rating.score, 0);
  assert.equal(rating.cleanlinessScore, 10);
  assert.equal(rating.label, 'Spotless');
  assert.equal(rating.breakdown.length, 0);
});

test('computeSloppinessScore rates high-severity AI-slop defects higher than low-severity TODOs', () => {
  const todoFlood: AuditFinding[] = Array.from({ length: 40 }, (_, i) => ({
    category: 'stub_placeholder',
    severity: 'low',
    file: `src/f${i}.ts`,
    line: 1,
    message: 'TODO item',
  }));
  const todoRating = computeSloppinessScore(todoFlood, 200, false);
  assert.ok(todoRating.score > 0 && todoRating.score < 2.5, `Expected mild score for TODOs only, got ${todoRating.score}`);

  const severeFindings: AuditFinding[] = [
    { category: 'test_tampering', severity: 'high', file: 'a.test.ts', message: 'Skipped test' },
    { category: 'test_tampering', severity: 'high', file: 'b.test.ts', message: 'Deleted test' },
    { category: 'secret_or_unsafe', severity: 'high', file: 'a.ts', message: 'Hardcoded secret' },
    { category: 'vacuous_test', severity: 'high', file: 'c.test.ts', message: 'No assertions' },
    { category: 'hallucinated_dependency', severity: 'high', file: 'b.ts', message: 'Fake package' },
    { category: 'swallowed_error', severity: 'high', file: 'c.ts', message: 'Empty catch' },
  ];
  const severeRating = computeSloppinessScore(severeFindings, 10, false);
  assert.ok(severeRating.score >= 7.0, `Expected High/Severe sloppiness, got ${severeRating.score}`);
  assert.equal(Number((10 - severeRating.score).toFixed(1)), severeRating.cleanlinessScore);
  assert.ok(severeRating.breakdown.length >= 5);
  assert.ok(severeRating.breakdown[0].points >= severeRating.breakdown[1].points);

  const sarif = toSarifReport({
    effectiveScope: 'full',
    scannedFiles: 10,
    totalDiscoveredFiles: 10,
    truncated: false,
    suppressedCount: 0,
    totalFindings: severeFindings.length,
    sloppiness: severeRating,
    countsByCategory: {
      test_tampering: 2,
      vacuous_test: 1,
      hallucinated_dependency: 1,
      stub_placeholder: 0,
      swallowed_error: 1,
      secret_or_unsafe: 1,
      scope_creep: 0,
      tests_not_updated: 0,
      claim_mismatch: 0,
    },
    findings: severeFindings,
  });
  assert.equal(sarif.runs[0].properties?.sloppinessScore, severeRating.score);
  assert.equal(sarif.runs[0].properties?.ratingLabel, severeRating.label);
});
