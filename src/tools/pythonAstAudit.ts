import { execFile, spawn } from 'node:child_process';
import * as os from 'node:os';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface PythonAstFinding {
  category: 'vacuous_test' | 'swallowed_error' | 'stub_placeholder' | 'hallucinated_dependency';
  severity: 'high' | 'medium';
  line: number;
  message: string;
  snippet?: string;
}

const PYTHON_AST_SCRIPT = `
import ast, json, sys

is_test = sys.argv[1] == '1'
src = sys.stdin.read()

try:
    tree = ast.parse(src, filename='<stdin>')
except SyntaxError:
    print(json.dumps({"parsed": False, "findings": []}))
    sys.exit(0)

findings = []

def has_assertion(node):
    for child in ast.walk(node):
        if isinstance(child, ast.Assert):
            return True
        if isinstance(child, ast.Call):
            fn = child.func
            name = fn.id if isinstance(fn, ast.Name) else (fn.attr if isinstance(fn, ast.Attribute) else '')
            if name.startswith('assert') or name in ('raises', 'warns', 'deprecated_call', 'fail'):
                return True
    return False

def is_optional_import_try(try_node):
    for h in try_node.handlers:
        if h.type is None:
            continue
        names = [t.id for t in ast.walk(h.type) if isinstance(t, ast.Name)]
        if any(n in ('ImportError', 'ModuleNotFoundError') for n in names):
            return True
    return False

optional_import_lines = set()
for node in ast.walk(tree):
    if isinstance(node, ast.Try) and is_optional_import_try(node):
        for stmt in node.body:
            for sub in ast.walk(stmt):
                if isinstance(sub, (ast.Import, ast.ImportFrom)) and hasattr(sub, 'lineno'):
                    optional_import_lines.add(sub.lineno)

imports = []
for node in ast.walk(tree):
    if isinstance(node, ast.Import):
        if node.lineno not in optional_import_lines:
            for alias in node.names:
                imports.append({"module": alias.name.split('.')[0], "line": node.lineno, "relative": False})
    elif isinstance(node, ast.ImportFrom):
        if node.lineno not in optional_import_lines:
            if node.level and node.level > 0:
                continue
            if node.module:
                imports.append({"module": node.module.split('.')[0], "line": node.lineno, "relative": False})

    elif isinstance(node, ast.ExceptHandler):
        if len(node.body) == 1:
            stmt = node.body[0]
            is_pass = isinstance(stmt, ast.Pass)
            is_ellipsis = isinstance(stmt, ast.Expr) and isinstance(stmt.value, ast.Constant) and stmt.value.value is Ellipsis
            if is_pass or is_ellipsis:
                findings.append({
                    "category": "swallowed_error",
                    "severity": "high",
                    "line": node.lineno,
                    "message": "Python except block silently swallows exceptions with pass/ellipsis."
                })

    elif isinstance(node, ast.Raise) and node.exc is not None:
        exc = node.exc
        exc_name = ''
        if isinstance(exc, ast.Name):
            exc_name = exc.id
        elif isinstance(exc, ast.Call) and isinstance(exc.func, ast.Name):
            exc_name = exc.func.id
        if exc_name == 'NotImplementedError' and not is_test:
            findings.append({
                "category": "stub_placeholder",
                "severity": "high",
                "line": node.lineno,
                "message": "Unimplemented NotImplementedError stub left in source code."
            })

    elif isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
        if is_test and node.name.startswith('test_'):
            if not has_assertion(node):
                findings.append({
                    "category": "vacuous_test",
                    "severity": "high",
                    "line": node.lineno,
                    "message": f'Python test "{node.name}" contains no assertions.'
                })
        elif not is_test and not node.name.startswith('_'):
            body = node.body
            if body and isinstance(body[0], ast.Expr) and isinstance(body[0].value, ast.Constant) and isinstance(body[0].value.value, str):
                body = body[1:]
            if len(body) == 1:
                only = body[0]
                if isinstance(only, ast.Pass) or (isinstance(only, ast.Expr) and isinstance(only.value, ast.Constant) and only.value.value is Ellipsis):
                    findings.append({
                        "category": "stub_placeholder",
                        "severity": "medium",
                        "line": node.lineno,
                        "message": f'Function "{node.name}" is a pass/... stub.'
                    })

    elif is_test and isinstance(node, ast.Assert):
        if isinstance(node.test, ast.Constant) and node.test.value is True:
            findings.append({
                "category": "vacuous_test",
                "severity": "high",
                "line": node.lineno,
                "message": 'Tautological "assert True" always passes.'
            })

print(json.dumps({"parsed": True, "imports": imports, "findings": findings}))
`;

let cachedPythonBin: string | null | undefined;

async function findPythonBinary(): Promise<string | null> {
  if (cachedPythonBin !== undefined) {
    return cachedPythonBin;
  }
  for (const bin of process.platform === 'win32' ? ['python', 'python3'] : ['python3', 'python']) {
    try {
      await execFileAsync(bin, ['-I', '--version'], {
        cwd: os.tmpdir(),
        timeout: 2500,
        windowsHide: true,
      });
      cachedPythonBin = bin;
      return bin;
    } catch {
      // Try next
    }
  }
  cachedPythonBin = null;
  return null;
}

/**
 * Parses Python source using Python's built-in `ast` module in isolated mode (`-I`),
 * passing file contents over stdin from a temp cwd so workspace code or modules are never imported/executed.
 */
export async function analyzePythonWithAst(
  content: string,
  isTest: boolean,
  timeoutMs = 5000
): Promise<{
  parsed: boolean;
  imports: Array<{ module: string; line: number }>;
  findings: PythonAstFinding[];
} | null> {
  const pythonBin = await findPythonBinary();
  if (!pythonBin) {
    return null;
  }

  return new Promise((resolve) => {
    const child = spawn(pythonBin, ['-I', '-c', PYTHON_AST_SCRIPT, isTest ? '1' : '0'], {
      cwd: os.tmpdir(),
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let stdout = '';
    let settled = false;
    const finish = (val: { parsed: boolean; imports: Array<{ module: string; line: number }>; findings: PythonAstFinding[] } | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(val);
    };

    const timer = setTimeout(() => {
      child.kill();
      finish(null);
    }, timeoutMs);

    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.on('error', () => finish(null));
    child.on('close', (code) => {
      if (code !== 0) {
        finish(null);
        return;
      }
      try {
        const data = JSON.parse(stdout) as {
          parsed: boolean;
          imports?: Array<{ module: string; line: number }>;
          findings?: PythonAstFinding[];
        };
        if (!data.parsed) {
          finish(null);
          return;
        }
        finish({
          parsed: true,
          imports: data.imports ?? [],
          findings: data.findings ?? [],
        });
      } catch {
        finish(null);
      }
    });

    child.stdin.on('error', () => {
      // Ignore broken pipe if child exited early
    });
    child.stdin.end(content, 'utf8');
  });
}
