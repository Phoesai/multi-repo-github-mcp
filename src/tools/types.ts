import type { Config } from '../config.ts';
import type { GitHub } from '../github.ts';
import type { Args } from '../validate.ts';

export interface ToolResult {
  content: { type: 'text'; text: string }[];
  isError?: boolean;
}

export type JsonSchema = Record<string, unknown>;

export interface Tool {
  name: string;
  title: string;
  description: string;
  /** Write tools are annotated as destructive so that clients ask the user to confirm them. */
  access: 'read' | 'write';
  /** Parameters in addition to `repo`, which every tool except account-wide ones requires. */
  properties: Record<string, JsonSchema>;
  required: string[];
  /** The `branch` argument is written to, so it must not be a protected branch. */
  writesBranch?: boolean;
  openWorld?: boolean;
  /** Takes no `repo` argument. */
  accountWide?: boolean;
  /** `repo` has already been checked against ALLOWED_REPOS; it is "" for account-wide tools. */
  run(github: GitHub, repo: string, args: Args, config: Config): Promise<ToolResult>;
}

export function jsonResult(data: unknown): ToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
}

export function stringParam(description: string, extra: JsonSchema = {}): JsonSchema {
  return { type: 'string', description, ...extra };
}

export const PATH_PARAM = stringParam(
  'Repository-relative file path with forward slashes, e.g. "app/src/main/AndroidManifest.xml".',
);
export const REF_PARAM = stringParam('Branch, tag or commit SHA. The default branch is used when omitted.');
export const BRANCH_PARAM = stringParam(
  'Existing feature branch to commit to, e.g. "feature/login". Protected branches such as main are refused.',
);
export const MESSAGE_PARAM = stringParam('Git commit message.');
