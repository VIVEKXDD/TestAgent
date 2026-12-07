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

export interface ImportedHelperCall {
  name: string;
  sourceSpecifier: string;
  line: number;
  testName: string;
  testLine: number;
}

export interface ExportedHelperInfo {
  name: string;
  line: number;
  hasAnyAssertion: boolean;
  hasStrictAssertion: boolean;
  weakAssertionLines: number[];
}

export interface JsAstPatterns {
  imports: JsImportRef[];
  emptyCatches: Array<{ line: number; snippet: string }>;
  evalCalls: Array<{ line: number; snippet: string }>;
  asAnyCasts: Array<{ line: number; snippet: string }>;
  unimplementedThrows: Array<{ line: number; snippet: string }>;
  tautologicalAssertions: Array<{ line: number; snippet: string }>;
  vacuousTests: JsTestCaseInfo[];
  importedHelperCalls: ImportedHelperCall[];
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
  const importedHelperCalls: ImportedHelperCall[] = [];
  const relativeNamedImports = new Map<string, string>();

  // Pre-collect relative named imports so test cases can resolve cross-file helpers
  if (options.isTestFile) {
    for (const stmt of sf.statements) {
      if (
        ts.isImportDeclaration(stmt) &&
        !stmt.importClause?.isTypeOnly &&
        ts.isStringLiteral(stmt.moduleSpecifier) &&
        stmt.moduleSpecifier.text.startsWith('.')
      ) {
        const spec = stmt.moduleSpecifier.text;
        const bindings = stmt.importClause?.namedBindings;
        if (bindings && ts.isNamedImports(bindings)) {
          for (const el of bindings.elements) {
            if (!el.isTypeOnly) {
              relativeNamedImports.set(el.name.text, spec);
            }
          }
        }
        if (stmt.importClause?.name) {
          relativeNamedImports.set(stmt.importClause.name.text, spec);
        }
      } else if (ts.isVariableStatement(stmt)) {
        for (const decl of stmt.declarationList.declarations) {
          if (
            decl.initializer &&
            ts.isCallExpression(decl.initializer) &&
            ts.isIdentifier(decl.initializer.expression) &&
            decl.initializer.expression.text === 'require' &&
            decl.initializer.arguments[0] &&
            ts.isStringLiteral(decl.initializer.arguments[0]) &&
            decl.initializer.arguments[0].text.startsWith('.')
          ) {
            const spec = decl.initializer.arguments[0].text;
            if (ts.isObjectBindingPattern(decl.name)) {
              for (const el of decl.name.elements) {
                if (ts.isIdentifier(el.name)) {
                  relativeNamedImports.set(el.name.text, spec);
                }
              }
            } else if (ts.isIdentifier(decl.name)) {
              relativeNamedImports.set(decl.name.text, spec);
            }
          }
        }
      }
    }
  }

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
            const testLine = getLine(sf, node.getStart(sf));
            const hasAssertion = containsAssertion(fnArg.body, assertionHelpers);
            if (!hasAssertion) {
              vacuousTests.push({
                name: testName,
                line: testLine,
                hasAssertion: false,
              });
            }
            if (relativeNamedImports.size > 0) {
              const findImportedCalls = (n: ts.Node) => {
                if (ts.isCallExpression(n) && ts.isIdentifier(n.expression)) {
                  const sourceSpecifier = relativeNamedImports.get(n.expression.text);
                  if (sourceSpecifier) {
                    importedHelperCalls.push({
                      name: n.expression.text,
                      sourceSpecifier,
                      line: getLine(sf, n.getStart(sf)),
                      testName,
                      testLine,
                    });
                  }
                }
                ts.forEachChild(n, findImportedCalls);
              };
              findImportedCalls(fnArg.body);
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
    importedHelperCalls,
  };
}

const WEAK_ASSERTION_MATCHERS = new Set([
  'toBeTruthy',
  'toBeFalsy',
  'toBeDefined',
  'toBeNull',
  'toBeUndefined',
]);

function inspectAssertionBody(
  sf: ts.SourceFile,
  body: ts.Node,
  localHelpers: Set<string>
): { hasAnyAssertion: boolean; hasStrictAssertion: boolean; weakAssertionLines: number[] } {
  const hasAnyAssertion = containsAssertion(body, localHelpers);
  const weakAssertionLines: number[] = [];
  let hasStrict = false;

  const visit = (n: ts.Node) => {
    if (ts.isCallExpression(n)) {
      const name = getCallName(n.expression);
      if (name) {
        const lastSegment = name.includes('.') ? name.split('.').pop()! : name;
        if (WEAK_ASSERTION_MATCHERS.has(lastSegment) || name === 'assert.ok' || name === 'assert') {
          weakAssertionLines.push(getLine(sf, n.getStart(sf)));
        } else if (
          name.startsWith('expect(') ||
          (name.includes('.') && n.expression && ts.isPropertyAccessExpression(n.expression) && getCallName(n.expression.expression)?.startsWith('expect')) ||
          name.startsWith('assert.') ||
          localHelpers.has(name)
        ) {
          hasStrict = true;
        }
      }
      // Check chained expect(x).toBe(...) where n.expression is PropertyAccess on CallExpression `expect(...)`
      if (ts.isPropertyAccessExpression(n.expression) && ts.isCallExpression(n.expression.expression)) {
        const inner = getCallName(n.expression.expression.expression);
        if (inner === 'expect') {
          const matcher = n.expression.name.text;
          if (!WEAK_ASSERTION_MATCHERS.has(matcher)) {
            hasStrict = true;
          }
        }
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(body);

  return {
    hasAnyAssertion,
    hasStrictAssertion: hasAnyAssertion && (hasStrict || weakAssertionLines.length === 0),
    weakAssertionLines,
  };
}

export function analyzeExportedAssertionHelpers(
  filePath: string,
  content: string
): Map<string, ExportedHelperInfo> {
  const scriptKind = filePath.endsWith('.tsx')
    ? ts.ScriptKind.TSX
    : filePath.endsWith('.jsx')
      ? ts.ScriptKind.JSX
      : filePath.endsWith('.js') || filePath.endsWith('.mjs') || filePath.endsWith('.cjs')
        ? ts.ScriptKind.JS
        : ts.ScriptKind.TS;

  const sf = ts.createSourceFile(filePath, content, ts.ScriptTarget.Latest, true, scriptKind);
  const localHelpers = new Set<string>();
  const exported = new Map<string, ExportedHelperInfo>();

  const registerIfExported = (name: string, bodyNode: ts.Node, defLine: number) => {
    const info = inspectAssertionBody(sf, bodyNode, localHelpers);
    if (info.hasAnyAssertion) {
      localHelpers.add(name);
    }
    exported.set(name, {
      name,
      line: defLine,
      hasAnyAssertion: info.hasAnyAssertion,
      hasStrictAssertion: info.hasStrictAssertion,
      weakAssertionLines: info.weakAssertionLines,
    });
  };

  for (const stmt of sf.statements) {
    if (ts.isFunctionDeclaration(stmt) && stmt.name && stmt.body) {
      registerIfExported(stmt.name.text, stmt.body, getLine(sf, stmt.getStart(sf)));
    } else if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (
          ts.isIdentifier(decl.name) &&
          decl.initializer &&
          (ts.isArrowFunction(decl.initializer) || ts.isFunctionExpression(decl.initializer))
        ) {
          registerIfExported(decl.name.text, decl.initializer.body, getLine(sf, decl.getStart(sf)));
        }
      }
    } else if (
      ts.isExpressionStatement(stmt) &&
      ts.isBinaryExpression(stmt.expression) &&
      stmt.expression.operatorToken.kind === ts.SyntaxKind.EqualsToken
    ) {
      const leftText = stmt.expression.left.getText(sf);
      if (leftText === 'module.exports' && ts.isObjectLiteralExpression(stmt.expression.right)) {
        for (const prop of stmt.expression.right.properties) {
          if (ts.isShorthandPropertyAssignment(prop)) {
            continue;
          }
          if (ts.isPropertyAssignment(prop) && ts.isIdentifier(prop.name)) {
            const init = prop.initializer;
            if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) {
              registerIfExported(prop.name.text, init.body, getLine(sf, prop.getStart(sf)));
            } else if (ts.isIdentifier(init) && exported.has(init.text)) {
              const existing = exported.get(init.text)!;
              exported.set(prop.name.text, { ...existing, name: prop.name.text });
            }
          } else if (ts.isMethodDeclaration(prop) && ts.isIdentifier(prop.name) && prop.body) {
            registerIfExported(prop.name.text, prop.body, getLine(sf, prop.getStart(sf)));
          }
        }
      }
    }
  }

  return exported;
}
