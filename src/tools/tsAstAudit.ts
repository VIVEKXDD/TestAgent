import * as ts from 'typescript';

export interface JsImportRef {
  specifier: string;
  line: number;
  isTypeOnly: boolean;
}

export interface JsTestCaseInfo {
  name: string;
  line: number;
  hasAssertion: boolean;
}

export interface JsAstPatterns {
  imports: JsImportRef[];
  emptyCatches: Array<{ line: number; snippet: string }>;
  evalCalls: Array<{ line: number; snippet: string }>;
  asAnyCasts: Array<{ line: number; snippet: string }>;
  unimplementedThrows: Array<{ line: number; snippet: string }>;
  tautologicalAssertions: Array<{ line: number; snippet: string }>;
  vacuousTests: JsTestCaseInfo[];
}

const ASSERTION_IDENTIFIERS = new Set([
  'expect',
  'assert',
  'should',
  'verify',
  'rejects',
  'throws',
  'doesNotThrow',
]);

function getLine(sf: ts.SourceFile, pos: number): number {
  return sf.getLineAndCharacterOfPosition(pos).line + 1;
}

function getCallName(expr: ts.Expression): string | null {
  if (ts.isIdentifier(expr)) {
    return expr.text;
  }
  if (ts.isPropertyAccessExpression(expr)) {
    const left = getCallName(expr.expression);
    return left ? `${left}.${expr.name.text}` : expr.name.text;
  }
  return null;
}

function containsAssertion(node: ts.Node, assertionHelpers: Set<string>): boolean {
  let found = false;
  const visit = (n: ts.Node) => {
    if (found) {
      return;
    }
    if (ts.isIdentifier(n) && (ASSERTION_IDENTIFIERS.has(n.text) || assertionHelpers.has(n.text))) {
      found = true;
      return;
    }
    if (ts.isCallExpression(n)) {
      const name = getCallName(n.expression);
      if (
        name &&
        (name === 'expect' ||
          name.startsWith('expect.') ||
          name === 'assert' ||
          name.startsWith('assert.') ||
          name.includes('.assertions') ||
          name.includes('.toHaveBeenCalled') ||
          assertionHelpers.has(name))
      ) {
        found = true;
        return;
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(node);
  return found;
}

function isSimpleLiteral(node: ts.Expression): string | null {
  if (node.kind === ts.SyntaxKind.TrueKeyword) return 'true';
  if (node.kind === ts.SyntaxKind.FalseKeyword) return 'false';
  if (ts.isNumericLiteral(node)) return `num:${node.text}`;
  if (ts.isStringLiteral(node)) return `str:${node.text}`;
  return null;
}

export function analyzeJsTsWithAst(
  filePath: string,
  content: string,
  options: { isTestFile: boolean }
): JsAstPatterns {
  const scriptKind = filePath.endsWith('.tsx')
    ? ts.ScriptKind.TSX
    : filePath.endsWith('.jsx')
      ? ts.ScriptKind.JSX
      : filePath.endsWith('.js') || filePath.endsWith('.mjs') || filePath.endsWith('.cjs')
        ? ts.ScriptKind.JS
        : ts.ScriptKind.TS;

  const sf = ts.createSourceFile(filePath, content, ts.ScriptTarget.Latest, true, scriptKind);

  const imports: JsImportRef[] = [];
  const emptyCatches: Array<{ line: number; snippet: string }> = [];
  const evalCalls: Array<{ line: number; snippet: string }> = [];
  const asAnyCasts: Array<{ line: number; snippet: string }> = [];
  const unimplementedThrows: Array<{ line: number; snippet: string }> = [];
  const tautologicalAssertions: Array<{ line: number; snippet: string }> = [];
  const vacuousTests: JsTestCaseInfo[] = [];

  // Pre-collect local helper functions in test files that perform assertions
  const assertionHelpers = new Set<string>();
  if (options.isTestFile) {
    for (const stmt of sf.statements) {
      if (ts.isFunctionDeclaration(stmt) && stmt.name && stmt.body) {
        if (containsAssertion(stmt.body, assertionHelpers)) {
          assertionHelpers.add(stmt.name.text);
        }
      } else if (ts.isVariableStatement(stmt)) {
        for (const decl of stmt.declarationList.declarations) {
          if (
            ts.isIdentifier(decl.name) &&
            decl.initializer &&
            (ts.isArrowFunction(decl.initializer) || ts.isFunctionExpression(decl.initializer))
          ) {
            if (containsAssertion(decl.initializer, assertionHelpers)) {
              assertionHelpers.add(decl.name.text);
            }
          }
        }
      }
    }
  }

  const visit = (node: ts.Node) => {
    // 1. Imports: static ES import, require('...'), dynamic import('...')
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      imports.push({
        specifier: node.moduleSpecifier.text,
        line: getLine(sf, node.getStart(sf)),
        isTypeOnly: Boolean(node.importClause?.isTypeOnly),
      });
    } else if (ts.isCallExpression(node)) {
      const expr = node.expression;
      const arg0 = node.arguments[0];

      if (
        (expr.kind === ts.SyntaxKind.ImportKeyword ||
          (ts.isIdentifier(expr) && expr.text === 'require')) &&
        arg0 &&
        ts.isStringLiteral(arg0)
      ) {
        imports.push({
          specifier: arg0.text,
          line: getLine(sf, node.getStart(sf)),
          isTypeOnly: false,
        });
      }

      if (ts.isIdentifier(expr) && expr.text === 'eval') {
        evalCalls.push({
          line: getLine(sf, node.getStart(sf)),
          snippet: node.getText(sf).slice(0, 100),
        });
      }

      // Check test blocks & tautological assertions in test files
      if (options.isTestFile) {
        const callName = getCallName(expr);
        if (callName === 'it' || callName === 'test') {
          const testName = arg0 && ts.isStringLiteralLike(arg0) ? arg0.text : '(unnamed test)';
          const fnArg = node.arguments[1];
          if (fnArg && (ts.isArrowFunction(fnArg) || ts.isFunctionExpression(fnArg))) {
            const hasAssertion = containsAssertion(fnArg.body, assertionHelpers);
            if (!hasAssertion) {
              vacuousTests.push({
                name: testName,
                line: getLine(sf, node.getStart(sf)),
                hasAssertion: false,
              });
            }
          }
        }

        // expect(true).toBe(true) / assert.ok(true)
        if (
          ts.isPropertyAccessExpression(expr) &&
          (expr.name.text === 'toBe' || expr.name.text === 'toEqual' || expr.name.text === 'strictEqual') &&
          ts.isCallExpression(expr.expression) &&
          expr.expression.arguments.length === 1 &&
          node.arguments.length === 1
        ) {
          const innerName = getCallName(expr.expression.expression);
          if (innerName === 'expect') {
            const leftLit = isSimpleLiteral(expr.expression.arguments[0]);
            const rightLit = isSimpleLiteral(node.arguments[0]);
            if (leftLit && leftLit === rightLit) {
              tautologicalAssertions.push({
                line: getLine(sf, node.getStart(sf)),
                snippet: node.getText(sf).slice(0, 100),
              });
            }
          }
        } else if (callName === 'assert.ok' && node.arguments.length === 1) {
          if (node.arguments[0].kind === ts.SyntaxKind.TrueKeyword) {
            tautologicalAssertions.push({
              line: getLine(sf, node.getStart(sf)),
              snippet: node.getText(sf).slice(0, 100),
            });
          }
        }
      }
    }

    // 2. Empty catch blocks
    if (ts.isCatchClause(node) && node.block.statements.length === 0) {
      emptyCatches.push({
        line: getLine(sf, node.getStart(sf)),
        snippet: node.getText(sf).replace(/\s+/g, ' ').slice(0, 100),
      });
    }

    // 3. `as any` casts
    if (ts.isAsExpression(node) && node.type.kind === ts.SyntaxKind.AnyKeyword) {
      asAnyCasts.push({
        line: getLine(sf, node.getStart(sf)),
        snippet: node.getText(sf).slice(0, 100),
      });
    }

    // 4. `throw new Error('not implemented' / 'todo')`
    if (ts.isThrowStatement(node) && node.expression && ts.isNewExpression(node.expression)) {
      const ctor = node.expression.expression;
      const arg0 = node.expression.arguments?.[0];
      if (
        ts.isIdentifier(ctor) &&
        ctor.text === 'Error' &&
        arg0 &&
        ts.isStringLiteralLike(arg0) &&
        /\b(?:todo|not implemented|unimplemented)\b/i.test(arg0.text)
      ) {
        unimplementedThrows.push({
          line: getLine(sf, node.getStart(sf)),
          snippet: node.getText(sf).slice(0, 100),
        });
      }
    }

    ts.forEachChild(node, visit);
  };

  visit(sf);

  return {
    imports,
    emptyCatches,
    evalCalls,
    asAnyCasts,
    unimplementedThrows,
    tautologicalAssertions,
    vacuousTests,
  };
}
