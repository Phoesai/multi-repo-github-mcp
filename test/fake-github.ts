/**
 * In-memory stand-in for the parts of the GitHub REST API the server uses. It keeps real
 * git-like objects (blobs, trees with modes, commits, refs) so that commits, fast-forward
 * checks and file modes behave like GitHub. Its Contents API writes mode 100644, which is
 * what GitHub's has been reported to do.
 */
import { createHash } from 'node:crypto';

interface Node {
  mode: string;
  sha: string;
}
type Tree = Map<string, Node>;
interface Commit {
  tree: string;
  parents: string[];
  message: string;
}

const hash = (data: string | Uint8Array) => createHash('sha1').update(data).digest('hex');

export class FakeRepo {
  blobs = new Map<string, Buffer>();
  trees = new Map<string, Tree>();
  commits = new Map<string, Commit>();
  branches = new Map<string, string>();
  pulls: Record<string, any>[] = [];
  dispatches: any[] = [];
  runs: Record<string, any>[] = [];
  jobs = new Map<string, Record<string, any>[]>();
  jobLogs = new Map<string, string>();
  private counter = 0;

  constructor(files: Record<string, string | Buffer | { content: string; mode: string }>) {
    const tree: Tree = new Map();
    for (const [path, value] of Object.entries(files)) {
      const isObject = typeof value === 'object' && !Buffer.isBuffer(value);
      const content = Buffer.from(isObject ? value.content : (value as string | Buffer));
      tree.set(path, { mode: isObject ? value.mode : '100644', sha: this.putBlob(content) });
    }
    this.branches.set('main', this.putCommit(this.putTree(tree), [], 'Initial commit'));
  }

  putBlob(content: Buffer): string {
    const sha = hash(Buffer.concat([Buffer.from(`blob ${content.length}\0`), content]));
    this.blobs.set(sha, content);
    return sha;
  }

  putTree(tree: Tree): string {
    const sha = hash(JSON.stringify([...tree].sort(([a], [b]) => a.localeCompare(b))));
    this.trees.set(sha, new Map(tree));
    return sha;
  }

  putCommit(tree: string, parents: string[], message: string): string {
    const sha = hash(JSON.stringify([tree, parents, message, this.counter++]));
    this.commits.set(sha, { tree, parents, message });
    return sha;
  }

  resolve(ref: string): string | undefined {
    return this.branches.get(ref) ?? (this.commits.has(ref) ? ref : undefined);
  }

  filesAt(ref: string): Tree {
    return this.trees.get(this.commits.get(this.resolve(ref)!)!.tree)!;
  }

  read(ref: string, path: string): string | undefined {
    const node = this.filesAt(ref).get(path);
    return node ? this.blobs.get(node.sha)!.toString('utf8') : undefined;
  }

  commitChange(branch: string, message: string, change: (tree: Tree) => void): string {
    const head = this.branches.get(branch)!;
    const tree = new Map(this.trees.get(this.commits.get(head)!.tree));
    change(tree);
    const sha = this.putCommit(this.putTree(tree), [head], message);
    this.branches.set(branch, sha);
    return sha;
  }

  isAncestor(ancestor: string, of: string): boolean {
    let current: string | undefined = of;
    while (current) {
      if (current === ancestor) return true;
      current = this.commits.get(current)?.parents[0];
    }
    return false;
  }
}

const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status });
const notFound = () => json({ message: 'Not Found' }, 404);

export class FakeGitHub {
  repos = new Map<string, FakeRepo>();
  requests: { method: string; url: string; authorization: string | null; redirect: string }[] = [];
  /** Names that were renamed or transferred: GitHub redirects requests for them. */
  moved = new Set<string>();
  userRepos: Record<string, unknown>[] = [];
  userReposHasMore = false;
  token: string;

  constructor(token: string) {
    this.token = token;
  }

  async handle(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const authorization = request.headers.get('authorization');
    this.requests.push({ method: request.method, url: request.url, authorization, redirect: request.redirect });

    if (url.host === 'logs.example.test') {
      const [, repoName, jobId] = /^\/(.+)\/(\d+)$/.exec(url.pathname)!;
      return new Response(this.repos.get(repoName!)!.jobLogs.get(jobId!));
    }
    if (url.host !== 'api.github.com') return new Response('unexpected host', { status: 500 });
    if (authorization !== `Bearer ${this.token}`) return json({ message: 'Bad credentials' }, 401);
    if (!request.headers.get('user-agent')) return json({ message: 'User-Agent required' }, 403);

    const body = request.method === 'GET' ? undefined : ((await request.json().catch(() => undefined)) as any);
    if (url.pathname === '/search/code') return this.search(url.searchParams.get('q')!);
    if (url.pathname === '/user/repos') {
      const next = '<https://api.github.com/user/repos?page=2>; rel="next"';
      return new Response(JSON.stringify(this.userRepos), { headers: this.userReposHasMore ? { Link: next } : {} });
    }

    const match = /^\/repos\/([^/]+\/[^/]+)\/(.*)$/.exec(url.pathname);
    if (match && this.moved.has(match[1]!)) {
      const headers = { Location: `https://api.github.com/repositories/1/${match[2]}` };
      return new Response(JSON.stringify({ message: 'Moved Permanently' }), { status: 301, headers });
    }
    // Like GitHub, owner and repository names are case-insensitive.
    const repo = match && [...this.repos].find(([name]) => name.toLowerCase() === match[1]!.toLowerCase())?.[1];
    if (!repo) return notFound();
    const route = `${request.method} ${decodeURIComponent(match![2]!)}`;
    const accept = request.headers.get('accept') ?? '';
    let found: RegExpExecArray | null;

    if ((found = /^GET contents(?:\/(.*))?$/.exec(route))) {
      return this.getContents(repo, found[1] ?? '', url.searchParams.get('ref') ?? 'main', accept);
    }
    if ((found = /^(PUT|DELETE) contents\/(.*)$/.exec(route))) {
      return this.writeContents(match![1]!, repo, found[1]!, found[2]!, body);
    }
    if ((found = /^GET git\/ref\/heads\/(.*)$/.exec(route))) {
      const sha = repo.branches.get(found[1]!);
      return sha ? json({ ref: `refs/heads/${found[1]}`, object: { sha, type: 'commit' } }) : notFound();
    }
    if (route === 'POST git/refs') {
      const branch = body.ref.replace('refs/heads/', '');
      if (repo.branches.has(branch)) return json({ message: 'Reference already exists' }, 422);
      repo.branches.set(branch, body.sha);
      return json({ ref: body.ref, object: { sha: body.sha } }, 201);
    }
    if ((found = /^PATCH git\/refs\/heads\/(.*)$/.exec(route))) {
      const head = repo.branches.get(found[1]!);
      if (!head) return notFound();
      if (!body.force && !repo.isAncestor(head, body.sha)) return json({ message: 'Update is not a fast forward' }, 422);
      repo.branches.set(found[1]!, body.sha);
      return json({ ref: `refs/heads/${found[1]}`, object: { sha: body.sha } });
    }
    if ((found = /^GET git\/commits\/(\w+)$/.exec(route))) {
      const commit = repo.commits.get(found[1]!);
      return commit ? json({ sha: found[1], tree: { sha: commit.tree } }) : notFound();
    }
    if (route === 'POST git/commits') {
      return json({ sha: repo.putCommit(body.tree, body.parents, body.message) }, 201);
    }
    if ((found = /^GET git\/trees\/(\w+)$/.exec(route))) {
      const tree = repo.trees.get(found[1]!);
      if (!tree) return notFound();
      const entries = [...tree].map(([path, node]) => ({
        path,
        mode: node.mode,
        type: node.mode === '160000' ? 'commit' : 'blob',
        sha: node.sha,
      }));
      const folders = new Set([...tree.keys()].flatMap((path) => parents(path)));
      for (const path of folders) entries.push({ path, mode: '040000', type: 'tree', sha: hash(`tree:${path}`) });
      return json({ sha: found[1], tree: entries, truncated: false });
    }
    if (route === 'POST git/trees') {
      const tree = new Map(repo.trees.get(body.base_tree));
      for (const entry of body.tree) tree.set(entry.path, { mode: entry.mode, sha: entry.sha });
      return json({ sha: repo.putTree(tree) }, 201);
    }
    if (route === 'POST git/blobs') {
      return json({ sha: repo.putBlob(Buffer.from(body.content, body.encoding === 'base64' ? 'base64' : 'utf8')) }, 201);
    }
    if ((found = /^GET git\/blobs\/(\w+)$/.exec(route))) {
      const blob = repo.blobs.get(found[1]!)!;
      return json({ sha: found[1], size: blob.length, encoding: 'base64', content: wrapBase64(blob) });
    }
    if (route === 'GET commits') {
      let sha = repo.resolve(url.searchParams.get('sha') ?? 'main');
      if (!sha) return notFound();
      const list = [];
      while (sha && list.length < Number(url.searchParams.get('per_page') ?? 30)) {
        const commit: Commit = repo.commits.get(sha)!;
        list.push({ sha, commit: { message: commit.message, author: { name: 'Tester', date: '2026-12-22T00:00:00Z' } } });
        sha = commit.parents[0];
      }
      return json(list);
    }
    if ((found = /^GET commits\/(.*)$/.exec(route))) {
      const sha = repo.resolve(found[1]!);
      return sha ? new Response(sha) : json({ message: `No commit found for SHA: ${found[1]}` }, 422);
    }
    if (route === 'POST pulls') {
      if (!repo.branches.has(body.head)) return json({ message: 'Validation Failed', errors: [{ field: 'head', code: 'invalid' }] }, 422);
      const number = repo.pulls.length + 1;
      const pull = {
        number,
        title: body.title,
        body: body.body,
        state: 'open',
        draft: false,
        html_url: `https://github.com/${match![1]}/pull/${number}`,
        updated_at: '2026-12-22T00:00:00Z',
        user: { login: 'tester' },
        head: { ref: body.head },
        base: { ref: body.base },
      };
      repo.pulls.push(pull);
      return json(pull, 201);
    }
    if (route === 'GET pulls') {
      const state = url.searchParams.get('state');
      return json(repo.pulls.filter((pull) => state === 'all' || pull.state === state));
    }
    if ((found = /^POST actions\/workflows\/([^/]+)\/dispatches$/.exec(route))) {
      if (found[1] !== 'build.yml') return notFound();
      repo.dispatches.push(body);
      if (!body.return_run_details) return new Response(null, { status: 204 });
      return json({ workflow_run_id: 9876543210, html_url: `https://github.com/${match![1]}/actions/runs/9876543210` });
    }
    if (/^GET actions(\/workflows\/[^/]+)?\/runs$/.test(route)) {
      return json({ total_count: repo.runs.length, workflow_runs: repo.runs });
    }
    if ((found = /^GET actions\/runs\/(\d+)\/jobs$/.exec(route))) {
      const jobs = repo.jobs.get(found[1]!);
      return jobs ? json({ total_count: jobs.length, jobs }) : notFound();
    }
    if ((found = /^GET actions\/jobs\/(\d+)\/logs$/.exec(route))) {
      if (!repo.jobLogs.has(found[1]!)) return notFound();
      return new Response(null, {
        status: 302,
        headers: { Location: `https://logs.example.test/${match![1]}/${found[1]}` },
      });
    }
    return notFound();
  }

  private getContents(repo: FakeRepo, path: string, ref: string, accept: string): Response {
    if (!repo.resolve(ref)) return json({ message: `No commit found for the ref ${ref}` }, 404);
    const tree = repo.filesAt(ref);
    const name = path.split('/').at(-1)!;
    const node = tree.get(path);
    if (node) {
      if (node.mode === '160000') return json({ type: 'submodule', name, path, sha: node.sha, size: 0 });
      const blob = repo.blobs.get(node.sha)!;
      if (accept.includes('raw')) return new Response(new Uint8Array(blob));
      const large = blob.length > 1024 * 1024;
      return json({
        type: 'file',
        name,
        path,
        sha: node.sha,
        size: blob.length,
        content: large ? '' : wrapBase64(blob),
        encoding: large ? 'none' : 'base64',
      });
    }
    const prefix = path ? `${path}/` : '';
    const entries = new Map<string, unknown>();
    for (const [file, child] of tree) {
      if (!file.startsWith(prefix)) continue;
      const [first, ...rest] = file.slice(prefix.length).split('/');
      entries.set(
        first!,
        rest.length
          ? { type: 'dir', name: first, path: prefix + first, size: 0 }
          : { type: 'file', name: first, path: prefix + first, size: repo.blobs.get(child.sha)?.length ?? 0 },
      );
    }
    if (path && entries.size === 0) return notFound();
    return json({ type: 'dir', name, path, sha: hash(`tree:${path}`), size: 0, entries: [...entries.values()] });
  }

  private writeContents(fullName: string, repo: FakeRepo, method: string, path: string, body: any): Response {
    const branch = body.branch ?? 'main';
    if (!repo.branches.has(branch)) return json({ message: `Branch ${branch} not found` }, 404);
    const current = repo.filesAt(branch).get(path);
    if (method === 'PUT' && current && !body.sha) return json({ message: 'Invalid request.\n\n"sha" wasn\'t supplied.' }, 422);
    if (current?.sha !== body.sha) return json({ message: `${path} does not match ${body.sha}` }, 409);
    let blobSha = '';
    const commitSha = repo.commitChange(branch, body.message, (tree) => {
      if (method === 'DELETE') tree.delete(path);
      else {
        blobSha = repo.putBlob(Buffer.from(body.content, 'base64'));
        tree.set(path, { mode: '100644', sha: blobSha });
      }
    });
    return json(
      {
        content: method === 'DELETE' ? null : { sha: blobSha },
        commit: { sha: commitSha, html_url: `https://github.com/${fullName}/commit/${commitSha}` },
      },
      current ? 200 : 201,
    );
  }

  private search(q: string): Response {
    const [term, ...qualifiers] = q.split(' ');
    const fullName = qualifiers.find((part) => part.startsWith('repo:'))!.slice(5);
    const repo = this.repos.get(fullName)!;
    const items = [...repo.filesAt('main')]
      .filter(([, node]) => repo.blobs.get(node.sha)?.toString().includes(term!))
      .map(([path, node]) => ({
        path,
        sha: node.sha,
        html_url: `https://github.com/${fullName}/blob/main/${path}`,
        repository: { full_name: fullName },
        text_matches: [{ property: 'content', fragment: term }],
      }));
    return json({ total_count: items.length, incomplete_results: false, items });
  }
}

function parents(path: string): string[] {
  const segments = path.split('/');
  return segments.slice(1).map((_, i) => segments.slice(0, i + 1).join('/'));
}

/** GitHub wraps Base64 content in 60-character lines. */
function wrapBase64(data: Buffer): string {
  return data.toString('base64').replace(/.{60}/g, '$&\n');
}
