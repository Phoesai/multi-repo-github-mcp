import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { beforeEach, describe, test } from 'node:test';
import type { Env } from '../src/config.ts';
import { base64Decode, base64Encode } from '../src/encoding.ts';
import worker from '../src/index.ts';
import { logExcerpt } from '../src/tools/actions.ts';
import { FakeGitHub, FakeRepo } from './fake-github.ts';

const ORIGIN = 'https://mcp.example.workers.dev';
const REPO = 'octo/app';
const env = { GITHUB_TOKEN: 'ghp_test', MCP_AUTH_TOKEN: 'owner-secret-0123456789', ALLOWED_REPOS: `${REPO}, octo/web` };

const BURMESE = 'မင်္ဂလာပါ ကမ္ဘာ — héllo 🚀\n';
const KOTLIN = 'class Main {\n  val greeting = "Hi $name"\n  val price = "$5"\n  fun a() = 1\n  fun b() = 1\n}\n';

let github: FakeGitHub;
let repo: FakeRepo;

beforeEach(() => {
  github = new FakeGitHub(env.GITHUB_TOKEN);
  repo = new FakeRepo({
    'README.md': '# App\n',
    'docs/burmese.txt': BURMESE,
    'app/src/Main.kt': KOTLIN,
    'gradlew': { content: '#!/bin/sh\necho build\n', mode: '100755' },
    'libs/vendor': { content: '', mode: '160000' },
    'app/icon.bin': Buffer.from([0x89, 0x50, 0, 1, 2]),
    'big.txt': 'ကခ'.repeat(200_000),
  });
  github.repos.set(REPO, repo);
  globalThis.fetch = (input: any, init?: RequestInit) => github.handle(new Request(input, init));
});

function send(path: string, init: RequestInit = {}, vars: Record<string, string | undefined> = env, origin = ORIGIN) {
  return worker.fetch(new Request(origin + path, init), vars);
}

function post(body: unknown, headers: Record<string, string> = {}, vars: Env = env) {
  return send(
    '/mcp',
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.MCP_AUTH_TOKEN}`, 'Content-Type': 'application/json', ...headers },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    },
    vars,
  );
}

async function rpc(method: string, params?: unknown, vars: Env = env) {
  const response = await post({ jsonrpc: '2.0', id: 1, method, params }, {}, vars);
  return (await response.json()) as any;
}

async function call(name: string, args: Record<string, unknown>, vars: Env = env) {
  const message = await rpc('tools/call', { name, arguments: args }, vars);
  assert.ok(message.result, JSON.stringify(message));
  const { content, isError = false } = message.result;
  return { isError, content, text: content.map((c: any) => c.text).join('\n') as string };
}

async function ok(name: string, args: Record<string, unknown>, vars: Env = env) {
  const result = await call(name, args, vars);
  assert.equal(result.isError, false, result.text);
  return JSON.parse(result.content[0].text);
}

async function fails(name: string, args: Record<string, unknown>, pattern: RegExp, vars: Env = env) {
  const result = await call(name, args, vars);
  assert.equal(result.isError, true, result.text);
  assert.match(result.text, pattern);
}

const branch = 'feature/test';
async function makeBranch() {
  await ok('create_branch', { repo: REPO, branch });
  github.requests = [];
}

describe('encoding', () => {
  test('Base64 round-trips non-ASCII text and matches Node', () => {
    for (const text of [BURMESE, '', 'a', 'ab', 'abc', 'abcd', '\uFEFFbom']) {
      const bytes = new TextEncoder().encode(text);
      assert.equal(base64Encode(bytes), Buffer.from(bytes).toString('base64'));
      assert.deepEqual(base64Decode(base64Encode(bytes).replace(/.{4}/g, '$&\n')), bytes);
    }
    assert.throws(() => base64Decode('a*b='));
  });
});

describe('transport and auth', () => {
  test('health check needs no auth', async () => {
    const response = await send('/health');
    assert.equal(response.status, 200);
    assert.equal(await response.text(), 'ok');
  });

  test('missing or wrong tokens get 401 with resource metadata', async () => {
    const missing = await send('/mcp', { method: 'POST', body: '{}' });
    assert.equal(missing.status, 401);
    assert.match(missing.headers.get('www-authenticate')!, /resource_metadata="https:\/\/mcp\.example\.workers\.dev\/\.well-known\//);
    for (const token of ['wrong', `${env.MCP_AUTH_TOKEN}x`, env.MCP_AUTH_TOKEN.slice(1), env.GITHUB_TOKEN]) {
      const response = await post({}, { Authorization: `Bearer ${token}` });
      assert.equal(response.status, 401);
      assert.match(response.headers.get('www-authenticate')!, /invalid_token/);
    }
    const basic = await post({}, { Authorization: `Basic ${env.MCP_AUTH_TOKEN}` });
    assert.equal(basic.status, 401);
  });

  test('refuses to run without MCP_AUTH_TOKEN', async () => {
    const response = await post({ jsonrpc: '2.0', id: 1, method: 'ping' }, {}, { ...env, MCP_AUTH_TOKEN: '' });
    assert.equal(response.status, 500);
  });

  test('rejects foreign browser origins and GET', async () => {
    assert.equal((await post({}, { Origin: 'https://evil.example' })).status, 403);
    const ping = { jsonrpc: '2.0', id: 1, method: 'ping' };
    assert.equal((await post(ping, { Origin: 'https://gemini.google.com' })).status, 200);
    const get = await send('/mcp', { headers: { Authorization: `Bearer ${env.MCP_AUTH_TOKEN}` } });
    assert.equal(get.status, 405);
  });

  test('negotiates the protocol version with 2024-11-05 as the fallback', async () => {
    for (const [requested, expected] of [['2025-11-25', '2025-11-25'], ['2025-06-18', '2025-06-18'], ['2099-01-01', '2024-11-05'], [undefined, '2024-11-05']]) {
      const message = await rpc('initialize', { protocolVersion: requested, capabilities: {}, clientInfo: { name: 't', version: '1' } });
      assert.equal(message.result.protocolVersion, expected);
      assert.deepEqual(message.result.capabilities, { tools: {} });
      assert.equal(message.result.serverInfo.name, 'multi-repo-github-mcp');
    }
  });

  test('handles notifications, ping, unknown methods, batches and bad input', async () => {
    const notification = await post({ jsonrpc: '2.0', method: 'notifications/initialized' });
    assert.equal(notification.status, 202);
    assert.equal(await notification.text(), '');
    assert.deepEqual((await rpc('ping')).result, {});
    assert.equal((await rpc('resources/list')).error.code, -32601);

    const parse = await post('{nope');
    assert.equal(parse.status, 400);
    assert.equal(((await parse.json()) as any).error.code, -32700);

    const batch = await post([{ jsonrpc: '2.0', id: 'a', method: 'ping' }, { jsonrpc: '2.0', method: 'notifications/x' }]);
    assert.deepEqual(await batch.json(), [{ jsonrpc: '2.0', id: 'a', result: {} }]);

    assert.equal((await post({ jsonrpc: '1.0', id: 1, method: 'ping' })).status, 400);
    assert.equal((await post({ jsonrpc: '2.0', id: 1, method: 'ping' }, { 'MCP-Protocol-Version': '1999-01-01' })).status, 400);
    assert.equal((await rpc('tools/call', { name: 'nope', arguments: {} })).error.code, -32602);
  });

  test('lists annotated tools with the allowed repositories', async () => {
    const { tools } = (await rpc('tools/list')).result;
    assert.deepEqual(
      tools.map((tool: any) => tool.name).sort(),
      [
        'create_branch', 'create_pull_request', 'delete_file', 'edit_file', 'get_workflow_job_logs', 'list_commits',
        'list_files', 'list_pull_requests', 'list_repos', 'list_workflow_runs', 'read_file', 'search_code',
        'trigger_ci_workflow', 'write_file', 'write_files',
      ],
    );
    for (const tool of tools) {
      assert.match(tool.name, /^[a-z]+(_[a-z]+)+$/);
      if (tool.name === 'list_repos') {
        assert.deepEqual(tool.inputSchema, { type: 'object', properties: {}, required: [], additionalProperties: false });
      } else {
        assert.deepEqual(tool.inputSchema.properties.repo.enum, [REPO, 'octo/web']);
        assert.ok(tool.inputSchema.required.includes('repo'));
      }
      assert.equal(typeof tool.annotations.readOnlyHint, 'boolean');
      assert.equal(tool.annotations.destructiveHint, !tool.annotations.readOnlyHint);
    }
    const defaults = await worker.fetch(
      new Request(`${ORIGIN}/mcp`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${env.MCP_AUTH_TOKEN}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      }),
      { MCP_AUTH_TOKEN: env.MCP_AUTH_TOKEN },
    );
    const defaultTools = ((await defaults.json()) as any).result.tools;
    assert.equal(defaultTools.find((tool: any) => tool.name === 'read_file').inputSchema.properties.repo.enum.length, 5);
  });
});

const writes: [string, Record<string, unknown>][] = [
  ['write_file', { path: 'a.txt', content: 'x', message: 'm' }],
  ['write_files', { files: [{ path: 'a.txt', content: 'x' }], message: 'm' }],
  ['edit_file', { path: 'README.md', search: 'App', replace: 'x', message: 'm' }],
  ['delete_file', { path: 'README.md', message: 'm' }],
  ['create_branch', {}],
];

describe('guard rails', () => {
  test('no write reaches a protected branch, under any spelling', async () => {
    for (const [name, args] of writes) {
      for (const target of ['main', 'master', 'MAIN', 'Master', 'refs/heads/main', 'heads/main', 'HEAD', ' main', 'main ']) {
        const result = await call(name, { repo: REPO, branch: target, ...args });
        assert.equal(result.isError, true, `${name} on "${target}"`);
      }
    }
    assert.equal(github.requests.length, 0);
  });

  test('PROTECTED_BRANCHES overrides the default, and an empty value keeps it', async () => {
    const custom = await post(
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'write_file', arguments: { repo: REPO, branch: 'release', path: 'a', content: '', message: 'm' } } },
      {},
      { ...env, PROTECTED_BRANCHES: 'release' } as any,
    );
    assert.match(((await custom.json()) as any).result.content[0].text, /protected/);
    const empty = await post(
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'write_file', arguments: { repo: REPO, branch: 'main', path: 'a', content: '', message: 'm' } } },
      {},
      { ...env, PROTECTED_BRANCHES: ' , ' } as any,
    );
    assert.match(((await empty.json()) as any).result.content[0].text, /protected/);
    assert.equal(github.requests.length, 0);
  });

  test('unlisted repositories are refused before any GitHub request', async () => {
    for (const target of ['octo/secret', 'evil/app', 'octo/app/../secret', 'app']) {
      await fails('write_file', { repo: target, branch, path: 'a', content: '', message: 'm' }, /not in ALLOWED_REPOS/);
      await fails('read_file', { repo: target, path: 'README.md' }, /not in ALLOWED_REPOS/);
    }
    await fails('read_file', { path: 'README.md' }, /"repo" is required/);
    assert.equal(github.requests.length, 0);
    await ok('list_files', { repo: 'OCTO/App' });
  });

  test('rejects unsafe paths, binary types and unknown arguments', async () => {
    await makeBranch();
    for (const path of ['/etc/passwd', '../x', 'a/../../x', 'a//b', './a', '.git/config', 'a/.GIT/x', 'a\\b', 'x/']) {
      await fails('write_file', { repo: REPO, branch, path, content: '', message: 'm' }, /path|Path|\.git/);
    }
    for (const path of ['a.apk', 'b.PNG', 'c.jpg', 'd.ttf', 'release.keystore', 'gradle-wrapper.jar']) {
      await fails('read_file', { repo: REPO, path }, /binary/);
      await fails('write_file', { repo: REPO, branch, path, content: 'x', message: 'm' }, /binary/);
    }
    await fails('list_files', { repo: REPO, path: '../' }, /\.\./);
    await fails('read_file', { repo: REPO, path: 'README.md', branch: 'main' }, /Unknown argument\(s\) branch/);
    assert.equal(github.requests.length, 0);
  });
});

describe('ALLOWED_REPOS = "*"', () => {
  const wildcard = { ...env, ALLOWED_REPOS: '*' };

  beforeEach(() => {
    github.repos.set('Phoesai/app', new FakeRepo({ 'README.md': '# Mine\n' }));
  });

  test('allows every repository of the owner, case-insensitively', async () => {
    for (const target of ['Phoesai/app', 'phoesai/app', 'PHOESAI/APP']) {
      const result = await call('read_file', { repo: target, path: 'README.md' }, wildcard);
      assert.equal(result.content[1].text, '# Mine\n', target);
      assert.match(github.requests.at(-1)!.url, /\/repos\/Phoesai\//);
    }
    await ok('create_branch', { repo: 'Phoesai/app', branch }, wildcard);
    await ok('write_file', { repo: 'phoesai/app', branch, path: 'a.txt', content: 'x', message: 'm' }, wildcard);
    assert.equal(github.repos.get('Phoesai/app')!.read(branch, 'a.txt'), 'x');
  });

  test('refuses other owners and names that could escape the URL, before calling GitHub', async () => {
    for (const target of [
      'octo/app', 'evil/app', 'Phoesai-evil/app', 'Phoesai.evil/app', 'xPhoesai/app', 'Phoes\u0430i/app', 'Phoesai',
      'Phoesai/', '/Phoesai/app', 'Phoesai/.', 'Phoesai/..', 'Phoesai/../octo/app', 'Phoesai/app/../../octo/app',
      'Phoesai/app/extra', 'Phoesai/%2e%2e', 'Phoesai/app?ref=x', 'Phoesai/app#x', 'Phoesai/a b',
    ]) {
      await fails('read_file', { repo: target, path: 'README.md' }, /not allowed\. Use "owner\/name" with Phoesai/, wildcard);
      await fails('write_file', { repo: target, branch, path: 'a', content: '', message: 'm' }, /not allowed/, wildcard);
    }
    assert.equal(github.requests.length, 0);
  });

  test('uses ALLOWED_OWNER when set', async () => {
    const octo = { ...wildcard, ALLOWED_OWNER: 'OCTO' };
    await ok('read_file', { repo: 'octo/app', path: 'README.md' }, octo);
    await fails('read_file', { repo: 'Phoesai/app', path: 'README.md' }, /with OCTO as the owner/, octo);
  });

  test('keeps protected branches protected', async () => {
    for (const [name, args] of writes) {
      for (const target of ['main', 'master', 'MAIN']) {
        await fails(name, { repo: 'Phoesai/app', branch: target, ...args }, /protected/, wildcard);
      }
    }
    assert.equal(github.requests.length, 0);
  });

  test('describes the owner instead of listing repositories', async () => {
    const { tools } = (await rpc('tools/list', undefined, wildcard)).result;
    const repoSchema = tools.find((tool: any) => tool.name === 'write_file').inputSchema.properties.repo;
    assert.equal(repoSchema.enum, undefined);
    assert.match(repoSchema.description, /owned by Phoesai/);
  });

  test('does not follow a moved repository, whose new owner is unknown', async () => {
    github.moved.add('Phoesai/old');
    await fails('read_file', { repo: 'Phoesai/old', path: 'README.md' }, /301.*renamed or transferred/, wildcard);
    await fails('create_pull_request', { repo: 'Phoesai/old', title: 't', head: branch }, /renamed or transferred/, wildcard);
    assert.ok(github.requests.length > 0 && github.requests.every((request) => request.redirect === 'manual'));

    // An explicit list names each repository, so redirects are still followed there.
    github.requests = [];
    await ok('list_commits', { repo: REPO });
    assert.deepEqual(github.requests.map((request) => request.redirect), ['follow']);
  });

  test('rejects a mixed or malformed setting', async () => {
    const read = { repo: 'Phoesai/app', path: 'README.md' };
    await fails('read_file', read, /ALLOWED_REPOS must be "\*" or a list/, { ...env, ALLOWED_REPOS: '*,octo/app' });
    await fails('read_file', read, /ALLOWED_OWNER must be/, { ...wildcard, ALLOWED_OWNER: 'Phoesai/app' });
    assert.equal(github.requests.length, 0);
  });

  test('an explicit list ignores ALLOWED_OWNER', async () => {
    const explicit = { ...env, ALLOWED_OWNER: 'Phoesai' };
    await ok('read_file', { repo: REPO, path: 'README.md' }, explicit);
    await fails('read_file', { repo: 'Phoesai/app', path: 'README.md' }, /not in ALLOWED_REPOS/, explicit);
  });
});

describe('list_repos', () => {
  const summary = (full_name: string, extra = {}) => ({
    full_name,
    private: true,
    default_branch: 'main',
    updated_at: '2026-12-01T00:00:00Z',
    ...extra,
  });

  beforeEach(() => {
    github.userRepos = [summary('Phoesai/web', { stargazers_count: 3 }), summary('Phoesai/app'), summary('someorg/tool')];
  });

  test('returns the owner\'s repositories with only the four fields', async () => {
    const result = await ok('list_repos', {}, { ...env, ALLOWED_REPOS: '*' });
    assert.deepEqual(result, { repositories: [summary('Phoesai/web'), summary('Phoesai/app')] });
    const url = new URL(github.requests.at(-1)!.url);
    assert.equal(url.pathname + url.search, '/user/repos?affiliation=owner&per_page=100&sort=updated');
  });

  test('shows only allowlisted repositories otherwise', async () => {
    const result = await ok('list_repos', {}, { ...env, ALLOWED_REPOS: 'phoesai/APP' });
    assert.deepEqual(result.repositories.map((item: any) => item.full_name), ['Phoesai/app']);
  });

  test('warns when there are more than 100, and takes no arguments', async () => {
    github.userReposHasMore = true;
    assert.match((await ok('list_repos', {}, { ...env, ALLOWED_REPOS: '*' })).warning, /100 most recently/);
    await fails('list_repos', { repo: REPO }, /list_repos takes no arguments/);
  });
});

describe('reading', () => {
  test('lists directories', async () => {
    const root = await ok('list_files', { repo: REPO });
    assert.ok(root.entries.some((e: any) => e.name === 'app' && e.type === 'dir'));
    const sub = await ok('list_files', { repo: REPO, path: 'app/' });
    assert.deepEqual(sub.entries.map((e: any) => e.name).sort(), ['icon.bin', 'src']);
  });

  test('returns UTF-8 text with its sha', async () => {
    const result = await call('read_file', { repo: REPO, path: 'docs/burmese.txt' });
    assert.equal(result.content[1].text, BURMESE);
    assert.equal(JSON.parse(result.content[0].text).sha, repo.filesAt('main').get('docs/burmese.txt')!.sha);
  });

  test('truncates large files on a character boundary and refuses binary content', async () => {
    const big = await call('read_file', { repo: REPO, path: 'big.txt' });
    const metadata = JSON.parse(big.content[0].text);
    assert.equal(metadata.truncated, true);
    const bytes = Buffer.byteLength(big.content[1].text);
    assert.ok(bytes <= 100 * 1024 && bytes > 100 * 1024 - 4);
    assert.ok(!big.content[1].text.includes('\uFFFD'));
    await fails('read_file', { repo: REPO, path: 'app/icon.bin' }, /binary/);
    await fails('read_file', { repo: REPO, path: 'app' }, /directory/);
    await fails('read_file', { repo: REPO, path: 'libs/vendor' }, /submodule/);
    await fails('read_file', { repo: REPO, path: 'nope.txt' }, /404/);
  });

  test('searches only the chosen repository', async () => {
    const result = await ok('search_code', { repo: REPO, query: 'greeting' });
    assert.equal(result.results[0].path, 'app/src/Main.kt');
    const q = new URL(github.requests.at(-1)!.url).searchParams.get('q');
    assert.equal(q, `greeting repo:${REPO}`);
    for (const query of ['x repo:evil/repo', 'x (org:evil)', 'user:someone x', 'x OR owner:"y"']) {
      await fails('search_code', { repo: REPO, query }, /must not contain/);
    }
  });

  test('lists commits', async () => {
    const result = await ok('list_commits', { repo: REPO, limit: 500 });
    assert.equal(result.commits[0].message, 'Initial commit');
  });
});

describe('writing', () => {
  test('creates a branch from main, and only once', async () => {
    const created = await ok('create_branch', { repo: REPO, branch });
    assert.equal(created.sha, repo.branches.get('main'));
    await fails('create_branch', { repo: REPO, branch }, /already exists/);
    await fails('create_branch', { repo: REPO, branch: 'x', from: 'nope' }, /not a branch, tag or commit/);
  });

  test('write_file creates and updates text files', async () => {
    await makeBranch();
    const created = await ok('write_file', { repo: REPO, branch, path: 'new/ဖိုင်.txt', content: BURMESE, message: 'add' });
    assert.equal(created.action, 'created');
    assert.equal(repo.read(branch, 'new/ဖိုင်.txt'), BURMESE);
    const updated = await ok('write_file', { repo: REPO, branch, path: 'README.md', content: 'updated\n', message: 'up' });
    assert.equal(updated.action, 'updated');
    assert.equal(repo.read(branch, 'README.md'), 'updated\n');
    assert.equal(repo.read('main', 'README.md'), '# App\n');
    await fails('write_file', { repo: REPO, branch: 'missing', path: 'a', content: '', message: 'm' }, /does not exist/);
    await fails('write_file', { repo: REPO, branch, path: 'app', content: '', message: 'm' }, /directory/);
    await fails('write_file', { repo: REPO, branch, path: 'a', content: '\uD800', message: 'm' }, /surrogate/);
  });

  test('keeps the executable bit on scripts', async () => {
    await makeBranch();
    const result = await ok('write_file', { repo: REPO, branch, path: 'gradlew', content: '#!/bin/sh\necho v2\n', message: 'm' });
    assert.equal(result.action, 'updated');
    assert.equal(repo.filesAt(branch).get('gradlew')!.mode, '100755');
    await ok('edit_file', { repo: REPO, branch, path: 'gradlew', search: 'v2', replace: 'v3', message: 'm' });
    assert.equal(repo.filesAt(branch).get('gradlew')!.mode, '100755');
    assert.equal(repo.read(branch, 'gradlew'), '#!/bin/sh\necho v3\n');
    const again = await ok('write_file', { repo: REPO, branch, path: 'gradlew', content: '#!/bin/sh\necho v3\n', message: 'm' });
    assert.equal(again.action, 'unchanged');
  });

  test('write_files makes one atomic commit', async () => {
    await makeBranch();
    const head = repo.branches.get(branch)!;
    const files = [
      { path: 'app/src/Main.kt', content: 'fun main() {}\n' },
      { path: 'app/src/util/New.kt', content: BURMESE },
      { path: 'gradlew', content: '#!/bin/sh\nexit 0\n' },
    ];
    const result = await ok('write_files', { repo: REPO, branch, files, message: 'three files' });
    assert.equal(result.committed, true);
    assert.deepEqual(repo.commits.get(repo.branches.get(branch)!)!.parents, [head]);
    assert.equal(repo.commits.get(result.commit_sha)!.message, 'three files');
    assert.equal(repo.read(branch, 'app/src/util/New.kt'), BURMESE);
    assert.equal(repo.filesAt(branch).get('gradlew')!.mode, '100755');
    assert.deepEqual(result.files.map((f: any) => f.action), ['updated', 'created', 'updated']);

    const unchanged = await ok('write_files', { repo: REPO, branch, files, message: 'again' });
    assert.equal(unchanged.committed, false);
    assert.equal(repo.branches.get(branch), result.commit_sha);
  });

  test('write_files writes nothing on any conflict', async () => {
    await makeBranch();
    const head = repo.branches.get(branch);
    for (const files of [
      [{ path: 'ok.txt', content: 'x' }, { path: 'app', content: 'x' }],
      [{ path: 'ok.txt', content: 'x' }, { path: 'README.md/child', content: 'x' }],
      [{ path: 'libs/vendor/file.txt', content: 'x' }],
      [{ path: 'a', content: 'x' }, { path: 'a', content: 'y' }],
      [{ path: 'a', content: 'x' }, { path: 'a/b', content: 'y' }],
      Array.from({ length: 41 }, (_, i) => ({ path: `f${i}`, content: 'x' })),
      [],
    ]) {
      const result = await call('write_files', { repo: REPO, branch, files, message: 'm' });
      assert.equal(result.isError, true, JSON.stringify(files).slice(0, 80));
    }
    assert.equal(repo.branches.get(branch), head);

    // Someone else pushes between reading the head and moving the branch.
    const handle = github.handle.bind(github);
    github.handle = async (request) => {
      if (request.method === 'PATCH') repo.commitChange(branch, 'concurrent', (tree) => tree.delete('README.md'));
      return handle(request);
    };
    await fails('write_files', { repo: REPO, branch, files: [{ path: 'b', content: 'x' }], message: 'm' }, /Nothing was written/);
    assert.equal(repo.read(branch, 'b'), undefined);
  });

  test('edit_file requires exactly one match and keeps "$" literal', async () => {
    await makeBranch();
    const edit = { repo: REPO, branch, path: 'app/src/Main.kt', message: 'm' };
    await fails('edit_file', { ...edit, search: '= 1', replace: '= 2' }, /Ambiguous edit: "search" matches 2 places .*lines 4, 5/);
    await fails('edit_file', { ...edit, search: 'nothing', replace: 'x' }, /No match/);
    await fails('edit_file', { ...edit, search: '', replace: 'x' }, /must not be empty/);
    const result = await ok('edit_file', { ...edit, search: '"Hi $name"', replace: '"Hello $$ $& $name"' });
    assert.equal(result.replaced_at_line, 2);
    assert.equal(repo.read(branch, 'app/src/Main.kt'), KOTLIN.replace('"Hi $name"', () => '"Hello $$ $& $name"'));
    await fails('edit_file', { ...edit, path: 'app/nope.kt', search: 'a', replace: 'b' }, /does not exist/);
  });

  test('delete_file removes a file', async () => {
    await makeBranch();
    const result = await ok('delete_file', { repo: REPO, branch, path: 'app/icon.bin', message: 'rm' });
    assert.equal(result.action, 'deleted');
    assert.equal(repo.filesAt(branch).has('app/icon.bin'), false);
    await fails('delete_file', { repo: REPO, branch, path: 'app', message: 'rm' }, /directory/);
  });

  test('creates and lists pull requests', async () => {
    await makeBranch();
    const pull = await ok('create_pull_request', { repo: REPO, title: 'T', head: branch, body: 'B' });
    assert.equal(pull.base, 'main');
    assert.equal(pull.number, 1);
    const list = await ok('list_pull_requests', { repo: REPO });
    assert.equal(list.pull_requests[0].head, branch);
    await fails('create_pull_request', { repo: REPO, title: 'T', head: 'nope' }, /422.*head invalid/);
    await fails('create_pull_request', { repo: REPO, title: 'T', head: 'main' }, /different/);
    await fails('list_pull_requests', { repo: REPO, state: 'merged' }, /must be/);
  });
});

describe('CI', () => {
  test('dispatches a workflow and returns the run ID as a string', async () => {
    const run = await ok('trigger_ci_workflow', { repo: REPO, workflow: '.github/workflows/build.yml', inputs: { debug: true } });
    assert.equal(run.run_id, '9876543210');
    assert.deepEqual(repo.dispatches[0], { ref: 'main', inputs: { debug: 'true' }, return_run_details: true });
    await fails('trigger_ci_workflow', { repo: REPO, workflow: '../secrets' }, /file name/);
  });

  test('lists runs', async () => {
    repo.runs = [{ id: 42, name: 'Build', status: 'completed', conclusion: 'failure', head_branch: 'main', head_sha: 'abc', html_url: 'u', event: 'push', created_at: 'd' }];
    assert.equal((await ok('list_workflow_runs', { repo: REPO })).runs[0].run_id, '42');
    assert.equal((await ok('list_workflow_runs', { repo: REPO, workflow: 'build.yml', limit: 5 })).runs.length, 1);
  });

  test('shows the failing steps and log tail of failed jobs only', async () => {
    const steps = [
      { number: 1, name: 'Set up', conclusion: 'success' },
      { number: 2, name: 'Gradle build', conclusion: 'failure' },
    ];
    repo.jobs.set('42', [
      { id: 7, name: 'lint', status: 'completed', conclusion: 'success', html_url: 'a', steps: [] },
      { id: 8, name: 'build', status: 'completed', conclusion: 'failure', html_url: 'b', steps },
    ]);
    const lines = [
      ...Array.from({ length: 500 }, (_, i) => `2026-12-22T10:00:00.1234567Z compiling ${i}`),
      '2026-12-22T10:00:01.0000000Z \x1b[31me: Main.kt:3:5 Unresolved reference: foo\x1b[0m',
      '2026-12-22T10:00:02.0000000Z ##[error]Process completed with exit code 1.',
      ...Array.from({ length: 400 }, (_, i) => `2026-12-22T10:00:03.0000000Z Post job cleanup ${i}`),
    ];
    repo.jobLogs.set('8', lines.join('\r\n'));

    const result = await call('get_workflow_job_logs', { repo: REPO, run_id: '42' });
    assert.equal(result.isError, false, result.text);
    const summary = JSON.parse(result.content[0].text);
    assert.deepEqual(summary.jobs[1].failed_steps, ['2. Gradle build']);
    assert.equal(result.content.length, 2);
    assert.match(result.content[1].text, /Log of "build" \(150 lines around the last error/);
    assert.match(result.content[1].text, /^e: Main\.kt:3:5 Unresolved reference: foo$/m);
    assert.ok(!result.content[1].text.includes('2026-12-22T'));

    const download = github.requests.find((r) => r.url.startsWith('https://logs.example.test/'))!;
    assert.equal(download.authorization, null);
    await fails('get_workflow_job_logs', { repo: REPO, run_id: '42; rm' }, /numeric/);
  });

  test('takes the final 150 lines when the error is near the end', () => {
    const excerpt = logExcerpt(Array.from({ length: 400 }, (_, i) => `line ${i}`).join('\n') + '\n', false);
    assert.equal(excerpt.note, 'last 150 lines');
    assert.equal(excerpt.text.split('\n')[0], 'line 250');
    assert.ok(excerpt.text.endsWith('line 399'));
  });
});

describe('OAuth for Gemini', () => {
  const redirect = 'https://oauth-redirect.googleusercontent.com/r/multi-repo';
  const verifier = 'v'.repeat(64);
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const form = (values: Record<string, string>, headers: Record<string, string> = {}) => ({
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...headers },
    body: new URLSearchParams(values).toString(),
  });
  const register = (body: unknown) => send('/oauth/register', { method: 'POST', body: JSON.stringify(body) });

  test('serves discovery metadata', async () => {
    for (const path of ['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp']) {
      const metadata = (await (await send(path)).json()) as any;
      assert.equal(metadata.resource, `${ORIGIN}/mcp`);
      assert.deepEqual(metadata.authorization_servers, [ORIGIN]);
    }
    for (const path of ['/.well-known/oauth-authorization-server', '/.well-known/openid-configuration']) {
      const metadata = (await (await send(path)).json()) as any;
      assert.equal(metadata.issuer, ORIGIN);
      assert.equal(metadata.token_endpoint, `${ORIGIN}/oauth/token`);
      assert.deepEqual(metadata.code_challenge_methods_supported, ['S256']);
    }
  });

  test('only registers and redirects to Google', async () => {
    for (const uri of [
      'https://evil.example/r/x',
      'https://oauth-redirect.googleusercontent.com.evil.example/r/x',
      'http://oauth-redirect.googleusercontent.com/r/x',
      'https://oauth-redirect.googleusercontent.com/r/../x',
      'https://oauth-redirect.googleusercontent.com/r/x/../y',
      'https://oauth-redirect.googleusercontent.com/r/x?next=evil',
    ]) {
      assert.equal((await register({ redirect_uris: [uri] })).status, 400, uri);
      const page = await send(`/oauth/authorize?response_type=code&client_id=c&redirect_uri=${encodeURIComponent(uri)}`);
      assert.equal(page.status, 400);
      assert.equal(page.headers.get('location'), null);
    }
    assert.equal((await register({ redirect_uris: [redirect, redirect.replace('redirect.', 'redirect-sandbox.')] })).status, 201);
  });

  test('full authorization code flow with PKCE', async () => {
    const client = (await (await register({ redirect_uris: [redirect], token_endpoint_auth_method: 'client_secret_basic' })).json()) as any;
    assert.ok(client.client_id && client.client_secret);
    const basic = { Authorization: `Basic ${Buffer.from(`${client.client_id}:${client.client_secret}`).toString('base64')}` };

    const params = {
      response_type: 'code',
      client_id: client.client_id,
      redirect_uri: redirect,
      state: 'x'.repeat(500) + '"><script>',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      resource: `${ORIGIN}/mcp`,
    };
    const page = await send(`/oauth/authorize?${new URLSearchParams(params)}`);
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.ok(html.includes('name="token"') && !html.includes('"><script>'));
    assert.ok(!page.headers.get('content-security-policy')!.includes('form-action'));

    const wrong = await send('/oauth/authorize', form({ ...params, token: 'guess' }));
    assert.equal(wrong.status, 401);

    const approved = await send('/oauth/authorize', form({ ...params, token: env.MCP_AUTH_TOKEN }));
    assert.equal(approved.status, 303);
    const location = new URL(approved.headers.get('location')!);
    assert.equal(location.origin + location.pathname, redirect);
    assert.equal(location.searchParams.get('state'), params.state);
    const code = location.searchParams.get('code')!;

    const exchange = (values: Record<string, string>, headers = basic) =>
      send('/oauth/token', form({ grant_type: 'authorization_code', code, redirect_uri: redirect, code_verifier: verifier, ...values }, headers));
    for (const bad of [{ code_verifier: 'w'.repeat(64) }, { redirect_uri: `${redirect}2` }, { client_id: 'client_other' }, { code: `${code}x` }]) {
      const response = await exchange(bad);
      assert.equal(response.status, 400, JSON.stringify(bad));
      assert.equal(((await response.json()) as any).error, 'invalid_grant');
    }
    const tokens = (await (await exchange({})).json()) as any;
    assert.equal(tokens.token_type, 'Bearer');
    assert.equal(tokens.expires_in, 3600);

    const withToken = (token: string, vars = env, origin = ORIGIN) =>
      send('/mcp', { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }) }, vars, origin);
    assert.equal((await withToken(tokens.access_token)).status, 200);
    assert.equal((await withToken(tokens.refresh_token)).status, 401);
    assert.equal((await withToken(code)).status, 401);
    assert.equal((await withToken(tokens.access_token, env, 'https://other.example')).status, 401);
    assert.equal((await withToken(tokens.access_token, { ...env, MCP_AUTH_TOKEN: 'rotated' })).status, 401);

    const refreshed = (await (await send('/oauth/token', form({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: client.client_id }))).json()) as any;
    assert.equal(refreshed.refresh_token, tokens.refresh_token);
    assert.equal((await withToken(refreshed.access_token)).status, 200);
    const stolen = await send('/oauth/token', form({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: 'client_other' }));
    assert.equal(stolen.status, 400);
  });

  test('requires PKCE with S256', async () => {
    const response = await send(`/oauth/authorize?response_type=code&client_id=c&redirect_uri=${encodeURIComponent(redirect)}&state=s`);
    assert.equal(response.status, 303);
    const location = new URL(response.headers.get('location')!);
    assert.equal(location.searchParams.get('error'), 'invalid_request');
    assert.equal(location.searchParams.get('state'), 's');
  });
});
