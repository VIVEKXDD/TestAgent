/**
 * Separated Testing Suite exports (test execution, diff coverage, flaky detection,
 * mutation testing, and full CodingOrchestrator). Kept decoupled from the launching
 * Sloppy VS Code extension bundle (`dist/extension.js`).
 */
export { CodingOrchestrator, type OrchestratorConfig } from '../agents/orchestrator.js';
export {
  createCommandTools,
  detectTestCommand,
  extractFailureHighlights,
  runShellCommand,
  type CommandResult,
  type DetectedRunner,
} from '../tools/commandTools.js';
export {
  computeDiffCoverage,
  createDiffCoverageTools,
  detectCoverageCommand,
  parseIstanbulCoverageJson,
  parseLcov,
  type DiffCoverageReport,
  type FileDiffCoverage,
} from '../tools/diffCoverage.js';
export {
  createFlakyTestTools,
  detectFlakyTests,
  extractFailingTestNames,
  scanTestFlakinessSmells,
  type FlakyDetectionReport,
  type FlakySmell,
  type FlakyTestDetail,
} from '../tools/flakyTestDetector.js';
export {
  createMutationTestingTools,
  detectMutationEngine,
  getChangedMutatableFiles,
  parseMutmutOutput,
  parseStrykerJsonReport,
  runDiffScopedMutationTest,
  type MutantFinding,
  type MutationTestReport,
} from '../tools/mutationTesting.js';
export {
  formatDiffCoverageMarkdown,
  formatFlakyTestMarkdown,
  formatMutationTestMarkdown,
} from './testingReportFormatters.js';
