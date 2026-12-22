import { base64Decode, utf8DecodeText } from '../encoding.ts';
import { encodePath, GitHubError } from '../github.ts';
import {
  branchName,
  optionalString,
  repoPath,
  requiredString,
  textArg,
  textFilePath,
  ToolError,
  type Args,
} from '../validate.ts';
import {
  assertFile,
  commitFiles,
  contentsUrl,
  findContents,
  getBranchHead,
  saveFile,
  type FileWrite,
} from './files.ts';
import { BRANCH_PARAM, jsonResult, MESSAGE_PARAM, PATH_PARAM, stringParam, type Tool } from './types.ts';

// write_files uses files + 6 GitHub requests; the Workers Free plan allows 50 per invocation.
export const MAX_FILES_PER_COMMIT = 40;
const MAX_EDIT_BYTES = 2 * 1024 * 1024;

const createBranch: Tool = {
  name: 'create_branch',
  title: 'Create branch',
  description: 'Creates a new branch starting at an existing branch, tag or commit SHA (main by default).',
  access: 'write',
  writesBranch: true,
  properties: {
    branch: stringParam('Name of the new branch, e.g. "feature/login".'),
    from: stringParam('Branch, tag or commit SHA to start from. Default "main".'),
  },
  required: ['branch'],
  async run(github, repo, args) {
    const branch = requiredString(args, 'branch');
    const from = branchName(optionalString(args, 'from') ?? 'main', 'from');
    let sha: string;
    try {
      const response = await github.request('GET', `/repos/${repo}/commits/${encodePath(from)}`, {
        accept: 'application/vnd.github.sha',
      });
      sha = (await response.text()).trim();
    } catch (error) {
      if (error instanceof GitHubError && (error.status === 404 || error.status === 422)) {
        throw new ToolError(`"${from}" is not a branch, tag or commit in ${repo}. ${error.message}`);
      }
      throw error;
    }
    await github.request('POST', `/repos/${repo}/git/refs`, { body: { ref: `refs/heads/${branch}`, sha } });
    return jsonResult({ repo, branch, from, sha, message: 'Branch created.' });
  },
};

const writeFile: Tool = {
  name: 'write_file',
  title: 'Write file',
  description: 'Creates or fully replaces one text file with a new commit on a non-protected branch.',
  access: 'write',
  writesBranch: true,
  properties: {
    branch: BRANCH_PARAM,
    path: PATH_PARAM,
    content: stringParam('Complete new file content as UTF-8 text.'),
    message: MESSAGE_PARAM,
  },
  required: ['branch', 'path', 'content', 'message'],
  async run(github, repo, args) {
    const branch = requiredString(args, 'branch');
    const path = textFilePath(requiredString(args, 'path'));
    const content = textArg(args, 'content');
    const message = requiredString(args, 'message');
    const head = await getBranchHead(github, repo, branch);
    const existing = await findContents(github, repo, path, head);
    if (existing) assertFile(existing, path);
    return jsonResult(await saveFile(github, repo, branch, head, existing, { path, content }, message));
  },
};

function parseFiles(value: unknown): FileWrite[] {
  if (!Array.isArray(value) || value.length === 0) throw new ToolError('"files" must be a non-empty array.');
  if (value.length > MAX_FILES_PER_COMMIT) {
    throw new ToolError(`"files" can hold at most ${MAX_FILES_PER_COMMIT} entries per commit.`);
  }
  const files = value.map((item: unknown) => {
    if (typeof item !== 'object' || item === null) throw new ToolError('Each file must be an object with path and content.');
    const file = item as Args;
    return { path: textFilePath(requiredString(file, 'path')), content: textArg(file, 'content') };
  });
  const paths = new Set(files.map((file) => file.path));
  if (paths.size !== files.length) throw new ToolError('"files" lists the same path more than once.');
  for (const path of paths) {
    const segments = path.split('/');
    for (let i = 1; i < segments.length; i++) {
      if (paths.has(segments.slice(0, i).join('/'))) throw new ToolError(`"${path}" conflicts with another file path.`);
    }
  }
  return files;
}

const writeFiles: Tool = {
  name: 'write_files',
  title: 'Write several files',
  description:
    `Creates or replaces up to ${MAX_FILES_PER_COMMIT} text files in a single atomic commit on a ` +
    'non-protected branch, so CI runs once for the whole change.',
  access: 'write',
  writesBranch: true,
  properties: {
    branch: BRANCH_PARAM,
    files: {
      type: 'array',
      minItems: 1,
      maxItems: MAX_FILES_PER_COMMIT,
      description: 'Files to write, each with its complete new content.',
      items: {
        type: 'object',
        properties: { path: PATH_PARAM, content: stringParam('Complete new file content as UTF-8 text.') },
        required: ['path', 'content'],
      },
    },
    message: MESSAGE_PARAM,
  },
  required: ['branch', 'files', 'message'],
  async run(github, repo, args) {
    const branch = requiredString(args, 'branch');
    const files = parseFiles(args.files);
    const message = requiredString(args, 'message');
    const head = await getBranchHead(github, repo, branch);
    const result = await commitFiles(github, repo, branch, head, files, message);
    if (!result.committed) {
      return jsonResult({ repo, branch, committed: false, message: 'No commit: every file already has this content.' });
    }
    return jsonResult({
      repo,
      branch,
      committed: true,
      commit_sha: result.commitSha,
      commit_url: `https://github.com/${repo}/commit/${result.commitSha}`,
      files: result.files,
      ...(result.warning ? { warning: result.warning } : {}),
    });
  },
};

function findAll(text: string, search: string): number[] {
  const positions: number[] = [];
  // Advancing by one also counts overlapping matches, which are ambiguous too.
  for (let at = text.indexOf(search); at !== -1 && positions.length < 100; at = text.indexOf(search, at + 1)) {
    positions.push(at);
  }
  return positions;
}

const lineNumber = (text: string, index: number) => text.slice(0, index).split('\n').length;

const editFile: Tool = {
  name: 'edit_file',
  title: 'Edit file',
  description:
    'Replaces one exact snippet of a text file and commits the result to a non-protected branch. The snippet ' +
    'must occur exactly once, including whitespace and line breaks.',
  access: 'write',
  writesBranch: true,
  properties: {
    branch: BRANCH_PARAM,
    path: PATH_PARAM,
    search: stringParam('Exact text to replace. Include enough surrounding lines to make it unique.'),
    replace: stringParam('Replacement text. An empty string deletes the snippet.'),
    message: MESSAGE_PARAM,
  },
  required: ['branch', 'path', 'search', 'replace', 'message'],
  async run(github, repo, args) {
    const branch = requiredString(args, 'branch');
    const path = textFilePath(requiredString(args, 'path'));
    const search = textArg(args, 'search');
    const replace = textArg(args, 'replace');
    const message = requiredString(args, 'message');
    if (search === '') throw new ToolError('"search" must not be empty.');
    if (search === replace) throw new ToolError('"search" and "replace" are identical, so there is nothing to change.');

    const head = await getBranchHead(github, repo, branch);
    const existing = await findContents(github, repo, path, head);
    if (!existing) throw new ToolError(`"${path}" does not exist on branch "${branch}".`);
    assertFile(existing, path);
    if (existing.size > MAX_EDIT_BYTES) throw new ToolError(`"${path}" is larger than 2 MB and cannot be edited here.`);

    let encoded = existing.content;
    if (existing.encoding !== 'base64' || encoded === undefined) {
      encoded = (await github.json<{ content: string }>('GET', `/repos/${repo}/git/blobs/${existing.sha}`)).content;
    }
    const text = utf8DecodeText(base64Decode(encoded));
    if (text === null) throw new ToolError(`"${path}" is binary or not valid UTF-8 text.`);

    const positions = findAll(text, search);
    if (positions.length === 0) {
      const crlf = text.includes('\r\n') && search.includes('\n') && !search.includes('\r\n');
      throw new ToolError(
        `No match in "${path}": "search" must match exactly, including whitespace and line breaks.` +
          (crlf ? ' This file uses CRLF (\\r\\n) line endings.' : ''),
      );
    }
    if (positions.length > 1) {
      const lines = positions.slice(0, 5).map((at) => lineNumber(text, at));
      throw new ToolError(
        `Ambiguous edit: "search" matches ${positions.length} places in "${path}" (starting at lines ` +
          `${lines.join(', ')}). Add surrounding lines so that it matches exactly once.`,
      );
    }

    const at = positions[0]!;
    // Slicing rather than String.replace, which would expand "$" sequences (common in Kotlin).
    const content = text.slice(0, at) + replace + text.slice(at + search.length);
    const result = await saveFile(github, repo, branch, head, existing, { path, content }, message);
    return jsonResult({ ...result, replaced_at_line: lineNumber(text, at) });
  },
};

const deleteFile: Tool = {
  name: 'delete_file',
  title: 'Delete file',
  description: 'Deletes one file with a commit on a non-protected branch.',
  access: 'write',
  writesBranch: true,
  properties: { branch: BRANCH_PARAM, path: PATH_PARAM, message: MESSAGE_PARAM },
  required: ['branch', 'path', 'message'],
  async run(github, repo, args) {
    const branch = requiredString(args, 'branch');
    const path = repoPath(requiredString(args, 'path'));
    const message = requiredString(args, 'message');
    const head = await getBranchHead(github, repo, branch);
    const existing = await findContents(github, repo, path, head);
    if (!existing) throw new ToolError(`"${path}" does not exist on branch "${branch}".`);
    if (existing.type === 'dir') throw new ToolError(`"${path}" is a directory; delete its files one at a time.`);

    const response = await github.json<{ commit: { sha: string; html_url: string } }>(
      'DELETE',
      contentsUrl(repo, path),
      { body: { message, sha: existing.sha, branch } },
    );
    return jsonResult({
      repo,
      branch,
      path,
      action: 'deleted',
      commit_sha: response.commit.sha,
      commit_url: response.commit.html_url,
    });
  },
};

interface PullRequest {
  number: number;
  title: string;
  state: string;
  draft?: boolean;
  html_url: string;
  updated_at: string;
  user: { login: string } | null;
  head: { ref: string };
  base: { ref: string };
}

const createPullRequest: Tool = {
  name: 'create_pull_request',
  title: 'Create pull request',
  description: 'Opens a pull request from a head branch into a base branch (main by default).',
  access: 'write',
  properties: {
    title: stringParam('Pull request title.'),
    head: stringParam('Branch that contains the changes.'),
    base: stringParam('Branch to merge into. Default "main".'),
    body: stringParam('Pull request description in Markdown.'),
  },
  required: ['title', 'head'],
  async run(github, repo, args) {
    const title = requiredString(args, 'title');
    const head = branchName(requiredString(args, 'head'), 'head');
    const base = branchName(optionalString(args, 'base') ?? 'main', 'base');
    if (head === base) throw new ToolError('"head" and "base" must be different branches.');
    const pull = await github.json<PullRequest>('POST', `/repos/${repo}/pulls`, {
      body: { title, head, base, body: optionalString(args, 'body') },
    });
    return jsonResult({ repo, number: pull.number, url: pull.html_url, state: pull.state, head, base });
  },
};

const listPullRequests: Tool = {
  name: 'list_pull_requests',
  title: 'List pull requests',
  description: 'Lists up to 30 pull requests, most recently updated first.',
  access: 'read',
  properties: { state: stringParam('Which pull requests to list. Default "open".', { enum: ['open', 'closed', 'all'] }) },
  required: [],
  async run(github, repo, args) {
    const state = optionalString(args, 'state') ?? 'open';
    if (!['open', 'closed', 'all'].includes(state)) throw new ToolError('"state" must be "open", "closed" or "all".');
    const pulls = await github.json<PullRequest[]>('GET', `/repos/${repo}/pulls`, {
      query: { state, sort: 'updated', direction: 'desc', per_page: 30 },
    });
    return jsonResult({
      repo,
      state,
      pull_requests: pulls.map((pull) => ({
        number: pull.number,
        title: pull.title,
        state: pull.state,
        draft: pull.draft,
        head: pull.head.ref,
        base: pull.base.ref,
        author: pull.user?.login,
        url: pull.html_url,
        updated_at: pull.updated_at,
      })),
    });
  },
};

export const writeTools: Tool[] = [
  createBranch,
  writeFile,
  writeFiles,
  editFile,
  deleteFile,
  createPullRequest,
  listPullRequests,
];
