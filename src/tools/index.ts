/** Tool registry. Every call passes the checks here before its handler runs. */
import { loadConfig, type Config, type Env } from '../config.ts';
import { GitHub, GitHubError } from '../github.ts';
import { branchName, requiredString, ToolError, type Args } from '../validate.ts';
import { actionTools } from './actions.ts';
import { readTools } from './read.ts';
import type { Tool, ToolResult } from './types.ts';
import { writeTools } from './write.ts';

export const tools: Tool[] = [...readTools, ...writeTools, ...actionTools];

export function describeTools(config: Config) {
  return tools.map((tool) => ({
    name: tool.name,
    title: tool.title,
    description: tool.description,
    inputSchema: {
      type: 'object',
      properties: {
        repo: { type: 'string', enum: config.allowedRepos, description: 'Repository as "owner/name".' },
        ...tool.properties,
      },
      required: ['repo', ...tool.required],
      additionalProperties: false,
    },
    annotations: {
      title: tool.title,
      readOnlyHint: tool.access === 'read',
      destructiveHint: tool.access === 'write',
      openWorldHint: tool.openWorld ?? false,
    },
  }));
}

function checkArguments(tool: Tool, config: Config, args: Args): string {
  // Silently ignoring a misspelt argument (say "branch" for "ref") would act on the wrong data.
  const known = ['repo', ...Object.keys(tool.properties)];
  const unknown = Object.keys(args).filter((key) => !known.includes(key));
  if (unknown.length > 0) {
    throw new ToolError(`Unknown argument(s) ${unknown.join(', ')}. ${tool.name} accepts: ${known.join(', ')}.`);
  }

  const requested = requiredString(args, 'repo').trim();
  const repo = config.allowedRepos.find((allowed) => allowed.toLowerCase() === requested.toLowerCase());
  if (!repo) {
    throw new ToolError(`Repository "${requested}" is not in ALLOWED_REPOS. Allowed: ${config.allowedRepos.join(', ')}.`);
  }

  if (tool.writesBranch) {
    const branch = branchName(requiredString(args, 'branch'), 'branch');
    if (config.protectedBranches.includes(branch.toLowerCase())) {
      throw new ToolError(
        `Branch "${branch}" is protected. Commit to a feature branch (create_branch) and open a pull request ` +
          '(create_pull_request) instead.',
      );
    }
  }
  return repo;
}

/** Returns null for an unknown tool name; every other failure becomes an `isError` result. */
export async function callTool(env: Env, name: string, args: Args): Promise<ToolResult | null> {
  const tool = tools.find((candidate) => candidate.name === name);
  if (!tool) return null;
  try {
    const repo = checkArguments(tool, loadConfig(env), args);
    if (!env.GITHUB_TOKEN) throw new ToolError('The server has no GITHUB_TOKEN secret configured.');
    return await tool.run(new GitHub(env.GITHUB_TOKEN), repo, args);
  } catch (error) {
    if (!(error instanceof ToolError || error instanceof GitHubError)) console.error(`Tool ${name} failed:`, error);
    const text = error instanceof Error ? error.message : String(error);
    return { content: [{ type: 'text', text }], isError: true };
  }
}
