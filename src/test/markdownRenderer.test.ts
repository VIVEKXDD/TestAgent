import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as vm from 'node:vm';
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
  assert.match(html, /<ul>[\s\S]*<li>Inspected <a [^>]*data-file="package\.json"[^>]*><code>package\.json<\/code><\/a>/);
  assert.match(html, /<a href="#" class="file-link" data-file="src\/lib\/actions\.ts"[^>]*><code>src\/lib\/actions\.ts<\/code><\/a>/);
  assert.match(html, /<pre class="md-pre" data-lang="ts"><code>const x = 1 &lt; 2 &amp;&amp; true;<\/code><\/pre>/);
  assert.ok(!html.includes('**'));
  assert.ok(!html.includes('###'));
});

test('renderMarkdownToHtml turns file:line, #L ranges, and file:// links into clickable file links without matching version numbers', () => {
  const sample = [
    '- **[HIGH / swallowed_error]** `src/lib/actions.ts:42-48`: Empty catch block.',
    '- Look at tests/test_mod.py#L12 and [auth](file:///src/auth.ts#L5-L9).',
    '- Version 2.1.0 and score 8.5/10 should stay plain text.',
  ].join('\n');

  const html = renderMarkdownToHtml(sample);
  assert.match(html, /data-file="src\/lib\/actions\.ts" data-line="42" data-end-line="48"/);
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
});
