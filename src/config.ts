/** Environment bindings. Secrets are set with `wrangler secret put`, never in source. */
export interface Env {
  GITHUB_TOKEN?: string;
  MCP_AUTH_TOKEN?: string;
  ALLOWED_REPOS?: string;
  ALLOWED_OWNER?: string;
  PROTECTED_BRANCHES?: string;
}

const DEFAULT_ALLOWED_REPOS = [
  'Phoesai/alice-recap',
  'Phoesai/Project_Waifu_Android',
  'Phoesai/Project_Waifu',
  'Phoesai/Project_Waifu_2',
  'Phoesai/dontbelazybby_V2',
];

const DEFAULT_ALLOWED_OWNER = 'Phoesai';

const DEFAULT_PROTECTED_BRANCHES = ['main', 'master'];

// Repository names end up in API URLs. These characters cannot escape /repos/{owner}/{name}.
const OWNER_PATTERN = /^[A-Za-z0-9-]+$/;
const REPO_PATTERN = /^([A-Za-z0-9-]+)\/(?!\.{1,2}$)([\w.-]+)$/;

export interface Config {
  /** Canonical "owner/name" entries, or '*' for every repository of `allowedOwner`. */
  allowedRepos: string[] | '*';
  /** Only used when `allowedRepos` is '*'. */
  allowedOwner: string;
  /** Lower-cased branch names that file tools must never write to. */
  protectedBranches: string[];
}

function splitList(value: string | undefined, fallback: string[]): string[] {
  const items = (value ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
  // An empty setting falls back to the defaults so that it can never remove branch protection.
  return items.length > 0 ? items : fallback;
}

export function loadConfig(env: Env): Config {
  const allowedRepos = env.ALLOWED_REPOS?.trim() === '*' ? '*' : splitList(env.ALLOWED_REPOS, DEFAULT_ALLOWED_REPOS);
  if (allowedRepos !== '*') {
    const invalid = allowedRepos.filter((repo) => !REPO_PATTERN.test(repo));
    if (invalid.length > 0) {
      throw new Error(`ALLOWED_REPOS must be "*" or a list of "owner/repo" entries. Invalid: ${invalid.join(', ')}`);
    }
  }

  const allowedOwner = env.ALLOWED_OWNER?.trim() || DEFAULT_ALLOWED_OWNER;
  if (allowedRepos === '*' && !OWNER_PATTERN.test(allowedOwner)) {
    throw new Error(`ALLOWED_OWNER must be one GitHub user or organization name, not "${allowedOwner}".`);
  }

  const protectedBranches = splitList(env.PROTECTED_BRANCHES, DEFAULT_PROTECTED_BRANCHES).map((branch) =>
    branch.replace(/^refs\/heads\//, '').toLowerCase(),
  );

  return { allowedRepos, allowedOwner, protectedBranches };
}

/** Returns the name to use in API calls if `requested` is allowed, otherwise null. */
export function resolveRepo({ allowedRepos, allowedOwner }: Config, requested: string): string | null {
  if (allowedRepos !== '*') {
    return allowedRepos.find((allowed) => allowed.toLowerCase() === requested.toLowerCase()) ?? null;
  }
  const match = REPO_PATTERN.exec(requested);
  if (!match || match[1]!.toLowerCase() !== allowedOwner.toLowerCase()) return null;
  return `${allowedOwner}/${match[2]}`;
}
