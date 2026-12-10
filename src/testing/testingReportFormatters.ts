import type { DiffCoverageReport } from '../tools/diffCoverage.js';
import type { FlakyDetectionReport } from '../tools/flakyTestDetector.js';
import type { MutationTestReport } from '../tools/mutationTesting.js';

export function formatDiffCoverageMarkdown(report: DiffCoverageReport): string {
  const lines: string[] = [`### Changed-Code Coverage Report (base: \`${report.diffBase}\`)`, ''];
  if (!report.coverageAvailable) {
    lines.push(report.note || 'No coverage report available.');
    return lines.join('\n');
  }

  lines.push(`- **Coverage Source:** \`${report.coverageSource}\``);
  lines.push(
    `- **Changed-Line Coverage:** ${
      report.diffCoveragePercent !== null
        ? `\`${report.diffCoveragePercent}%\` (${report.coveredChangedLines}/${report.totalChangedLines} changed lines covered)`
        : 'No tracked changed source lines'
    }`
  );
  if (report.overallCoveragePercent !== null) {
    const deltaStr =
      report.coverageDeltaPercent !== undefined && report.coverageDeltaPercent !== null
        ? ` (${report.coverageDeltaPercent >= 0 ? '+' : ''}${report.coverageDeltaPercent}% vs ${report.diffBase})`
        : '';
    lines.push(`- **Overall Coverage:** \`${report.overallCoveragePercent}%\`${deltaStr}`);
  }
  if (report.isStale && report.staleReasons?.length) {
    lines.push(`- **Staleness Warning:** ${report.staleReasons.join(' ')}`);
  }
  if (report.files.length > 0) {
    lines.push('', '#### Uncovered Changed Code');
    for (const f of report.files) {
      const firstLine = f.uncoveredLines[0] ?? 1;
      const loc = f.uncoveredLines.length > 0 ? `${f.file}:${firstLine}` : f.file;
      const fnPart =
        f.uncoveredFunctions.length > 0
          ? `; uncovered functions: ${f.uncoveredFunctions.map((fn) => `\`${fn.name}\``).join(', ')}`
          : '';
      const brPart =
        f.uncoveredBranchLines.length > 0
          ? `; uncovered branch lines: ${f.uncoveredBranchLines.slice(0, 6).join(', ')}`
          : '';
      lines.push(
        `- \`${loc}\` — **${f.coveragePercent}%** (${f.changedLinesCovered}/${f.changedLinesTotal} lines)${
          f.uncoveredLines.length > 0 ? ` — uncovered lines: ${f.uncoveredLines.slice(0, 12).join(', ')}` : ''
        }${fnPart}${brPart}`
      );
    }
  }
  return lines.join('\n');
}

export function formatFlakyTestMarkdown(report: FlakyDetectionReport): string {
  const lines: string[] = [
    `### Flaky Test Report (\`${report.command}\` — ${report.runsExecuted} runs)`,
    '',
    `- **Pass / Fail:** ${report.passCount} passed, ${report.failCount} failed (${report.overallFailureRatePercent}% failure rate)`,
    `- **Status:** ${report.isFlaky ? '**FLAKY BEHAVIOR DETECTED**' : 'Consistent across runs'}`,
  ];
  if (report.concurrencyCheckNote) {
    lines.push(`- **Concurrency Check:** ${report.concurrencyCheckNote}`);
  }
  if (report.orderCheckNote) {
    lines.push(`- **Order Check:** ${report.orderCheckNote}`);
  }
  if (report.flakyTests.length > 0) {
    lines.push('', '#### Inconsistent Tests');
    for (const ft of report.flakyTests) {
      lines.push(`- \`${ft.name}\`: failed ${ft.failures}/${ft.totalRuns} runs (${ft.failureRatePercent}%)`);
    }
  }
  if (report.smells.length > 0) {
    lines.push('', '#### Timing & Non-Determinism Smells');
    for (const s of report.smells.slice(0, 20)) {
      lines.push(`- \`${s.file}:${s.line}\` [${s.kind}]: ${s.message}`);
    }
  }
  return lines.join('\n');
}

export function formatMutationTestMarkdown(report: MutationTestReport): string {
  const lines: string[] = [
    `### Diff-Scoped Mutation Test Report (\`${report.tool}\`)`,
    '',
    `- **Target Files:** ${report.targetFiles.length > 0 ? report.targetFiles.map((f) => `\`${f}\``).join(', ') : 'None'}`,
  ];
  if (!report.installed) {
    lines.push(`- **Status:** ${report.note || 'Mutation engine not installed.'}`);
  } else if (report.mutationScorePercent !== null) {
    lines.push(`- **Mutation Score:** \`${report.mutationScorePercent}%\``);
    lines.push(
      `- **Mutants:** ${report.killedCount} killed, ${report.survivedCount} survived, ${report.noCoverageCount} uncovered, ${report.timeoutCount} timed out`
    );
    if (report.survivedMutants.length > 0) {
      lines.push('', '#### Survived / Uncovered Mutants');
      for (const m of report.survivedMutants.slice(0, 30)) {
        lines.push(
          `- \`${m.file}:${m.line}\` **[${m.status}]** \`${m.mutatorName}\`${m.replacement ? ` (replacement: \`${m.replacement}\`)` : ''}`
        );
      }
    }
  } else if (report.note) {
    lines.push(`- **Note:** ${report.note}`);
  }
  return lines.join('\n');
}
