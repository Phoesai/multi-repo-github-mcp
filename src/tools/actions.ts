import { GitHub, GitHubError } from '../github.ts';
import { branchName, optionalInteger, optionalString, requiredString, ToolError } from '../validate.ts';
import { jsonResult, stringParam, type Tool, type ToolResult } from './types.ts';

const LOG_LINES = 150;
const LOG_TAIL_BYTES = 256 * 1024;
const LOG_MAX_CHARS = 30_000;
const MAX_JOB_LOGS = 5;

const WORKFLOW_PARAM = stringParam('Workflow file name such as "android-build.yml", or the numeric workflow ID.');

function workflowId(value: string): string {
  const name = value.replace(/^\.github\/workflows\//, '');
  if (!/^(\d+|[^/\\]+\.ya?ml)$/i.test(name)) {
    throw new ToolError('"workflow" must be a file name such as "build.yml" or a numeric workflow ID.');
  }
  return encodeURIComponent(name);
}

function workflowInputs(value: unknown): Record<string, string> | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'object' || Array.isArray(value)) throw new ToolError('"inputs" must be an object.');
  const entries = Object.entries(value);
  if (entries.length > 25) throw new ToolError('GitHub accepts at most 25 workflow inputs.');
  return Object.fromEntries(
    entries.map(([key, input]) => {
      if (!['string', 'number', 'boolean'].includes(typeof input)) {
        throw new ToolError(`Workflow input "${key}" must be a string, number or boolean.`);
      }
      return [key, String(input)];
    }),
  );
}

const triggerWorkflow: Tool = {
  name: 'trigger_ci_workflow',
  title: 'Run CI workflow',
  description: 'Starts a GitHub Actions workflow that has a workflow_dispatch trigger.',
  access: 'write',
  openWorld: true,
  properties: {
    workflow: WORKFLOW_PARAM,
    ref: stringParam('Branch or tag to run on. Default "main".'),
    inputs: {
      type: 'object',
      additionalProperties: { type: 'string' },
      description: 'Values for the workflow_dispatch inputs declared in the workflow file.',
    },
  },
  required: ['workflow'],
  async run(github, repo, args) {
    const workflow = requiredString(args, 'workflow');
    const ref = branchName(optionalString(args, 'ref') ?? 'main', 'ref');
    const response = await github.request('POST', `/repos/${repo}/actions/workflows/${workflowId(workflow)}/dispatches`, {
      body: { ref, inputs: workflowInputs(args.inputs), return_run_details: true },
    });
    if (response.status === 200) {
      const run = (await response.json()) as { workflow_run_id: number; html_url: string };
      return jsonResult({ repo, workflow, ref, run_id: String(run.workflow_run_id), html_url: run.html_url });
    }
    return jsonResult({
      repo,
      workflow,
      ref,
      message: 'Workflow dispatched. GitHub returned no run ID; find the run with list_workflow_runs.',
    });
  },
};

interface WorkflowRun {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
  head_branch: string;
  head_sha: string;
  html_url: string;
  event: string;
  created_at: string;
}

const listRuns: Tool = {
  name: 'list_workflow_runs',
  title: 'List workflow runs',
  description: 'Lists recent GitHub Actions runs, newest first, with their status, conclusion and commit.',
  access: 'read',
  properties: {
    workflow: WORKFLOW_PARAM,
    limit: { type: 'integer', minimum: 1, maximum: 50, description: 'Number of runs to return (default 10).' },
  },
  required: [],
  async run(github, repo, args) {
    const workflow = optionalString(args, 'workflow');
    const path = workflow
      ? `/repos/${repo}/actions/workflows/${workflowId(workflow)}/runs`
      : `/repos/${repo}/actions/runs`;
    const data = await github.json<{ workflow_runs: WorkflowRun[] }>('GET', path, {
      query: { per_page: optionalInteger(args, 'limit', 10, 50), exclude_pull_requests: true },
    });
    return jsonResult({
      repo,
      runs: data.workflow_runs.map((run) => ({
        run_id: String(run.id),
        name: run.name,
        status: run.status,
        conclusion: run.conclusion,
        head_branch: run.head_branch,
        head_sha: run.head_sha,
        event: run.event,
        created_at: run.created_at,
        html_url: run.html_url,
      })),
    });
  },
};

interface Job {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
  html_url: string;
  steps?: { number: number; name: string; conclusion: string | null }[];
}

const hasFailed = (item: { conclusion: string | null }) =>
  item.conclusion === 'failure' || item.conclusion === 'timed_out';

/** Keeps only the last `limit` bytes of a stream, so large logs stay cheap. */
async function readTail(response: Response, limit: number): Promise<{ text: string; cut: boolean }> {
  const chunks: Uint8Array[] = [];
  let kept = 0;
  let cut = false;
  const reader = response.body!.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    kept += value.length;
    while (kept - chunks[0]!.length >= limit) {
      kept -= chunks.shift()!.length;
      cut = true;
    }
  }
  const all = new Uint8Array(kept);
  let offset = 0;
  for (const chunk of chunks) {
    all.set(chunk, offset);
    offset += chunk.length;
  }
  if (kept > limit) cut = true;
  return { text: new TextDecoder().decode(all.subarray(Math.max(0, kept - limit))), cut };
}

export function logExcerpt(text: string, cut: boolean): { note: string; text: string } {
  const lines = text
    .split(/\r?\n/)
    // Drop runner timestamps and terminal colour codes.
    .map((line) => line.replace(/^\uFEFF?\d{4}-\d\d-\d\dT[\d:.]+Z /, '').replace(/\x1b\[[0-9;]*[A-Za-z]/g, ''));
  if (cut) lines.shift();
  while (lines.length > 0 && lines.at(-1) === '') lines.pop();

  // Post-job cleanup output can push the actual failure out of the final lines.
  const lastError = lines.findLastIndex((line) => line.includes('##[error]'));
  const end = lastError >= 0 && lastError < lines.length - LOG_LINES ? lastError + 10 : lines.length;
  const selected = lines
    .slice(Math.max(0, end - LOG_LINES), end)
    .map((line) => (line.length > 1000 ? `${line.slice(0, 1000)}…` : line));

  const note =
    end === lines.length
      ? `last ${selected.length} lines`
      : `${selected.length} lines around the last error; ${lines.length - end} later lines omitted`;
  return { note, text: selected.join('\n').slice(-LOG_MAX_CHARS) };
}

async function jobLog(github: GitHub, repo: string, jobId: number): Promise<{ note: string; text: string }> {
  let response = await github.request('GET', `/repos/${repo}/actions/jobs/${jobId}/logs`, { redirect: 'manual' });
  if (response.status >= 300) {
    const location = response.headers.get('location');
    if (!location) throw new GitHubError('GitHub sent a log redirect without a Location header.', response.status);
    try {
      // The pre-signed storage URL is fetched without the GitHub token.
      response = await fetch(location);
    } catch (error) {
      throw new GitHubError(`Could not download the log: ${String(error)}`, 0);
    }
    if (!response.ok) throw new GitHubError(`Log download failed with status ${response.status}.`, response.status);
  }
  const { text, cut } = await readTail(response, LOG_TAIL_BYTES);
  return logExcerpt(text, cut);
}

const jobLogs: Tool = {
  name: 'get_workflow_job_logs',
  title: 'Get failed job logs',
  description:
    'Shows the jobs of a workflow run, their failed steps, and the last log lines of each failed job, ' +
    'for example to read Gradle or compiler errors.',
  access: 'read',
  properties: {
    run_id: stringParam('Numeric ID of the workflow run, passed as a string, e.g. "9876543210".'),
  },
  required: ['run_id'],
  async run(github, repo, args) {
    const runId = String(args.run_id ?? '').trim();
    if (!/^\d+$/.test(runId)) throw new ToolError('"run_id" must be the numeric ID of a workflow run.');
    const data = await github.json<{ total_count: number; jobs: Job[] }>(
      'GET',
      `/repos/${repo}/actions/runs/${runId}/jobs`,
      { query: { filter: 'latest', per_page: 100 } },
    );
    const failed = data.jobs.filter(hasFailed);

    let note: string | undefined;
    if (data.jobs.length === 0) note = 'No jobs ran; the run may have failed to start (for example, invalid YAML).';
    else if (failed.length === 0) {
      note = data.jobs.some((job) => job.status !== 'completed')
        ? 'No job has failed so far, and the run is still in progress.'
        : 'No job failed in this run.';
    } else if (failed.length > MAX_JOB_LOGS) {
      note = `Logs are shown for the first ${MAX_JOB_LOGS} of ${failed.length} failed jobs.`;
    }

    const result: ToolResult = jsonResult({
      repo,
      run_id: runId,
      total_jobs: data.total_count,
      jobs: data.jobs.map((job) => ({
        job_id: String(job.id),
        name: job.name,
        status: job.status,
        conclusion: job.conclusion,
        html_url: job.html_url,
        ...(hasFailed(job)
          ? { failed_steps: (job.steps ?? []).filter(hasFailed).map((step) => `${step.number}. ${step.name}`) }
          : {}),
      })),
      ...(note ? { note } : {}),
    });

    const shown = failed.slice(0, MAX_JOB_LOGS);
    let unavailable = 0;
    for (const job of shown) {
      try {
        const log = await jobLog(github, repo, job.id);
        result.content.push({ type: 'text', text: `=== Log of "${job.name}" (${log.note}) ===\n${log.text}` });
      } catch (error) {
        if (!(error instanceof GitHubError)) throw error;
        unavailable++;
        result.content.push({ type: 'text', text: `Could not get the log of "${job.name}": ${error.message}` });
      }
    }
    if (shown.length > 0 && unavailable === shown.length) result.isError = true;
    return result;
  },
};

export const actionTools: Tool[] = [triggerWorkflow, listRuns, jobLogs];
