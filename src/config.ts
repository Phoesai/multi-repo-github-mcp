/** Environment bindings. Secrets are set with `wrangler secret put`, never in source. */
export interface Env {
  GITHUB_TOKEN?: string;
  MCP_AUTH_TOKEN?: string;
  ALLOWED_REPOS?: string;
  PROTECTED_BRANCHES?: string;
}

const DEFAULT_ALLOWED_REPOS = [
  'Phoesai/alice-recap',
  'Phoesai/Project_Waifu_Android',
  'Phoesai/Project_Waifu',
  'Phoesai/Project_Waifu_2',
  'Phoesai/dontbelazybby_V2',
];

const DEFAULT_PROTECTED_BRANCHES = ['main', 'master'];

export interface Config {
  /** Canonical "owner/name" entries. */
  allowedRepos: string[];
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
  const allowedRepos = splitList(env.ALLOWED_REPOS, DEFAULT_ALLOWED_REPOS);
  const invalid = allowedRepos.filter((repo) => !/^[A-Za-z0-9-]+\/(?!\.{1,2}$)[\w.-]+$/.test(repo));
  if (invalid.length > 0) {
    throw new Error(`ALLOWED_REPOS has entries that are not "owner/repo": ${invalid.join(', ')}`);
  }

  const protectedBranches = splitList(env.PROTECTED_BRANCHES, DEFAULT_PROTECTED_BRANCHES).map((branch) =>
    branch.replace(/^refs\/heads\//, '').toLowerCase(),
  );

  return { allowedRepos, protectedBranches };
}
