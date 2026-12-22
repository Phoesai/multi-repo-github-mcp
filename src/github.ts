const API_ROOT = 'https://api.github.com';
const USER_AGENT = 'multi-repo-github-mcp';

export class GitHubError extends Error {
  /** HTTP status, or 0 when GitHub could not be reached. */
  status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = 'GitHubError';
    this.status = status;
  }
}

export interface RequestOptions {
  query?: Record<string, string | number | boolean | undefined>;
  body?: unknown;
  accept?: string;
  /** Set to 'manual' to receive a redirect response instead of following it. */
  redirect?: 'follow' | 'manual';
}

/** Encodes each segment of a path or ref while keeping the slashes. */
export function encodePath(path: string): string {
  return path.split('/').map(encodeURIComponent).join('/');
}

export class GitHub {
  #token: string;
  #followRedirects: boolean;

  /** `followRedirects: false` turns GitHub's redirect for a renamed or transferred repository into an error. */
  constructor(token: string, { followRedirects }: { followRedirects: boolean }) {
    this.#token = token;
    this.#followRedirects = followRedirects;
  }

  async request(method: string, path: string, options: RequestOptions = {}): Promise<Response> {
    const url = new URL(API_ROOT + path);
    for (const [key, value] of Object.entries(options.query ?? {})) {
      if (value !== undefined) url.searchParams.set(key, String(value));
    }

    const headers: Record<string, string> = {
      Accept: options.accept ?? 'application/vnd.github+json',
      Authorization: `Bearer ${this.#token}`,
      'User-Agent': USER_AGENT,
      'X-GitHub-Api-Version': '2022-11-28',
    };
    if (options.body !== undefined) headers['Content-Type'] = 'application/json';

    let response: Response;
    try {
      response = await fetch(url, {
        method,
        headers,
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
        redirect: options.redirect ?? (this.#followRedirects ? 'follow' : 'manual'),
        // Reads must reflect the latest commit.
        cache: 'no-store',
      });
    } catch (error) {
      throw new GitHubError(`Could not reach GitHub for ${method} ${path}: ${String(error)}`, 0);
    }

    // Log downloads answer 302; any other redirect that was not followed is an error.
    const isExpectedRedirect = options.redirect === 'manual' && response.status === 302;
    if (response.ok || isExpectedRedirect) return response;
    throw await describeFailure(response, method, path);
  }

  async json<T>(method: string, path: string, options: RequestOptions = {}): Promise<T> {
    const response = await this.request(method, path, options);
    return (await response.json()) as T;
  }
}

async function describeFailure(response: Response, method: string, path: string): Promise<GitHubError> {
  const text = await response.text();
  let message = text.slice(0, 500) || response.statusText;
  try {
    const body = JSON.parse(text) as { message?: string; errors?: unknown[] };
    message = body.message ?? message;
    const details = (body.errors ?? []).map((error) => {
      if (typeof error === 'string') return error;
      const item = error as { message?: string; resource?: string; field?: string; code?: string };
      return item.message ?? [item.resource, item.field, item.code].filter(Boolean).join(' ');
    });
    if (details.length > 0) message += ` (${details.join('; ')})`;
  } catch (error) {
    // A non-JSON error page: the raw text captured above is reported instead.
    if (!(error instanceof SyntaxError)) throw error;
  }

  const moved = 'The repository may have been renamed or transferred; use its current "owner/name".';
  const hints: Record<number, string> = {
    301: moved,
    307: moved,
    401: 'GITHUB_TOKEN is invalid or expired.',
    404: 'Check the repository, branch or ref, and path, and that GITHUB_TOKEN can access this repository.',
    409: 'The file or branch changed, or the repository is empty. Read it again before retrying.',
  };
  let hint = hints[response.status] ?? '';

  if (response.status === 403 || response.status === 429) {
    const reset = Number(response.headers.get('x-ratelimit-reset'));
    const retryAfter = response.headers.get('retry-after');
    const needed = response.headers.get('x-accepted-github-permissions');
    if (response.headers.get('x-ratelimit-remaining') === '0' && reset) {
      hint = `Rate limit reached; it resets at ${new Date(reset * 1000).toISOString()}.`;
    } else if (retryAfter) {
      hint = `GitHub asked to retry after ${retryAfter} seconds.`;
    } else if (needed) {
      hint = `GITHUB_TOKEN may lack a permission; this endpoint accepts: ${needed}.`;
    }
  }

  return new GitHubError(
    `GitHub API error ${response.status} on ${method} ${path}: ${message}${hint ? ` ${hint}` : ''}`,
    response.status,
  );
}
