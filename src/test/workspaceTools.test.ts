import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, test } from 'node:test';
import { resolveSafePath } from '../tools/pathUtils.js';
import { createWorkspaceTools } from '../tools/workspaceTools.js';

let tempDir: string;

before(async () => {
  tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mac-ws-test-'));
});

after(async () => {
  await fs.rm(tempDir, { recursive: true, force: true });
});

test('resolveSafePath blocks parent directory traversal and external paths', () => {
  const inside = resolveSafePath(tempDir, 'src/index.ts');
  assert.equal(inside, path.join(tempDir, 'src', 'index.ts'));

  assert.throws(() => resolveSafePath(tempDir, '../escape.txt'), /Access denied/);
  assert.throws(() => resolveSafePath(tempDir, path.resolve(tempDir, '..', 'sibling', 'file.txt')), /Access denied/);
});

test('workspace tools read, write, edit, search, and respect approval denial', async () => {
  const tools = new Map(createWorkspaceTools().map((t) => [t.declaration.name!, t]));

  const denied = await tools.get('write_file')!.execute(
    { path: 'hello.txt', content: 'blocked' },
    { rootDir: tempDir, agentId: 'test', requestApproval: async () => false }
  );
  assert.match(String(denied.error), /declined/i);

  const written = await tools.get('write_file')!.execute(
    { path: 'src/greet.ts', content: 'export function greet(name: string) {\n  return `Hi ${name}`;\n}\n' },
    { rootDir: tempDir, agentId: 'test', requestApproval: async () => true }
  );
  assert.equal(written.written, 'src/greet.ts');

  const edited = await tools.get('edit_file')!.execute(
    { path: 'src/greet.ts', target: 'Hi ${name}', replacement: 'Hello ${name}' },
    { rootDir: tempDir, agentId: 'test', requestApproval: async () => true }
  );
  assert.equal(edited.edited, 'src/greet.ts');

  const read = await tools.get('read_file')!.execute(
    { path: 'src/greet.ts', startLine: 1, endLine: 10 },
    { rootDir: tempDir, agentId: 'test' }
  );
  assert.match(String(read.content), /Hello \$\{name\}/);

  const search = await tools.get('search_text')!.execute(
    { query: 'Hello' },
    { rootDir: tempDir, agentId: 'test' }
  );
  assert.equal(search.count, 1);

  const listed = await tools.get('list_files')!.execute({}, { rootDir: tempDir, agentId: 'test' });
  assert.ok((listed.entries as string[]).includes('src/greet.ts'));
});
