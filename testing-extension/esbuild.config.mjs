import * as esbuild from 'esbuild';

await esbuild.build({
  entryPoints: ['testing-extension/src/extension.ts'],
  bundle: true,
  format: 'cjs',
  minify: false,
  sourcemap: true,
  sourcesContent: false,
  platform: 'node',
  target: 'node20',
  outfile: 'testing-extension/dist/extension.js',
  external: ['vscode'],
  logLevel: 'info',
});
