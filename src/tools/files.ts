/** GitHub file and commit operations shared by the read and write tools. */
import { base64Decode, base64Encode, utf8Encode } from '../encoding.ts';
import { encodePath, GitHub, GitHubError } from '../github.ts';
import { ToolError } from '../validate.ts';

export interface ContentEntry {
  type: 'file' | 'dir' | 'symlink' | 'submodule';
  name: string;
  path: string;
  sha: string;
  size: number;
  content?: string;
  encoding?: string;
  target?: string;
  entries?: ContentEntry[];
}

export function contentsUrl(repo: string, path: string): string {
  return path ? `/repos/${repo}/contents/${encodePath(path)}` : `/repos/${repo}/contents`;
}

export function getContents(github: GitHub, repo: string, path: string, ref?: string): Promise<ContentEntry> {
  // The "object" media type returns one shape for files and directories, and works above 1 MB.
  return github.json<ContentEntry>('GET', contentsUrl(repo, path), {
    query: { ref },
    accept: 'application/vnd.github.object+json',
  });
}

export async function findContents(github: GitHub, repo: string, path: string, ref: string): Promise<ContentEntry | null> {
  try {
    return await getContents(github, repo, path, ref);
  } catch (error) {
    if (error instanceof GitHubError && error.status === 404) return null;
    throw error;
  }
}

export function assertFile(entry: ContentEntry, path: string): void {
  if (entry.type === 'dir') throw new ToolError(`"${path}" is a directory, not a file.`);
  if (entry.type === 'submodule') throw new ToolError(`"${path}" is a Git submodule, not a file.`);
  if (entry.type === 'symlink') throw new ToolError(`"${path}" is a symlink to "${entry.target ?? '?'}".`);
}

/** Head commit of a branch. Exact match only, so nothing but a real branch can be written. */
export async function getBranchHead(github: GitHub, repo: string, branch: string): Promise<string> {
  try {
    const ref = await github.json<{ ref: string; object: { sha: string } }>(
      'GET',
      `/repos/${repo}/git/ref/heads/${encodePath(branch)}`,
    );
    if (ref.ref === `refs/heads/${branch}`) return ref.object.sha;
  } catch (error) {
    if (!(error instanceof GitHubError && error.status === 404)) throw error;
  }
  throw new ToolError(`Branch "${branch}" does not exist in ${repo}. Create it with create_branch first.`);
}

export interface FileWrite {
  path: string;
  content: string;
}

export type CommitResult =
  | { committed: false }
  | { committed: true; commitSha: string; files: { path: string; action: 'created' | 'updated' }[]; warning?: string };

interface TreeEntry {
  path: string;
  mode: string;
  type: 'blob' | 'tree' | 'commit';
  sha: string;
}

/**
 * Writes any number of files as ONE commit through the Git Data API, keeping each existing
 * file's mode (for example the executable bit on `gradlew`). The branch moves only as a
 * fast-forward, so either every file lands or none does.
 */
export async function commitFiles(
  github: GitHub,
  repo: string,
  branch: string,
  head: string,
  files: FileWrite[],
  message: string,
): Promise<CommitResult> {
  const headCommit = await github.json<{ tree: { sha: string } }>('GET', `/repos/${repo}/git/commits/${head}`);
  const baseTree = headCommit.tree.sha;
  const tree = await github.json<{ tree: TreeEntry[]; truncated: boolean }>('GET', `/repos/${repo}/git/trees/${baseTree}`, {
    query: { recursive: 1 },
  });
  const existing = new Map(tree.tree.map((entry) => [entry.path, entry]));

  for (const { path } of files) {
    const current = existing.get(path);
    if (current && (current.type !== 'blob' || current.mode === '120000')) {
      throw new ToolError(`"${path}" is a directory, submodule or symlink and cannot be overwritten.`);
    }
    const segments = path.split('/');
    for (let i = 1; i < segments.length; i++) {
      const parent = segments.slice(0, i).join('/');
      // Writing "below" a file or submodule would silently replace it with a folder.
      if ((existing.get(parent)?.type ?? 'tree') !== 'tree') {
        throw new ToolError(`"${parent}" is a file or submodule, so "${path}" cannot be created.`);
      }
    }
  }

  const entries: TreeEntry[] = [];
  // Sequential on purpose: GitHub asks clients not to create content concurrently.
  for (const file of files) {
    const blob = await github.json<{ sha: string }>('POST', `/repos/${repo}/git/blobs`, {
      body: { content: base64Encode(utf8Encode(file.content)), encoding: 'base64' },
    });
    entries.push({ path: file.path, mode: existing.get(file.path)?.mode ?? '100644', type: 'blob', sha: blob.sha });
  }

  const newTree = await github.json<{ sha: string }>('POST', `/repos/${repo}/git/trees`, {
    body: { base_tree: baseTree, tree: entries },
  });
  // Identical content: skip the empty commit, which would start a pointless CI run.
  if (newTree.sha === baseTree) return { committed: false };

  const commit = await github.json<{ sha: string }>('POST', `/repos/${repo}/git/commits`, {
    body: { message, tree: newTree.sha, parents: [head] },
  });
  try {
    await github.request('PATCH', `/repos/${repo}/git/refs/heads/${encodePath(branch)}`, {
      body: { sha: commit.sha, force: false },
    });
  } catch (error) {
    if (error instanceof GitHubError && error.status === 422) {
      throw new ToolError(`Nothing was written: branch "${branch}" could not be fast-forwarded. ${error.message}`);
    }
    throw error;
  }

  return {
    committed: true,
    commitSha: commit.sha,
    files: files.map(({ path }) => ({ path, action: existing.has(path) ? 'updated' : 'created' })),
    ...(tree.truncated
      ? { warning: 'The repository tree was too large to list fully; unlisted files were written as non-executable.' }
      : {}),
  };
}

function hasShebang(entry: ContentEntry): boolean {
  const start = base64Decode((entry.content ?? '').slice(0, 8).replace(/\s/g, '').slice(0, 4));
  return start[0] === 0x23 && start[1] === 0x21;
}

/** Creates or updates one file. `existing` must have been read at `head`. */
export async function saveFile(
  github: GitHub,
  repo: string,
  branch: string,
  head: string,
  existing: ContentEntry | null,
  { path, content }: FileWrite,
  message: string,
): Promise<Record<string, unknown>> {
  // The Contents API cannot set file modes and can drop the executable bit, so scripts such
  // as `gradlew` go through the Git Data API, which keeps the current mode.
  if (existing && hasShebang(existing)) {
    const result = await commitFiles(github, repo, branch, head, [{ path, content }], message);
    if (!result.committed) return { repo, branch, path, action: 'unchanged' };
    const url = `https://github.com/${repo}/commit/${result.commitSha}`;
    return { repo, branch, path, action: 'updated', commit_sha: result.commitSha, commit_url: url };
  }

  const response = await github.json<{ content: { sha: string }; commit: { sha: string; html_url: string } }>(
    'PUT',
    contentsUrl(repo, path),
    {
      body: {
        message,
        content: base64Encode(utf8Encode(content)),
        branch,
        ...(existing ? { sha: existing.sha } : {}),
      },
    },
  );
  return {
    repo,
    branch,
    path,
    action: existing ? 'updated' : 'created',
    commit_sha: response.commit.sha,
    commit_url: response.commit.html_url,
    file_sha: response.content.sha,
  };
}
