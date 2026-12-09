import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { Type } from '@google/genai';
import { toWorkspaceRelative } from './pathUtils.js';
import type { ToolDefinition } from './types.js';

const IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'out',
  'out-test',
  '.venv',
  'venv',
  '__pycache__',
  '.next',
  '.nuxt',
  '.output',
  '.svelte-kit',
  '.astro',
  '.vercel',
  '.netlify',
  '.turbo',
  '.cache',
  '.parcel-cache',
  '.vite',
  'target',
  'build',
  'coverage',
]);

export interface ProductBugSignal {
  category:
    | 'ignored_async_error'
    | 'exposed_secret_in_client'
    | 'missing_rls_policy'
    | 'client_trusted_input'
    | 'unvalidated_request_body'
    | 'mock_data_in_prod'
    | 'missing_critical_tests';
  severity: 'high' | 'medium' | 'low';
  file: string;
  line: number;
  message: string;
}

export interface ProductSurfaceSummary {
  totalFilesScanned: number;
  truncated: boolean;
  detectedStacks: string[];
  projectRoots: string[];
  apiRoutes: string[];
  authFiles: string[];
  moneyOrCoreFiles: string[];
  databaseAndMigrations: string[];
  testFiles: string[];
  productBugSignals: ProductBugSignal[];
  recommendedFilesToInspect: string[];
}

function isTestOrFixture(rel: string): boolean {
  const lower = rel.toLowerCase();
  return (
    /(^|\/)(test|tests|__tests__|spec|specs|e2e|fixtures?|mocks?|__fixtures__|__mocks__|testdata)\//.test(lower) ||
    /\.(test|spec)\.(?:m|c)?[jt]sx?$/.test(lower) ||
    /(^|\/)test_[^/]+\.py$/.test(lower) ||
    /_test\.(py|go)$/.test(lower)
  );
}

function isCodeOrSql(rel: string): boolean {
  return /\.(ts|tsx|js|jsx|mjs|cjs|py|go|rs|sql|prisma)$/i.test(rel);
}

function isClientComponentPath(rel: string, content: string): boolean {
  const lower = rel.toLowerCase();
  if (/^\s*['"]use client['"]/.test(content)) {
    return true;
  }
  return (
    /(^|\/)(components|pages|app|views|screens|hooks|stores?)\//.test(lower) &&
    !/(^|\/)api\//.test(lower) &&
    !/route\.(ts|js)$/.test(lower)
  );
}

function isApiOrServerHandler(rel: string): boolean {
  const lower = rel.toLowerCase();
  return (
    /(^|\/)(api|routes|controllers|handlers|actions|webhooks?|supabase\/functions)\//.test(lower) ||
    /(^|\/)route\.(ts|js|mjs)$/.test(lower) ||
    /(^|\/)actions\.(ts|js)$/.test(lower) ||
    /views\.py$|routers?\.py$/.test(lower)
  );
}

async function walkWorkspace(
  rootDir: string,
  maxFiles = 1500
): Promise<{ files: string[]; truncated: boolean }> {
  const files: string[] = [];
  let truncated = false;

  const walk = async (dir: string): Promise<void> => {
    if (files.length >= maxFiles) {
      truncated = true;
      return;
    }
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (files.length >= maxFiles) {
        truncated = true;
        return;
      }
      if (IGNORED_DIRS.has(entry.name)) {
        continue;
      }
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else {
        files.push(full);
      }
    }
  };

  await walk(rootDir);
  return { files, truncated };
}

function scanProductSignalsInFile(
  rel: string,
  content: string,
  signals: ProductBugSignal[]
): void {
  if (isTestOrFixture(rel)) {
    return;
  }
  const lines = content.split(/\r?\n/);
  const lower = rel.toLowerCase();
  const isSql = lower.endsWith('.sql');
  const isClient = isClientComponentPath(rel, content);
  const isHandler = isApiOrServerHandler(rel);

  if (isSql) {
    const createTableRegex = /CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:public\.)?([a-zA-Z0-9_."]+)/gi;
    const hasEnableRls = /ENABLE\s+ROW\s+LEVEL\s+SECURITY/i.test(content);
    let m: RegExpExecArray | null;
    while ((m = createTableRegex.exec(content)) !== null) {
      if (!hasEnableRls) {
        const line = content.slice(0, m.index).split(/\r?\n/).length;
        signals.push({
          category: 'missing_rls_policy',
          severity: 'high',
          file: rel,
          line,
          message: `SQL table ${m[1]} created without ENABLE ROW LEVEL SECURITY in this migration — verify public access is not unintentionally open.`,
        });
        break;
      }
    }
    const permissivePolicy = /CREATE\s+POLICY\b[\s\S]{0,200}USING\s*\(\s*true\s*\)/gi;
    const pm = permissivePolicy.exec(content);
    if (pm) {
      const line = content.slice(0, pm.index).split(/\r?\n/).length;
      signals.push({
        category: 'missing_rls_policy',
        severity: 'medium',
        file: rel,
        line,
        message: 'Permissive RLS policy uses USING (true) — confirm this table is intentionally public-readable/writable.',
      });
    }
    return;
  }

  // Scan JS/TS/Python product code
  for (let i = 0; i < lines.length; i++) {
    const lineText = lines[i];
    const lineNo = i + 1;

    // 1. Admin / service_role key referenced in client-side code
    if (
      isClient &&
      /\b(?:SUPABASE_SERVICE_ROLE(?:_KEY)?|STRIPE_SECRET_KEY|NEXT_PUBLIC_.*(?:SECRET|SERVICE_ROLE|PRIVATE))\b/.test(
        lineText
      )
    ) {
      signals.push({
        category: 'exposed_secret_in_client',
        severity: 'high',
        file: rel,
        line: lineNo,
        message: 'Server/admin secret env var referenced in client-accessible code — may leak privileged credentials to browser bundles.',
      });
    }

    // 2. Supabase query destructuring { data } without checking error
    if (
      /\bconst\s*\{\s*data(?:\s*:\s*\w+)?\s*\}\s*=\s*await\s+.*supabase\b/i.test(lineText) ||
      (/\bconst\s*\{\s*data(?:\s*:\s*\w+)?\s*\}\s*=\s*await\b/.test(lineText) &&
        lines.slice(i, Math.min(lines.length, i + 4)).some((l) => /\.from\s*\(|\.rpc\s*\(|\.auth\./.test(l)))
    ) {
      signals.push({
        category: 'ignored_async_error',
        severity: 'medium',
        file: rel,
        line: lineNo,
        message: 'Supabase query destructures `data` without capturing/checking `error` — DB failures can silently look like empty results.',
      });
    }

    // 3. Hardcoded mock/dummy data in non-test production source
    if (
      /\b(?:const|let|export\s+const)\s+(?:mock|dummy|fake|sample)(?:Products|Users|Orders|Bids|Items|Listings|Data|Transactions)\b\s*=\s*\[/i.test(
        lineText
      )
    ) {
      signals.push({
        category: 'mock_data_in_prod',
        severity: 'medium',
        file: rel,
        line: lineNo,
        message: 'Hardcoded mock/dummy dataset found in production source file — verify UI/API is not serving placeholder data instead of real DB queries.',
      });
    }

    // 4. Client-trusted financial/identity fields in API/server handlers
    if (
      isHandler &&
      /\bconst\s*\{[^}]*\b(?:price|total|amount|discount|unitPrice|role|isAdmin|userId|sellerId)\b[^}]*\}\s*=\s*(?:await\s+req\.json\(\)|req\.body)/i.test(
        lineText
      )
    ) {
      signals.push({
        category: 'client_trusted_input',
        severity: 'high',
        file: rel,
        line: lineNo,
        message: 'Server handler destructures sensitive price/total/role/owner field directly from request body — verify it is recomputed or authorized server-side.',
      });
    }
  }

  // 5. API/server handler parses req.json() / req.body without obvious schema validation
  if (
    isHandler &&
    (/\breq\.json\s*\(/.test(content) || /\breq\.body\b/.test(content)) &&
    !/(zod|yup|joi|valibot|safeParse|\.parse\(|typeof\s+\w+\s*[!=]==|if\s*\(\s*!)/.test(content)
  ) {
    const idx = content.search(/\breq\.json\s*\(|\breq\.body\b/);
    const lineNo = idx >= 0 ? content.slice(0, idx).split(/\r?\n/).length : 1;
    signals.push({
      category: 'unvalidated_request_body',
      severity: 'medium',
      file: rel,
      line: lineNo,
      message: 'API handler reads request body without apparent schema/field validation — malformed or missing fields may crash or corrupt state.',
    });
  }
}

export async function mapProductSurface(rootDir: string): Promise<ProductSurfaceSummary> {
  const { files, truncated } = await walkWorkspace(rootDir, 1500);
  const stackSet = new Set<string>();
  const projectRoots: string[] = [];
  const apiRoutes: string[] = [];
  const authFiles: string[] = [];
  const moneyOrCoreFiles: string[] = [];
  const databaseAndMigrations: string[] = [];
  const testFiles: string[] = [];
  const signals: ProductBugSignal[] = [];

  for (const abs of files) {
    const rel = toWorkspaceRelative(rootDir, abs);
    const lower = rel.toLowerCase();
    const base = path.basename(lower);

    if (base === 'package.json') {
      projectRoots.push(path.dirname(rel) === '.' ? '.' : path.dirname(rel));
      try {
        const raw = await fs.readFile(abs, 'utf8');
        const pkg = JSON.parse(raw) as {
          dependencies?: Record<string, string>;
          devDependencies?: Record<string, string>;
        };
        const deps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) };
        if (deps.next) stackSet.add('Next.js');
        if (deps.react) stackSet.add('React');
        if (deps.express) stackSet.add('Express');
        if (deps.fastify) stackSet.add('Fastify');
        if (deps['@supabase/supabase-js'] || deps['@supabase/ssr']) stackSet.add('Supabase');
        if (deps.stripe) stackSet.add('Stripe');
        if (deps.prisma || deps['@prisma/client']) stackSet.add('Prisma');
        if (deps['drizzle-orm']) stackSet.add('Drizzle');
        if (deps.zod) stackSet.add('Zod');
        if (deps.vitest) stackSet.add('Vitest');
        if (deps.jest) stackSet.add('Jest');
        if (deps['@playwright/test']) stackSet.add('Playwright');
      } catch {
        // Ignore malformed package.json
      }
    } else if (base === 'pyproject.toml' || base === 'requirements.txt') {
      projectRoots.push(path.dirname(rel) === '.' ? '.' : path.dirname(rel));
      stackSet.add('Python');
    } else if (base === 'cargo.toml') {
      projectRoots.push(path.dirname(rel) === '.' ? '.' : path.dirname(rel));
      stackSet.add('Rust');
    } else if (base === 'go.mod') {
      projectRoots.push(path.dirname(rel) === '.' ? '.' : path.dirname(rel));
      stackSet.add('Go');
    }

    if (lower.includes('supabase')) {
      stackSet.add('Supabase');
    }

    if (isTestOrFixture(rel)) {
      if (!/(^|\/)(fixtures?|mocks?|__fixtures__|__mocks__|testdata)\//.test(lower)) {
        testFiles.push(rel);
      }
      continue;
    }

    if (isApiOrServerHandler(rel)) {
      apiRoutes.push(rel);
    }
    if (/(auth|session|login|signup|middleware|permission|rbac|jwt|oauth|guard)/.test(lower)) {
      authFiles.push(rel);
    }
    if (
      /(checkout|cart|payment|stripe|billing|invoice|subscription|order|bid|auction|wallet|payout|credit|refund|pricing|webhook)/.test(
        lower
      )
    ) {
      moneyOrCoreFiles.push(rel);
    }
    if (
      lower.endsWith('.sql') ||
      lower.endsWith('.prisma') ||
      /(^|\/)(db|database|migrations|schema|supabase\/migrations)\//.test(lower)
    ) {
      databaseAndMigrations.push(rel);
    }

    if (isCodeOrSql(rel)) {
      try {
        const stat = await fs.stat(abs);
        if (stat.size <= 256 * 1024) {
          const content = await fs.readFile(abs, 'utf8');
          if (!content.includes('\u0000')) {
            scanProductSignalsInFile(rel, content, signals);
          }
        }
      } catch {
        // Ignore unreadable file
      }
    }
  }

  if ((apiRoutes.length > 0 || moneyOrCoreFiles.length > 0 || authFiles.length > 0) && testFiles.length === 0) {
    signals.push({
      category: 'missing_critical_tests',
      severity: 'high',
      file: apiRoutes[0] ?? moneyOrCoreFiles[0] ?? authFiles[0],
      line: 1,
      message: `Zero test files found despite ${apiRoutes.length} API/handler file(s), ${authFiles.length} auth file(s), and ${moneyOrCoreFiles.length} core/payment file(s).`,
    });
  }

  const severityOrder = { high: 0, medium: 1, low: 2 };
  signals.sort((a, b) => severityOrder[a.severity] - severityOrder[b.severity]);

  const recommendedSet = new Set<string>();
  for (const s of signals) {
    recommendedSet.add(s.file);
  }
  for (const f of [...moneyOrCoreFiles, ...authFiles, ...apiRoutes, ...databaseAndMigrations]) {
    if (recommendedSet.size >= 15) {
      break;
    }
    recommendedSet.add(f);
  }

  return {
    totalFilesScanned: files.length,
    truncated,
    detectedStacks: [...stackSet].sort(),
    projectRoots: projectRoots.slice(0, 25),
    apiRoutes: apiRoutes.slice(0, 40),
    authFiles: authFiles.slice(0, 30),
    moneyOrCoreFiles: moneyOrCoreFiles.slice(0, 30),
    databaseAndMigrations: databaseAndMigrations.slice(0, 30),
    testFiles: testFiles.slice(0, 30),
    productBugSignals: signals.slice(0, 40),
    recommendedFilesToInspect: [...recommendedSet].slice(0, 15),
  };
}

export function formatProductSurfaceContext(summary: ProductSurfaceSummary): string {
  const lines: string[] = [
    'Pre-Scanned Product Surface (verified directly from workspace files):',
    `- Stacks: ${summary.detectedStacks.length > 0 ? summary.detectedStacks.join(', ') : 'Unknown'}`,
    `- Project Roots: ${summary.projectRoots.length > 0 ? summary.projectRoots.join(', ') : '.'}`,
    `- Counts: ${summary.apiRoutes.length} API/handlers, ${summary.authFiles.length} auth/middleware, ${summary.moneyOrCoreFiles.length} core/money/transaction files, ${summary.databaseAndMigrations.length} DB/migration files, ${summary.testFiles.length} test files`,
  ];

  if (summary.recommendedFilesToInspect.length > 0) {
    lines.push(`- Priority Files to Inspect: ${summary.recommendedFilesToInspect.slice(0, 10).join(', ')}`);
  }
  if (summary.productBugSignals.length > 0) {
    lines.push('- Pre-Detected Product Risk Signals (verify by reading the file before reporting):');
    for (const sig of summary.productBugSignals.slice(0, 12)) {
      lines.push(`  * [${sig.severity.toUpperCase()} / ${sig.category}] ${sig.file}:${sig.line} — ${sig.message}`);
    }
  }
  return lines.join('\n');
}

export function createProductSurfaceTools(): ToolDefinition[] {
  const mapTool: ToolDefinition = {
    risk: 'read',
    declaration: {
      name: 'map_product_surface',
      description:
        'Map the product architecture (nested monorepo roots, API routes, auth/permissions, payment/checkout/core business logic, DB/Supabase migrations, test files) and surface high-signal product bug risks.',
      parameters: {
        type: Type.OBJECT,
        properties: {},
      },
    },
    execute: async (_args, ctx) => {
      const summary = await mapProductSurface(ctx.rootDir);
      return { ...summary };
    },
  };

  return [mapTool];
}
