/** Tool registry. Every call passes the checks here before its handler runs. */
import { loadConfig, resolveRepo, type Config, type Env } from '../config.ts';
import { GitHub, GitHubError } from '../github.ts';
import { branchName, requiredString, ToolError, type Args } from '../validate.ts';
import { actionTools } from './actions.ts';
import { readTools } from './read.ts';
import { stringParam, type Tool, type ToolResult } from './types.ts';
import { writeTools } from './write.ts';

export const tools: Tool[] = [...readTools, ...writeTools, ...actionTools];

function repoParam({ allowedRepos, allowedOwner }: Config) {
  if (allowedRepos !== '*') return stringParam('Repository as "owner/name".', { enum: allowedRepos });
  return stringParam(
    `Repository as "owner/name", for example "${allowedOwner}/my-app". Only repositories owned by ${allowedOwner} are allowed.`,
  );
}

export function describeTools(config: Config) {
  const repo = repoParam(config);
  return tools.map((tool) => ({
    name: tool.name,
    title: tool.title,
    description: tool.description,
    inputSchema: {
      type: 'object',
      properties: tool.accountWide ? tool.properties : { repo, ...tool.properties },
      required: tool.accountWide ? tool.required : ['repo', ...tool.required],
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
  const known = [...(tool.accountWide ? [] : ['repo']), ...Object.keys(tool.properties)];
  const unknown = Object.keys(args).filter((key) => !known.includes(key));
  if (unknown.length > 0) {
    const accepts = known.length > 0 ? `accepts: ${known.join(', ')}` : 'takes no arguments';
    throw new ToolError(`Unknown argument(s) ${unknown.join(', ')}. ${tool.name} ${accepts}.`);
  }
  if (tool.accountWide) return '';

  const requested = requiredString(args, 'repo').trim();
  const repo = resolveRepo(config, requested);
  if (!repo) {
    throw new ToolError(
      config.allowedRepos === '*'
        ? `Repository "${requested}" is not allowed. Use "owner/name" with ${config.allowedOwner} as the owner.`
        : `Repository "${requested}" is not in ALLOWED_REPOS. Allowed: ${config.allowedRepos.join(', ')}.`,
    );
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
    const config = loadConfig(env);
    const repo = checkArguments(tool, config, args);
    if (!env.GITHUB_TOKEN) throw new ToolError('The server has no GITHUB_TOKEN secret configured.');
    // With "*" the owner is the only limit, so never follow a transferred repository to another one.
    const github = new GitHub(env.GITHUB_TOKEN, { followRedirects: config.allowedRepos !== '*' });
    return await tool.run(github, repo, args, config);
  } catch (error) {
    if (!(error instanceof ToolError || error instanceof GitHubError)) console.error(`Tool ${name} failed:`, error);
    const text = error instanceof Error ? error.message : String(error);
    return { content: [{ type: 'text', text }], isError: true };
  }
}
