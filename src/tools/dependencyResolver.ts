import * as fs from 'node:fs/promises';
import { builtinModules } from 'node:module';
import * as path from 'node:path';

export const NODE_BUILTINS = new Set<string>([
  ...builtinModules,
  ...builtinModules.map((m) => (m.startsWith('node:') ? m.slice(5) : `node:${m}`)),
  'vscode',
  'bun',
  'bun:test',
  'bun:sqlite',
  'bun:ffi',
]);

export function isRuntimeBuiltinSpecifier(specifier: string): boolean {
  if (NODE_BUILTINS.has(specifier) || NODE_BUILTINS.has(extractPackageRoot(specifier))) {
    return true;
  }
  return (
    specifier.startsWith('node:') ||
    specifier.startsWith('bun:') ||
    specifier.startsWith('deno:') ||
    specifier.startsWith('jsr:') ||
    specifier.startsWith('npm:') ||
    specifier.startsWith('https://deno.land/')
  );
}

export const PYTHON_STDLIB = new Set([
  'abc', 'argparse', 'asyncio', 'base64', 'bisect', 'collections', 'concurrent',
  'contextlib', 'copy', 'csv', 'ctypes', 'dataclasses', 'datetime', 'decimal',
  'difflib', 'email', 'enum', 'errno', 'fnmatch', 'fractions', 'functools',
  'gc', 'getpass', 'glob', 'gzip', 'hashlib', 'heapq', 'hmac', 'html', 'http',
  'importlib', 'inspect', 'io', 'ipaddress', 'itertools', 'json', 'logging',
  'math', 'mimetypes', 'multiprocessing', 'operator', 'os', 'pathlib', 'pdb',
  'pickle', 'platform', 'pprint', 'queue', 'random', 're', 'secrets', 'shlex',
  'shutil', 'signal', 'socket', 'sqlite3', 'ssl', 'stat', 'statistics',
  'string', 'struct', 'subprocess', 'sys', 'tempfile', 'textwrap', 'threading',
  'time', 'timeit', 'traceback', 'types', 'typing', 'unicodedata', 'unittest',
  'urllib', 'uuid', 'warnings', 'weakref', 'xml', 'zipfile', 'zlib',
]);

/**
 * Common Python import names whose PyPI package name differs.
 */
export const PYTHON_IMPORT_TO_PACKAGES: Record<string, string[]> = {
  yaml: ['pyyaml'],
  cv2: ['opencv_python', 'opencv_python_headless', 'opencv_contrib_python'],
  pil: ['pillow'],
  bs4: ['beautifulsoup4'],
  sklearn: ['scikit_learn'],
  skimage: ['scikit_image'],
  dotenv: ['python_dotenv'],
  jwt: ['pyjwt'],
  dateutil: ['python_dateutil'],
  crypto: ['pycryptodome', 'pycryptodomex'],
  git: ['gitpython'],
  fitz: ['pymupdf'],
  openssl: ['pyopenssl'],
  grpc: ['grpcio'],
  serial: ['pyserial'],
  usb: ['pyusb'],
  magic: ['python_magic', 'python_magic_bin'],
  jose: ['python_jose'],
  multipart: ['python_multipart'],
  wx: ['wxpython'],
  docx: ['python_docx'],
  pptx: ['python_pptx'],
  ldap: ['python_ldap'],
  nacl: ['pynacl'],
  attr: ['attrs'],
  google: ['google_genai', 'google_cloud_storage', 'google_api_python_client', 'protobuf'],
};

export interface NpmWorkspaceManifests {
  hasPackageJson: boolean;
  deps: Set<string>;
  internalImports: Set<string>;
  aliasPrefixes: string[];
}

export interface PythonWorkspaceManifests {
  hasManifest: boolean;
  deps: Set<string>;
}

function stripJsonComments(raw: string): string {
  return raw
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '')
    .replace(/,\s*([}\]])/g, '$1');
}

export function extractPackageRoot(specifier: string): string {
  if (specifier.startsWith('@')) {
    const parts = specifier.split('/');
    return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : specifier;
  }
  return specifier.split('/')[0];
}

export async function loadDeclaredNpmManifests(
  rootDir: string,
  allRelFiles: string[]
): Promise<NpmWorkspaceManifests> {
  const deps = new Set<string>();
  const internalImports = new Set<string>();
  const aliasPrefixes: string[] = [];
  let hasPackageJson = false;

  const pkgFiles = allRelFiles.filter((f) => f === 'package.json' || f.endsWith('/package.json'));
  for (const rel of pkgFiles) {
    try {
      const raw = await fs.readFile(path.join(rootDir, rel), 'utf8');
      const pkg = JSON.parse(raw) as {
        name?: string;
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
        peerDependencies?: Record<string, string>;
        optionalDependencies?: Record<string, string>;
        imports?: Record<string, unknown>;
      };
      hasPackageJson = true;
      if (pkg.name) {
        deps.add(pkg.name);
      }
      for (const group of [
        pkg.dependencies,
        pkg.devDependencies,
        pkg.peerDependencies,
        pkg.optionalDependencies,
      ]) {
        if (group) {
          for (const key of Object.keys(group)) {
            deps.add(key);
          }
        }
      }
      if (pkg.imports) {
        for (const key of Object.keys(pkg.imports)) {
          internalImports.add(key.replace(/\*.*$/, ''));
        }
      }
    } catch {
      // Ignore malformed package.json
    }
  }

  const tsOrJsConfigs = allRelFiles.filter(
    (f) =>
      f === 'tsconfig.json' ||
      f === 'jsconfig.json' ||
      f.endsWith('/tsconfig.json') ||
      f.endsWith('/jsconfig.json')
  );
  for (const rel of tsOrJsConfigs) {
    try {
      const raw = await fs.readFile(path.join(rootDir, rel), 'utf8');
      const parsed = JSON.parse(stripJsonComments(raw)) as {
        compilerOptions?: { paths?: Record<string, string[]> };
      };
      const pathsObj = parsed.compilerOptions?.paths;
      if (pathsObj) {
        for (const key of Object.keys(pathsObj)) {
          aliasPrefixes.push(key.replace(/\*.*$/, ''));
        }
      }
    } catch {
      // Fall back to regex alias scan if non-standard JSON
      try {
        const raw = await fs.readFile(path.join(rootDir, rel), 'utf8');
        for (const m of raw.matchAll(/"([^"*]+)\*"\s*:/g)) {
          aliasPrefixes.push(m[1]);
        }
      } catch {
        // Ignore
      }
    }
  }

  const bundlerConfigs = allRelFiles.filter((f) =>
    /(^|\/)(vite|webpack)\.config\.[cm]?[jt]s$/i.test(f)
  );
  for (const rel of bundlerConfigs) {
    try {
      const raw = await fs.readFile(path.join(rootDir, rel), 'utf8');
      for (const m of raw.matchAll(/['"]([^'"\s]+)['"]\s*:\s*(?:path\.resolve|fileURLToPath|new URL)/g)) {
        aliasPrefixes.push(m[1]);
      }
    } catch {
      // Ignore
    }
  }

  return { hasPackageJson, deps, internalImports, aliasPrefixes };
}

function normalizePyName(name: string): string {
  return name.trim().toLowerCase().replace(/-/g, '_');
}

export async function loadDeclaredPythonManifests(
  rootDir: string,
  allRelFiles: string[]
): Promise<PythonWorkspaceManifests> {
  const deps = new Set<string>();
  let hasManifest = false;

  for (const rel of allRelFiles) {
    if (rel.endsWith('.py')) {
      deps.add(normalizePyName(path.basename(rel, '.py')));
      const segments = rel.split('/');
      for (const seg of segments.slice(0, -1)) {
        if (seg && seg !== 'src' && seg !== 'lib') {
          deps.add(normalizePyName(seg));
        }
      }
      // Support src/<package>/... layout and namespace packages
      if (segments[0] === 'src' && segments.length >= 3) {
        deps.add(normalizePyName(segments[1]));
      }
    }
  }

  const reqFiles = allRelFiles.filter((f) => /(^|\/)requirements[^/]*\.txt$/i.test(f));
  for (const rel of reqFiles) {
    try {
      const raw = await fs.readFile(path.join(rootDir, rel), 'utf8');
      hasManifest = true;
      for (const line of raw.split(/\r?\n/)) {
        const clean = line.replace(/#.*$/, '').trim();
        if (!clean || clean.startsWith('-')) {
          continue;
        }
        const m = clean.match(/^([a-zA-Z0-9_.-]+)/);
        if (m) {
          deps.add(normalizePyName(m[1]));
        }
      }
    } catch {
      // Ignore
    }
  }

  for (const rel of allRelFiles.filter((f) => f === 'pyproject.toml' || f.endsWith('/pyproject.toml'))) {
    try {
      const raw = await fs.readFile(path.join(rootDir, rel), 'utf8');
      hasManifest = true;
      // PEP 621 / uv / dependency-groups quoted entries
      for (const m of raw.matchAll(/["']([a-zA-Z0-9_.-]+)(?:[<>=!~;\s\["']|$)/g)) {
        deps.add(normalizePyName(m[1]));
      }
      // Poetry table keys: [tool.poetry.dependencies] / [tool.poetry.group.*.dependencies]
      let inPoetryDeps = false;
      for (const line of raw.split(/\r?\n/)) {
        const section = line.match(/^\s*\[([^\]]+)\]/);
        if (section) {
          inPoetryDeps = /tool\.poetry\.(?:.*dependencies)/i.test(section[1]);
          continue;
        }
        if (inPoetryDeps) {
          const kv = line.match(/^\s*([a-zA-Z0-9_.-]+)\s*=/);
          if (kv && kv[1].toLowerCase() !== 'python') {
            deps.add(normalizePyName(kv[1]));
          }
        }
      }
    } catch {
      // Ignore
    }
  }

  for (const rel of allRelFiles.filter((f) => f === 'Pipfile' || f.endsWith('/Pipfile'))) {
    try {
      const raw = await fs.readFile(path.join(rootDir, rel), 'utf8');
      hasManifest = true;
      let inPackages = false;
      for (const line of raw.split(/\r?\n/)) {
        const section = line.match(/^\s*\[([^\]]+)\]/);
        if (section) {
          inPackages = /^(?:dev-)?packages$/i.test(section[1]);
          continue;
        }
        if (inPackages) {
          const kv = line.match(/^\s*([a-zA-Z0-9_.-]+)\s*=/);
          if (kv) {
            deps.add(normalizePyName(kv[1]));
          }
        }
      }
    } catch {
      // Ignore
    }
  }

  for (const rel of allRelFiles.filter((f) => f === 'setup.py' || f === 'setup.cfg')) {
    try {
      const raw = await fs.readFile(path.join(rootDir, rel), 'utf8');
      hasManifest = true;
      for (const m of raw.matchAll(/['"]([a-zA-Z0-9_.-]+)(?:[<>=!~;\s\['"]|$)/g)) {
        deps.add(normalizePyName(m[1]));
      }
    } catch {
      // Ignore
    }
  }

  return { hasManifest, deps };
}

export function isPythonModuleDeclared(mod: string, declaredDeps: Set<string>): boolean {
  if (PYTHON_STDLIB.has(mod)) {
    return true;
  }
  const normalized = normalizePyName(mod);
  if (declaredDeps.has(normalized)) {
    return true;
  }
  const aliases = PYTHON_IMPORT_TO_PACKAGES[normalized];
  if (aliases && aliases.some((pkg) => declaredDeps.has(pkg))) {
    return true;
  }
  return false;
}

export async function loadNpmRegistryOverrides(rootDir: string): Promise<{
  customDefaultRegistry?: string;
  scopedRegistries: Map<string, string>;
}> {
  const scopedRegistries = new Map<string, string>();
  let customDefaultRegistry: string | undefined;

  try {
    const raw = await fs.readFile(path.join(rootDir, '.npmrc'), 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const clean = line.replace(/#.*$/, '').trim();
      if (!clean) continue;
      const scopeMatch = clean.match(/^(@[^:]+):registry\s*=\s*(\S+)/);
      if (scopeMatch) {
        scopedRegistries.set(scopeMatch[1], scopeMatch[2].replace(/\/+$/, ''));
        continue;
      }
      const defaultMatch = clean.match(/^registry\s*=\s*(\S+)/);
      if (defaultMatch && !defaultMatch[1].includes('registry.npmjs.org')) {
        customDefaultRegistry = defaultMatch[1].replace(/\/+$/, '');
      }
    }
  } catch {
    // No .npmrc
  }

  return { customDefaultRegistry, scopedRegistries };
}

const REGISTRY_EXISTS_CACHE = new Map<string, { exists: boolean | null; expiresAt: number }>();
const REGISTRY_CACHE_TTL_MS = 15 * 60 * 1000;

export function clearRegistryCheckCache(): void {
  REGISTRY_EXISTS_CACHE.clear();
}

export async function checkPackageExistsInRegistry(
  ecosystem: 'npm' | 'pypi',
  pkgName: string,
  fetchFn: typeof fetch = fetch,
  registryOverrides?: { customDefaultRegistry?: string; scopedRegistries?: Map<string, string> }
): Promise<{ exists: boolean | null; isPrivateOrScoped: boolean }> {
  const isScopedNpm = ecosystem === 'npm' && pkgName.startsWith('@');
  const scope = isScopedNpm ? pkgName.split('/')[0] : undefined;
  const scopedReg = scope ? registryOverrides?.scopedRegistries?.get(scope) : undefined;

  if (ecosystem === 'npm' && (scopedReg || registryOverrides?.customDefaultRegistry)) {
    // Private/custom registry configured in .npmrc — do not leak package names to public registry
    return { exists: null, isPrivateOrScoped: true };
  }

  const cacheKey = `${ecosystem}:${pkgName}`;
  const cached = REGISTRY_EXISTS_CACHE.get(cacheKey);
  if (cached && cached.expiresAt > Date.now() && fetchFn === fetch) {
    return { exists: cached.exists, isPrivateOrScoped: isScopedNpm };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3000);
  try {
    const url =
      ecosystem === 'npm'
        ? `https://registry.npmjs.org/${encodeURIComponent(pkgName)}`
        : `https://pypi.org/pypi/${encodeURIComponent(pkgName)}/json`;
    const res = await fetchFn(url, { method: 'HEAD', signal: controller.signal });
    let exists: boolean | null = null;
    if (res.status === 404) {
      exists = false;
    } else if (res.ok) {
      exists = true;
    }
    if (fetchFn === fetch && exists !== null) {
      REGISTRY_EXISTS_CACHE.set(cacheKey, { exists, expiresAt: Date.now() + REGISTRY_CACHE_TTL_MS });
    }
    return { exists, isPrivateOrScoped: isScopedNpm };
  } catch {
    return { exists: null, isPrivateOrScoped: isScopedNpm };
  } finally {
    clearTimeout(timer);
  }
}
