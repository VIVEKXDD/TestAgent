import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import * as vm from 'node:vm';
import { resolveWorkspaceFilePath } from '../ui/fileLocationResolver.js';
import { renderMarkdownToHtml } from '../ui/markdownRenderer.js';
import { getWebviewHtml } from '../ui/webviewHtml.js';

test('renderMarkdownToHtml renders headings, nested lists, bold, and code cleanly without raw asterisks', () => {
  const sample = [
    '### Test Runner Detection & Diagnostic Summary',
    '',
    '1. **Test Runner Detection**:',
    '   - Inspected `package.json` and workspace structure.',
    '2. **Diagnostics (`npm run typecheck`)**:',
    '   - **Missing Module (`natural`)**: `src/lib/actions.ts` failed.',
    '',
    '```ts',
    'const x = 1 < 2 && true;',
    '```',
  ].join('\n');

  const html = renderMarkdownToHtml(sample);
  assert.match(html, /<h4>Test Runner Detection &amp; Diagnostic Summary<\/h4>/);
  assert.match(html, /<ol>[\s\S]*<li><strong>Test Runner Detection<\/strong>:/);
  assert.match(html, /<ul>[\s\S]*<li>Inspected <a [^>]*data-file="package\.json"[^>]*><span class="file-name">package\.json<\/span><\/a>/);
  assert.match(html, /<a href="#" class="file-link" data-file="src\/lib\/actions\.ts"[^>]*><span class="file-name">actions\.ts<\/span><\/a>/);
  assert.match(html, /<pre class="md-pre" data-lang="ts"><code>const x = 1 &lt; 2 &amp;&amp; true;<\/code><\/pre>/);
  assert.ok(!html.includes('**'));
  assert.ok(!html.includes('###'));
});

test('renderMarkdownToHtml turns file:line, #L ranges, and file:// links into short basename :line chips while keeping full path in data-file and title', () => {
  const sample = [
    '- Issue in (brandbid/apps/web/components/PromoImage.tsx:11).',
    '- **[HIGH / swallowed_error]** `src/lib/actions.ts:42-48`: Empty catch block.',
    '- Look at tests/test_mod.py#L12 and [auth](file:///src/auth.ts#L5-L9).',
    '- Version 2.1.0 and score 8.5/10 should stay plain text.',
  ].join('\n');

  const html = renderMarkdownToHtml(sample);
  assert.match(
    html,
    /\(<a href="#" class="file-link" data-file="brandbid\/apps\/web\/components\/PromoImage\.tsx" data-line="11" title="Open brandbid\/apps\/web\/components\/PromoImage\.tsx at line 11"><span class="file-name">PromoImage\.tsx<\/span> <span class="file-line">:11<\/span><\/a>\)\./
  );
  assert.match(html, /data-file="src\/lib\/actions\.ts" data-line="42" data-end-line="48"/);
  assert.match(html, /<span class="file-name">actions\.ts<\/span> <span class="file-line">:42-48<\/span>/);
  assert.match(html, /data-file="tests\/test_mod\.py" data-line="12"/);
  assert.match(html, /data-file="src\/auth\.ts" data-line="5" data-end-line="9"/);
  assert.ok(!html.includes('data-file="2.1.0"'));
  assert.ok(!html.includes('data-file="8.5"'));
});

test('renderMarkdownToHtml escapes raw HTML and blocks unsafe javascript links', () => {
  const dirty = '<script>alert(1)</script> [click](javascript:alert(1)) [docs](https://example.com)';
  const html = renderMarkdownToHtml(dirty);
  assert.ok(!html.includes('<script>'));
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.ok(!html.includes('href="javascript:'));
  assert.match(html, /<a href="https:\/\/example\.com" target="_blank" rel="noopener noreferrer">docs<\/a>/);
});

test('getWebviewHtml produces syntactically valid webview script with copy button support', () => {
  const html = getWebviewHtml('test-nonce', 'vscode-webview://test');
  const match = html.match(/<script nonce="test-nonce">([\s\S]*?)<\/script>/);
  assert.ok(match, 'Expected webview script tag');
  assert.doesNotThrow(() => new vm.Script(match[1]));
  assert.match(html, /createCopyButton/);
  assert.match(html, /copyText/);
  assert.match(html, /\.msg a\.file-link/);
  assert.match(html, /inlineOnly:\s*true/);
});

test('renderMarkdownToHtml highlights file locations across user prompts, line:col, bold/quoted, and phrase syntax', () => {
  const promptHtml = renderMarkdownToHtml(
    'Check brandbid/apps/web/components/PromoImage.tsx:11\nand deploy/supabase/setup.test.ts line 15',
    { inlineOnly: true }
  );
  assert.match(
    promptHtml,
    /<a href="#" class="file-link" data-file="brandbid\/apps\/web\/components\/PromoImage\.tsx" data-line="11"[^>]*><span class="file-name">PromoImage\.tsx<\/span> <span class="file-line">:11<\/span><\/a>/
  );
  assert.match(
    promptHtml,
    /<a href="#" class="file-link" data-file="deploy\/supabase\/setup\.test\.ts" data-line="15"[^>]*><span class="file-name">setup\.test\.ts<\/span> <span class="file-line">:15<\/span><\/a>/
  );
  assert.ok(promptHtml.includes('\n'), 'User prompt newlines should stay intact for pre-wrap');

  const formats = renderMarkdownToHtml(
    [
      '- TypeScript error at src/api/handler.ts:42:15 and **apps/web/page.tsx:9**',
      '- Quoted "deploy/supabase/setup.test.ts:12" and [deploy/supabase/setup.test.ts](file:///c%3A/repo/deploy/supabase/setup.test.ts#L19)',
      '- Windows TSC `src/index.mts(7,3)` and `deploy/supabase/setup.test.ts`',
    ].join('\n')
  );
  assert.match(formats, /data-file="src\/api\/handler\.ts" data-line="42"/);
  assert.match(formats, /data-file="apps\/web\/page\.tsx" data-line="9"/);
  assert.match(formats, /data-file="deploy\/supabase\/setup\.test\.ts" data-line="12"/);
  assert.match(formats, /data-file="c:\/repo\/deploy\/supabase\/setup\.test\.ts" data-line="19"/);
  assert.match(formats, /data-file="src\/index\.mts" data-line="7"/);
});

test('resolveWorkspaceFilePath resolves nested monorepos, duplicated root prefixes, subfolder workspaces, multi-root, and missing files generally', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'mac-loc-'));
  try {
    const repoRoot = path.join(tmp, 'Brandbid');
    const secondRoot = path.join(tmp, 'SharedPkg');
    await fs.mkdir(path.join(repoRoot, 'apps', 'api', 'deploy', 'supabase'), { recursive: true });
    await fs.mkdir(path.join(repoRoot, 'apps', 'web', 'components'), { recursive: true });
    await fs.mkdir(path.join(secondRoot, 'src'), { recursive: true });

    const setupAbs = path.join(repoRoot, 'apps', 'api', 'deploy', 'supabase', 'setup.test.ts');
    const promoAbs = path.join(repoRoot, 'apps', 'web', 'components', 'PromoImage.tsx');
    const sharedAbs = path.join(secondRoot, 'src', 'utils.ts');
    await fs.writeFile(setupAbs, 'export {};\n', 'utf8');
    await fs.writeFile(promoAbs, 'export {};\n', 'utf8');
    await fs.writeFile(sharedAbs, 'export {};\n', 'utf8');

    // 1. Subfolder monorepo missing leading `apps/api/` prefix
    const nested = await resolveWorkspaceFilePath([repoRoot], 'deploy/supabase/setup.test.ts');
    assert.equal(nested.status, 'resolved');
    if (nested.status === 'resolved') {
      assert.equal(path.resolve(nested.match.absPath), path.resolve(setupAbs));
    }

    // 2. Duplicated root folder name (`brandbid/apps/web/components/PromoImage.tsx`)
    const prefixed = await resolveWorkspaceFilePath([repoRoot], 'brandbid/apps/web/components/PromoImage.tsx');
    assert.equal(prefixed.status, 'resolved');
    if (prefixed.status === 'resolved') {
      assert.equal(path.resolve(prefixed.match.absPath), path.resolve(promoAbs));
    }

    // 3. Opened subfolder (`Brandbid/apps/web`) resolving parent-relative path (`apps/web/components/PromoImage.tsx`)
    const subOpen = await resolveWorkspaceFilePath([path.join(repoRoot, 'apps', 'web')], 'apps/web/components/PromoImage.tsx');
    assert.equal(subOpen.status, 'resolved');
    if (subOpen.status === 'resolved') {
      assert.equal(path.resolve(subOpen.match.absPath), path.resolve(promoAbs));
    }

    // 4. Multi-root workspace resolution into second folder
    const multiRoot = await resolveWorkspaceFilePath([repoRoot, secondRoot], 'src/utils.ts');
    assert.equal(multiRoot.status, 'resolved');
    if (multiRoot.status === 'resolved') {
      assert.equal(path.resolve(multiRoot.match.absPath), path.resolve(sharedAbs));
    }

    // 5. file:// URI inside workspace
    const fileUri = `file:///${promoAbs.replace(/\\/g, '/').replace(/^([a-zA-Z]):/, '$1%3A')}:11`;
    const fromUri = await resolveWorkspaceFilePath([repoRoot], fileUri);
    assert.equal(fromUri.status, 'resolved');
    if (fromUri.status === 'resolved') {
      assert.equal(path.resolve(fromUri.match.absPath), path.resolve(promoAbs));
    }

    // 6. Ambiguous tie across two packages with same suffix
    await fs.mkdir(path.join(repoRoot, 'packages', 'a'), { recursive: true });
    await fs.mkdir(path.join(repoRoot, 'packages', 'b'), { recursive: true });
    await fs.writeFile(path.join(repoRoot, 'packages', 'a', 'config.ts'), '', 'utf8');
    await fs.writeFile(path.join(repoRoot, 'packages', 'b', 'config.ts'), '', 'utf8');
    const amb = await resolveWorkspaceFilePath([repoRoot], 'config.ts');
    assert.equal(amb.status, 'ambiguous');
    if (amb.status === 'ambiguous') {
      assert.equal(amb.candidates.length, 2);
    }

    // 7. Nonexistent file returns clean not_found
    const missing = await resolveWorkspaceFilePath([repoRoot], 'does/not/exist.ts');
    assert.equal(missing.status, 'not_found');
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});
