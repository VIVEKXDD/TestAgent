import type { AuditReport } from './aiAuditTools.js';

export interface SarifLog {
  $schema: string;
  version: '2.1.0';
  runs: Array<{
    tool: {
      driver: {
        name: string;
        version: string;
        informationUri: string;
      };
    };
    properties?: {
      sloppinessScore: number;
      cleanlinessScore: number;
      ratingLabel: string;
    };
    results: Array<{
      ruleId: string;
      level: 'error' | 'warning' | 'note';
      message: { text: string };
      locations: Array<{
        physicalLocation: {
          artifactLocation: { uri: string };
          region?: { startLine: number };
        };
      }>;
    }>;
  }>;
}

export function toSarifReport(report: AuditReport, version = '0.1.0'): SarifLog {
  const mapLevel = (severity: 'high' | 'medium' | 'low'): 'error' | 'warning' | 'note' => {
    if (severity === 'high') return 'error';
    if (severity === 'medium') return 'warning';
    return 'note';
  };

  return {
    $schema: 'https://json.schemastore.org/sarif-2.1.0.json',
    version: '2.1.0',
    runs: [
      {
        tool: {
          driver: {
            name: 'TestAgent',
            version,
            informationUri: 'https://github.com/VIVEKXDD/TestAgent',
          },
        },
        properties: {
          sloppinessScore: report.sloppiness.score,
          cleanlinessScore: report.sloppiness.cleanlinessScore,
          ratingLabel: report.sloppiness.label,
        },
        results: report.findings.map((f) => ({
          ruleId: f.category,
          level: mapLevel(f.severity),
          message: { text: f.message },
          locations: [
            {
              physicalLocation: {
                artifactLocation: { uri: f.file },
                ...(f.line ? { region: { startLine: f.line } } : {}),
              },
            },
          ],
        })),
      },
    ],
  };
}
