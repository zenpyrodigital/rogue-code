import assert from 'node:assert/strict';
import { mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { test } from 'node:test';
import { clearFetchCache, htmlToText, validateUrl, webFetch } from '../src/fetch.js';
import { globApp, globToRegExp, grepApp } from '../src/tools.js';
import { tmp } from './helpers.js';

test('globToRegExp and globApp match patterns and sort newest-first', () => {
  assert.equal(globToRegExp('src/**/*.ts').test('src/a/b.ts'), true);
  assert.equal(globToRegExp('src/**/*.ts').test('src/index.ts'), true);
  assert.equal(globToRegExp('*.{ts,tsx}').test('app.tsx'), true);

  const root = tmp();
  mkdirSync(join(root, 'src', 'sub'), { recursive: true });
  writeFileSync(join(root, 'src', 'old.ts'), 'export const a = 1;');
  writeFileSync(join(root, 'src', 'sub', 'new.ts'), 'export const b = 2;');
  writeFileSync(join(root, 'README.md'), '# hi');
  const older = new Date(Date.now() - 60_000);
  utimesSync(join(root, 'src', 'old.ts'), older, older);

  const { files, truncated } = globApp(root, '**/*.ts');
  assert.equal(truncated, false);
  assert.deepEqual(files, ['src/sub/new.ts', 'src/old.ts']);
  assert.throws(() => globApp(root, '*.ts', '../'), /outside/);
});

test('grepApp supports regex, content/files/count modes, glob filter, context, and pagination', () => {
  const root = tmp();
  mkdirSync(join(root, 'src'), { recursive: true });
  writeFileSync(join(root, 'src', 'a.ts'), 'line 1\nconst FooBar = 42;\nline 3\nconst fooBaz = 99;\n');
  writeFileSync(join(root, 'src', 'b.md'), 'const FooBar in docs\n');

  assert.equal(grepApp(root, { pattern: 'Foo\\w+' }), 'src/a.ts\nsrc/b.md');
  assert.equal(grepApp(root, { pattern: 'foo\\w+', caseInsensitive: true, glob: '*.ts', outputMode: 'count' }), 'src/a.ts:2');

  const content = grepApp(root, { pattern: 'FooBar', glob: '*.ts', outputMode: 'content', context: 1 });
  assert.match(content, /src\/a\.ts-1-line 1/);
  assert.match(content, /src\/a\.ts:2:const FooBar = 42;/);
  assert.match(content, /src\/a\.ts-3-line 3/);

  const paged = grepApp(root, { pattern: 'foo', caseInsensitive: true, glob: '*.ts', outputMode: 'content', headLimit: 1, offset: 1 });
  assert.match(paged, /fooBaz/);
  assert.doesNotMatch(paged, /FooBar/);
  assert.throws(() => grepApp(root, { pattern: '[unclosed' }), /Invalid regex/);
});

test('htmlToText strips scripts/styles and formats headings and lists', () => {
  const html = '<html><head><style>body{}</style><script>alert(1)</script></head><body><h1>Title</h1><p>Hello &amp; welcome</p><ul><li>One</li><li>Two</li></ul></body></html>';
  const text = htmlToText(html);
  assert.doesNotMatch(text, /alert|body\{\}/);
  assert.match(text, /# Title/);
  assert.match(text, /Hello & welcome/);
  assert.match(text, /- One/);
});

test('validateUrl checks protocol and credentials without blocking arbitrary hosts', () => {
  assert.equal(validateUrl('http://127.0.0.1:8080/test').hostname, '127.0.0.1');
  assert.throws(() => validateUrl('file:///etc/passwd'), /Unsupported protocol/);
  assert.throws(() => validateUrl('https://user:pass@example.com'), /credentials/);
});

test('webFetch follows redirects, converts HTML, and caches responses', async () => {
  clearFetchCache();
  let hits = 0;
  const server = createServer((req, res) => {
    hits++;
    if (req.url === '/go') {
      res.writeHead(302, { location: '/final' });
      res.end();
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<h1>Hi</h1><p>Fetched body</p>');
  });
  try {
    await new Promise<void>((ok, fail) => { server.once('error', fail); server.listen(0, '127.0.0.1', ok); });
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    const first = await webFetch(`http://127.0.0.1:${port}/go`);
    assert.equal(first.status, 200);
    assert.match(first.text, /# Hi/);
    assert.match(first.text, /Fetched body/);
    assert.equal(hits, 2);

    const second = await webFetch(`http://127.0.0.1:${port}/go`);
    assert.equal(second.text, first.text);
    assert.equal(hits, 2, 'second call served from TTL cache');
  } catch (e) {
    // Sandbox environments without loopback socket access skip the live socket check cleanly.
    if ((e as NodeJS.ErrnoException).code === 'EPERM') return;
    throw e;
  } finally {
    server.close();
  }
});
