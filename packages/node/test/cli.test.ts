import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { runCli } from '../src/cli.js';
import { VergeClient } from '../src/client.js';

interface MockIo {
  stdout: { log: (message: string) => void };
  stderr: { error: (message: string) => void };
  out: string[];
  err: string[];
}

function createIo(): MockIo {
  const out: string[] = [];
  const err: string[] = [];
  return {
    stdout: { log: (message: string) => out.push(message) },
    stderr: { error: (message: string) => err.push(message) },
    out,
    err,
  };
}

function createJsonResponse(status: number, body?: unknown): Response {
  const init: ResponseInit = { status };
  if (body !== undefined) {
    init.headers = { 'Content-Type': 'application/json' };
  }
  return new Response(body === undefined ? null : JSON.stringify(body), init);
}

function envelope<T>(data: T, message = 'ok') {
  return { code: 0, message, data };
}

function sandboxResponse(overrides: Record<string, unknown> = {}) {
  return {
    id: 'sbx-1',
    alias: 'shopping',
    kind: 'xvfb_vnc',
    status: 'RUNNING',
    created_at: '2026-03-12T00:00:00Z',
    updated_at: '2026-03-12T00:00:00Z',
    last_active_at: '2026-03-12T00:00:00Z',
    width: 1280,
    height: 720,
    metadata: {},
    browser: {
      web_socket_debugger_url_present: true,
      viewport: { width: 1280, height: 720 },
      window_viewport: { x: 0, y: 0, width: 1280, height: 720 },
      page_viewport: { x: 0, y: 80, width: 1280, height: 640 },
      active_window: { window_id: '1', x: 0, y: 0, title: 'Chromium' },
    },
    ...overrides,
  };
}

test('sandbox create rejects invalid width before hitting the API', async () => {
  let calls = 0;
  const io = createIo();
  const exitCode = await runCli({
    argv: ['sandbox', 'create', '--width', 'abc', '--json'],
    io,
    clientFactory: (options) =>
      new VergeClient({
        ...options,
        token: 'token',
        fetchImpl: async () => {
          calls += 1;
          return createJsonResponse(201, envelope({ ok: true }, 'sandbox created'));
        },
      }),
  });

  assert.equal(exitCode, 2);
  assert.equal(calls, 0);
  assert.match(io.err.join('\n'), /option `--width <width>` value is invalid/i);
});

test('sandbox update accepts metadata JSON', async () => {
  let requestBody = '';
  const io = createIo();
  const exitCode = await runCli({
    argv: ['sandbox', 'update', 'shopping', '--metadata', '{"owner":"agent"}', '--json'],
    io,
    clientFactory: (options) => new VergeClient({
      ...options,
      token: 'token',
      fetchImpl: async (_input, init) => {
        requestBody = String(init?.body ?? '');
        return createJsonResponse(200, envelope(sandboxResponse({ metadata: { owner: 'agent' } }), 'sandbox updated'));
      },
    }),
  });

  assert.equal(exitCode, 0);
  assert.deepEqual(JSON.parse(requestBody), { metadata: { owner: 'agent' } });
});

test('sandbox create forwards kind selection', async () => {
  let requestBody = '';
  const io = createIo();
  const exitCode = await runCli({
    argv: ['sandbox', 'create', '--kind', 'xpra', '--width', '1280', '--height', '720', '--json'],
    io,
    clientFactory: (options) => new VergeClient({
      ...options,
      token: 'token',
      fetchImpl: async (_input, init) => {
        requestBody = String(init?.body ?? '');
        return createJsonResponse(201, envelope(sandboxResponse({ kind: 'xpra' }), 'sandbox created'));
      },
    }),
  });

  assert.equal(exitCode, 0);
  assert.equal(JSON.parse(requestBody).kind, 'xpra');
});

test('sandbox create forwards browser engine selection', async () => {
  let body = '';
  const exitCode = await runCli({
    argv: ['sandbox', 'create', '--browser-engine', 'cloakbrowser', '--json'],
    io: createIo(),
    clientFactory: (options) => new VergeClient({ ...options, token: 'test', fetchImpl: async (_url, init) => {
      body = String(init?.body);
      return createJsonResponse(201, envelope(sandboxResponse()));
    } }),
  });
  assert.equal(exitCode, 0);
  assert.equal(JSON.parse(body).browser_engine, 'cloakbrowser');
});

test('sandbox list emits LLM-friendly text without --json', async () => {
  const io = createIo();
  const exitCode = await runCli({
    argv: ['sandbox', 'list'],
    io,
    clientFactory: (options) => new VergeClient({
      ...options,
      token: 'token',
      fetchImpl: async () => createJsonResponse(200, envelope([
        sandboxResponse(),
      ])),
    }),
  });

  assert.equal(exitCode, 0);
  assert.equal(io.out[0], [
    '-   id: sbx-1',
    '    alias: shopping',
    '    kind: xvfb_vnc',
    '    status: RUNNING',
    '    created_at: 2026-03-12T00:00:00Z',
    '    updated_at: 2026-03-12T00:00:00Z',
    '    last_active_at: 2026-03-12T00:00:00Z',
    '    width: 1280',
    '    height: 720',
    '    metadata:',
    '      (empty)',
    '    browser:',
    '      web_socket_debugger_url_present: true',
    '      viewport:',
    '        width: 1280',
    '        height: 720',
    '      window_viewport:',
    '        x: 0',
    '        y: 0',
    '        width: 1280',
    '        height: 720',
    '      page_viewport:',
    '        x: 0',
    '        y: 80',
    '        width: 1280',
    '        height: 640',
    '      active_window:',
    '        window_id: 1',
    '        x: 0',
    '        y: 0',
    '        title: Chromium',
  ].join('\n'));
});

test('browser actions reject missing payload', async () => {
  const io = createIo();
  const exitCode = await runCli({
    argv: ['browser', 'actions', 'shopping', '--json'],
    io,
    clientFactory: (options) => new VergeClient({ ...options, token: 'token', fetchImpl: async () => createJsonResponse(200, envelope({ ok: true })) }),
  });

  assert.equal(exitCode, 2);
  assert.match(io.err.join('\n'), /missing browser actions payload/i);
});

test('browser screenshot writes output file when requested', async () => {
  const io = createIo();
  const tempDir = await mkdtemp(join(tmpdir(), 'verge-browser-cli-'));
  const outputPath = join(tempDir, 'shot.png');

  try {
    const exitCode = await runCli({
      argv: ['browser', 'screenshot', 'shopping', '--output', outputPath, '--json'],
      io,
      clientFactory: (options) => new VergeClient({
        ...options,
        token: 'token',
        fetchImpl: async () => createJsonResponse(200, envelope({
          type: 'window',
          format: 'png',
          media_type: 'image/png',
          metadata: {
            width: 1,
            height: 1,
            page_viewport: { x: 0, y: 0, width: 1, height: 1 },
            window_viewport: { x: 0, y: 0, width: 1, height: 1 },
            window_id: '1',
          },
          data_base64: Buffer.from('png-bytes').toString('base64'),
        })),
      }),
    });

    assert.equal(exitCode, 0);
    assert.equal(await readFile(outputPath, 'utf8'), 'png-bytes');
    const payload = JSON.parse(io.out[0] ?? '{}') as { output?: string };
    assert.equal(payload.output, outputPath);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test('files download writes binary output file', async () => {
  const io = createIo();
  const tempDir = await mkdtemp(join(tmpdir(), 'verge-browser-cli-'));
  const outputPath = join(tempDir, 'notes.txt');

  try {
    const exitCode = await runCli({
      argv: ['files', 'download', 'shopping', '/workspace/notes.txt', '--output', outputPath, '--json'],
      io,
      clientFactory: (options) => new VergeClient({
        ...options,
        token: 'token',
        fetchImpl: async () => new Response('hello', { status: 200, headers: { 'Content-Type': 'text/plain' } }),
      }),
    });

    assert.equal(exitCode, 0);
    assert.equal(await readFile(outputPath, 'utf8'), 'hello');
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test('Camoufox commands preserve tab, refs and empty fill text', async () => {
  const io = createIo();
  let payload: unknown;
  const exitCode = await runCli({
    argv: ['browser', 'fill', 'fox', '@e2', '', '--tab', 'research', '--json'], io,
    clientFactory: options => new VergeClient({
      ...options, token: 'token', fetchImpl: async (input, init) => {
        assert.match(String(input), /\/sandbox\/fox\/browser\/command$/);
        payload = JSON.parse(String(init?.body));
        return createJsonResponse(200, envelope({}));
      },
    }),
  });
  assert.equal(exitCode, 0);
  assert.deepEqual(payload, {action: 'fill', tab: 'research', ref: '@e2', text: ''});
});

test('Camoufox command failure is nonzero and never retried', async () => {
  const io = createIo();
  let calls = 0;
  const exitCode = await runCli({
    argv: ['browser', 'click', 'fox', '@e999', '--json'], io,
    clientFactory: options => new VergeClient({
      ...options, token: 'token', fetchImpl: async () => {
        calls++;
        return createJsonResponse(502, {code: 502, message: 'stale ref (not retried)', data: null});
      },
    }),
  });
  assert.notEqual(exitCode, 0);
  assert.equal(calls, 1);
  assert.match(io.err.join(''), /stale ref/);
});

function tokenProbe(seen: (string | null)[]) {
  return (options: ConstructorParameters<typeof VergeClient>[0] = {}) => new VergeClient({
    ...options, fetchImpl: async (_input, init) => {
      seen.push(new Headers(init?.headers).get('authorization'));
      return createJsonResponse(200, envelope([]));
    },
  });
}

test('--token-file supplies the token without a warning', async () => {
  const tempDir = await mkdtemp(join(tmpdir(), 'verge-cli-token-'));
  try {
    const tokenFile = join(tempDir, 'token');
    await writeFile(tokenFile, 'from-file\n');
    const io = createIo();
    const seen: (string | null)[] = [];
    const exitCode = await runCli({ argv: ['sandbox', 'list', '--token-file', tokenFile, '--json'], io, clientFactory: tokenProbe(seen) });
    assert.equal(exitCode, 0);
    assert.deepEqual(seen, ['Bearer from-file']);
    assert.deepEqual(io.err, []);

    const missing = createIo();
    assert.equal(await runCli({ argv: ['sandbox', 'list', '--token-file', join(tempDir, 'absent')], io: missing, clientFactory: tokenProbe(seen) }), 2);
    assert.match(missing.err.join('\n'), /--token-file/);
    assert.equal(seen.length, 1, 'no request without a readable token');
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test('--token still works but warns on stderr, and cannot be combined with --token-file', async () => {
  const io = createIo();
  const seen: (string | null)[] = [];
  assert.equal(await runCli({ argv: ['sandbox', 'list', '--token', 'from-argv', '--json'], io, clientFactory: tokenProbe(seen) }), 0);
  assert.deepEqual(seen, ['Bearer from-argv']);
  assert.match(io.err.join('\n'), /warning: --token .*VERGE_BROWSER_TOKEN/);
  assert(!io.err.join('\n').includes('from-argv'));

  const both = createIo();
  assert.equal(await runCli({ argv: ['sandbox', 'list', '--token', 'a', '--token-file', 'b'], io: both, clientFactory: tokenProbe(seen) }), 2);
  assert.match(both.err.join('\n'), /either --token or --token-file/);
  assert.equal(seen.length, 1);
});
