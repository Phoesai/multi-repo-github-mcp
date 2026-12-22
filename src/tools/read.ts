import { resolveRepo } from '../config.ts';
import { base64Decode, truncateUtf8, utf8DecodeText } from '../encoding.ts';
import { optionalInteger, optionalString, repoPath, requiredString, textFilePath, ToolError } from '../validate.ts';
import { assertFile, contentsUrl, getContents } from './files.ts';
import { jsonResult, PATH_PARAM, REF_PARAM, stringParam, type Tool } from './types.ts';

const MAX_READ_BYTES = 100 * 1024;

/** Reads at most `limit` bytes of a response body and discards the rest. */
async function readHead(response: Response, limit: number): Promise<Uint8Array> {
  const out = new Uint8Array(limit);
  let length = 0;
  const reader = response.body!.getReader();
  while (length < limit) {
    const { done, value } = await reader.read();
    if (done) break;
    const part = value.subarray(0, limit - length);
    out.set(part, length);
    length += part.length;
  }
  await reader.cancel();
  return out.subarray(0, length);
}

interface Repository {
  full_name: string;
  private: boolean;
  default_branch: string;
  updated_at: string;
}

const listRepos: Tool = {
  name: 'list_repos',
  title: 'List repositories',
  description:
    'Lists the repositories of the connected GitHub account that this server may use, most recently updated ' +
    'first, with visibility and default branch.',
  access: 'read',
  accountWide: true,
  properties: {},
  required: [],
  async run(github, _repo, _args, config) {
    const response = await github.request('GET', '/user/repos', {
      query: { affiliation: 'owner', per_page: 100, sort: 'updated' },
    });
    const owned = (await response.json()) as Repository[];
    return jsonResult({
      // Repositories that the other tools would refuse are left out.
      repositories: owned
        .filter((item) => resolveRepo(config, item.full_name) !== null)
        .map((item) => ({
          full_name: item.full_name,
          private: item.private,
          default_branch: item.default_branch,
          updated_at: item.updated_at,
        })),
      ...(response.headers.get('link')?.includes('rel="next"')
        ? { warning: 'Only the 100 most recently updated repositories were checked.' }
        : {}),
    });
  },
};

const listFiles: Tool = {
  name: 'list_files',
  title: 'List files',
  description: 'Lists the files and folders in a repository directory, with the type and size of each entry.',
  access: 'read',
  properties: {
    path: stringParam('Directory path such as "app/src/main". The repository root is listed when omitted.'),
    ref: REF_PARAM,
  },
  required: [],
  async run(github, repo, args) {
    let path = (optionalString(args, 'path') ?? '').replace(/\/+$/, '');
    if (path === '.') path = '';
    if (path) repoPath(path);
    const ref = optionalString(args, 'ref');
    const entry = await getContents(github, repo, path, ref);
    if (!entry.entries) {
      return jsonResult({ repo, path, type: entry.type, size: entry.size, note: 'This path is not a directory.' });
    }
    return jsonResult({
      repo,
      path: path || '/',
      ref: ref ?? 'default branch',
      entries: entry.entries.map((item) => ({
        name: item.name,
        path: item.path,
        type: item.type,
        ...(item.type === 'file' ? { size: item.size } : {}),
      })),
      ...(entry.entries.length >= 1000 ? { warning: 'GitHub lists at most 1,000 entries per directory.' } : {}),
    });
  },
};

const readFile: Tool = {
  name: 'read_file',
  title: 'Read file',
  description:
    'Reads a UTF-8 text file. Returns metadata, including the blob sha, followed by the content. ' +
    'Files over 100 KB are truncated. Binary files are refused.',
  access: 'read',
  properties: { path: PATH_PARAM, ref: REF_PARAM },
  required: ['path'],
  async run(github, repo, args) {
    const path = textFilePath(requiredString(args, 'path'));
    const ref = optionalString(args, 'ref');
    const entry = await getContents(github, repo, path, ref);
    assertFile(entry, path);

    let bytes: Uint8Array;
    if (entry.encoding === 'base64' && entry.content !== undefined) {
      // Decode only what can be returned (Base64 is 4/3 of the size, plus line breaks).
      bytes = base64Decode(entry.content.slice(0, MAX_READ_BYTES * 1.5));
    } else {
      // Above 1 MB the JSON response has no content; stream just the part that is returned.
      const raw = await github.request('GET', contentsUrl(repo, path), {
        query: { ref },
        accept: 'application/vnd.github.raw+json',
      });
      bytes = await readHead(raw, MAX_READ_BYTES + 4);
    }

    const truncated = entry.size > MAX_READ_BYTES;
    const text = utf8DecodeText(truncated ? truncateUtf8(bytes, MAX_READ_BYTES) : bytes);
    if (text === null) throw new ToolError(`"${path}" is binary or not valid UTF-8 text.`);

    const metadata = {
      repo,
      path,
      ref: ref ?? 'default branch',
      sha: entry.sha,
      size: entry.size,
      truncated,
      ...(truncated ? { warning: `Only the first 100 KB of ${entry.size} bytes are shown.` } : {}),
    };
    return {
      content: [
        { type: 'text', text: JSON.stringify(metadata) },
        { type: 'text', text },
      ],
    };
  },
};

interface SearchResponse {
  total_count: number;
  incomplete_results: boolean;
  items: {
    path: string;
    sha: string;
    html_url: string;
    repository: { full_name: string };
    text_matches?: { property: string; fragment: string }[];
  }[];
}

const searchCode: Tool = {
  name: 'search_code',
  title: 'Search code',
  description:
    'Searches file contents in one repository with GitHub code search. Only the default branch and files ' +
    'under 384 KB are indexed, so recent pushes may be missing.',
  access: 'read',
  properties: {
    query: stringParam('Search terms, optionally with qualifiers such as "path:app/src" or "language:kotlin".'),
  },
  required: ['query'],
  async run(github, repo, args) {
    const query = requiredString(args, 'query').trim();
    // These qualifiers would widen the search beyond the allowed repository.
    if (/(^|[\s(-])(repo|org|user|owner):(?=\S)/i.test(query)) {
      throw new ToolError('The query must not contain repo:, org:, user: or owner: qualifiers. Use the "repo" argument.');
    }
    const result = await github.json<SearchResponse>('GET', '/search/code', {
      query: { q: `${query} repo:${repo}`, per_page: 20 },
      accept: 'application/vnd.github.text-match+json',
    });
    return jsonResult({
      repo,
      query,
      total_count: result.total_count,
      incomplete_results: result.incomplete_results,
      results: result.items
        .filter((item) => item.repository.full_name.toLowerCase() === repo.toLowerCase())
        .map((item) => ({
          path: item.path,
          sha: item.sha,
          url: item.html_url,
          matches: (item.text_matches ?? [])
            .filter((match) => match.property === 'content')
            .map((match) => match.fragment),
        })),
    });
  },
};

interface CommitSummary {
  sha: string;
  commit: { message: string; author: { name: string; date: string } | null };
}

const listCommits: Tool = {
  name: 'list_commits',
  title: 'List commits',
  description: 'Lists recent commits, newest first.',
  access: 'read',
  properties: {
    ref: REF_PARAM,
    limit: { type: 'integer', minimum: 1, maximum: 100, description: 'Number of commits to return (default 20).' },
  },
  required: [],
  async run(github, repo, args) {
    const ref = optionalString(args, 'ref');
    const commits = await github.json<CommitSummary[]>('GET', `/repos/${repo}/commits`, {
      query: { sha: ref, per_page: optionalInteger(args, 'limit', 20, 100) },
    });
    return jsonResult({
      repo,
      ref: ref ?? 'default branch',
      commits: commits.map((item) => ({
        sha: item.sha,
        message: item.commit.message.slice(0, 500),
        author: item.commit.author?.name,
        date: item.commit.author?.date,
      })),
    });
  },
};

export const readTools: Tool[] = [listRepos, listFiles, readFile, searchCode, listCommits];
