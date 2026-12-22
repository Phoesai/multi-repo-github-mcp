/** Argument, path and branch validation. Failures surface to the model as tool errors. */

export class ToolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ToolError';
  }
}

export type Args = Record<string, unknown>;

const BINARY_EXTENSIONS = ['.apk', '.png', '.jpg', '.ttf', '.keystore', '.jar'];

/** A string argument that may be empty, such as file content. */
export function textArg(args: Args, name: string): string {
  const value = args[name];
  if (typeof value !== 'string') throw new ToolError(`"${name}" is required and must be a string.`);
  // Lone surrogates would be silently replaced during UTF-8 encoding.
  if (/\p{Surrogate}/u.test(value)) throw new ToolError(`"${name}" contains an invalid Unicode surrogate.`);
  return value;
}

export function requiredString(args: Args, name: string): string {
  const value = textArg(args, name);
  if (value.trim() === '') throw new ToolError(`"${name}" must not be empty.`);
  return value;
}

export function optionalString(args: Args, name: string): string | undefined {
  const value = args[name];
  if (value === undefined || value === null || value === '') return undefined;
  return textArg(args, name);
}

export function optionalInteger(args: Args, name: string, fallback: number, max: number): number {
  const value = args[name];
  if (value === undefined || value === null) return fallback;
  const number = Number(value);
  if (!Number.isInteger(number) || number < 1) throw new ToolError(`"${name}" must be a positive integer.`);
  return Math.min(number, max);
}

export function repoPath(path: string): string {
  if (path.startsWith('/')) {
    throw new ToolError(`Path "${path}" must be relative to the repository root (no leading "/").`);
  }
  if (/[\x00-\x1f\x7f\\]/.test(path)) {
    throw new ToolError('Paths must use forward slashes and contain no control characters.');
  }
  const segments = path.split('/');
  if (segments.includes('..')) throw new ToolError(`Path "${path}" must not contain "..".`);
  if (segments.some((segment) => segment === '' || segment === '.')) {
    throw new ToolError(`Path "${path}" must not contain empty or "." segments.`);
  }
  if (segments.some((segment) => segment.toLowerCase() === '.git')) {
    throw new ToolError('The .git directory cannot be accessed.');
  }
  return path;
}

export function textFilePath(path: string): string {
  repoPath(path);
  const extension = BINARY_EXTENSIONS.find((ext) => path.toLowerCase().endsWith(ext));
  if (extension) throw new ToolError(`"${path}" is a binary file type (${extension}); only text files are supported.`);
  return path;
}

/**
 * Accepts only a literal short branch name. Aliases such as "refs/heads/main", "heads/main"
 * or "HEAD" are refused so that they cannot slip past the protected-branch check.
 */
export function branchName(name: string, argument: string): string {
  if (/^(refs|heads)\//i.test(name) || /^head$/i.test(name)) {
    throw new ToolError(`"${argument}" must be a plain branch name such as "feature/login", not "${name}".`);
  }
  const invalid =
    name === '' ||
    name === '@' ||
    /[\x00-\x20\x7f~^:?*[\\]/.test(name) ||
    name.includes('..') ||
    name.includes('@{') ||
    name.startsWith('-') ||
    name.endsWith('.') ||
    name.split('/').some((part) => part === '' || part.startsWith('.') || part.endsWith('.lock'));
  if (invalid) throw new ToolError(`"${name}" is not a valid Git branch name for "${argument}".`);
  return name;
}
