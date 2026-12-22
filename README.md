# multi-repo-github-mcp

A remote [MCP](https://modelcontextprotocol.io) server on Cloudflare Workers that lets an AI assistant read,
edit and ship code in the GitHub repositories you allow. It is stateless (no database) and speaks Streamable
HTTP at `POST /mcp`.

> **Gemini app availability:** Google currently offers custom apps only to users who are 18+, **in the US**,
> signed in with a personal Google account, with History on, and using English
> ([Google's help page](https://support.google.com/gemini/answer/17209137)). If that rules you out, connect from
> [Antigravity or Gemini CLI](#antigravity-or-gemini-cli) instead.

## Tools

Every tool except `list_repos` takes a `repo` argument, which `ALLOWED_REPOS` must allow.

| Tool | What it does |
| --- | --- |
| `list_repos` | Your allowed repositories, with visibility, default branch and last update |
| `list_files`, `read_file` | Browse directories and read text files (first 100 KB) |
| `search_code` | GitHub code search within one repository |
| `list_commits` | Recent commits of a branch |
| `create_branch` | New branch, from `main` by default |
| `write_file`, `write_files` | Create or replace files (`write_files` makes one atomic commit of up to 40) |
| `edit_file` | Replace a snippet that occurs exactly once |
| `delete_file` | Delete a file |
| `create_pull_request`, `list_pull_requests` | Pull requests, into `main` by default |
| `trigger_ci_workflow`, `list_workflow_runs` | Start and follow GitHub Actions runs |
| `get_workflow_job_logs` | Failed steps and the last 150 log lines of each failed job |

Writing to a protected branch is refused, as is reading or writing binary file types (`.apk`, `.png`, `.jpg`,
`.ttf`, `.keystore`, `.jar`).

## Setup

### 1. Create the two secrets

- **`GITHUB_TOKEN`**: a [fine-grained personal access token](https://github.com/settings/personal-access-tokens/new)
  limited to the repositories the assistant should reach (with `ALLOWED_REPOS = "*"`, choose **All
  repositories** to cover every one), with **Contents**, **Pull requests** and **Actions** set to
  *Read and write*. Add **Workflows** only if the assistant should edit `.github/workflows` (see
  [Security](#security)).
- **`MCP_AUTH_TOKEN`**: your own long random password for this server: `openssl rand -hex 32`.

### 2. Configure (optional)

| Name | Default | Purpose |
| --- | --- | --- |
| `ALLOWED_REPOS` | list in [`src/config.ts`](src/config.ts) | Comma-separated `owner/repo` list, or `*` |
| `ALLOWED_OWNER` | `Phoesai` | With `*`, the only owner whose repositories are allowed (any letter case) |
| `PROTECTED_BRANCHES` | `main,master` | Branches the file tools never write to |

Set these under `[vars]` in `wrangler.toml` or as plain-text variables in the Cloudflare dashboard. None of
them is secret. To allow every repository you own:

```toml
[vars]
ALLOWED_REPOS = "*"
ALLOWED_OWNER = "Phoesai"
```

With `*`, repositories of any other owner are still refused. A renamed or transferred repository has to be
addressed by its current name, because the server does not follow GitHub's redirects in this mode.

### 3a. Deploy from your computer

Needs Node.js 22.19 or newer.

```bash
npm ci
npx wrangler login
npx wrangler deploy
npx wrangler secret put GITHUB_TOKEN
npx wrangler secret put MCP_AUTH_TOKEN
```

The server is then at `https://multi-repo-github-mcp.<your-subdomain>.workers.dev`.

### 3b. Or deploy on every push (Workers Builds)

1. Merge this code into `main`.
2. In the Cloudflare dashboard open **Workers & Pages → Create application → GitHub** and pick this repository.
   Keep the name `multi-repo-github-mcp` (it must match `wrangler.toml`), then **Save and Deploy**.
3. In the Worker's **Settings → Variables and Secrets**, add `GITHUB_TOKEN` and `MCP_AUTH_TOKEN` as **Secret**.

Until `MCP_AUTH_TOKEN` is set, `/mcp` answers with a "misconfigured" error.

## Connect a client

### Gemini (web)

Gemini only supports OAuth for custom apps, not a fixed header, so the server includes a small OAuth flow.

1. Open [gemini.google.com/devmode](https://gemini.google.com/devmode) and choose **+ Create new**
   (or add a custom app under **Settings → Connected Apps**).
2. Enter `https://multi-repo-github-mcp.<your-subdomain>.workers.dev/mcp`. Leave client ID and secret empty.
3. Accept the prompts and click **Connect**.
4. On the page this server shows, paste your `MCP_AUTH_TOKEN` and click **Allow access**.
5. In a chat, type `@` and the app's name to make Gemini use it. The app also works in the Gemini mobile app.

Developer Mode's **Tool Schemas** and **Event Log** tabs show what Gemini sends and receives.

### Antigravity or Gemini CLI

These send the token as a header, so no OAuth is involved.

Antigravity (`~/.gemini/config/mcp_config.json`):

```json
{
  "mcpServers": {
    "github": {
      "serverUrl": "https://multi-repo-github-mcp.<your-subdomain>.workers.dev/mcp",
      "headers": { "Authorization": "Bearer YOUR_MCP_AUTH_TOKEN" }
    }
  }
}
```

Gemini CLI uses the same shape in `~/.gemini/settings.json`, with `httpUrl` in place of `serverUrl`.

## Check a deployment

```bash
URL=https://multi-repo-github-mcp.<your-subdomain>.workers.dev
curl "$URL/health"                    # ok
curl -i -X POST "$URL/mcp"            # 401 Unauthorized

mcp() {
  curl -s "$URL/mcp" -H "Authorization: Bearer $MCP_AUTH_TOKEN" -H 'Content-Type: application/json' -d "$1"
  echo
}
mcp '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25"}}'
mcp '{"jsonrpc":"2.0","id":2,"method":"tools/list"}'
mcp '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"list_repos","arguments":{}}}'
# Both of these must be refused: a write to main, and another owner's repository.
mcp '{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"write_file","arguments":{"repo":"OWNER/ALLOWED_REPO","branch":"main","path":"x.txt","content":"x","message":"x"}}}'
mcp '{"jsonrpc":"2.0","id":5,"method":"tools/call","params":{"name":"write_file","arguments":{"repo":"someone-else/repo","branch":"test","path":"x.txt","content":"x","message":"x"}}}'
```

## Security

- **Protect `main` on GitHub too** (Settings → Rules → Rulesets, require a pull request). This server refuses to
  write to protected branches, but the GitHub token itself can, and so can code that runs in your CI.
- **`*` opens every repository of the owner that the token covers**, including this server's own. Protection
  goes by branch name, so add any default branch that is not `main` or `master` to `PROTECTED_BRANCHES`. If you
  use Workers Builds, turn off **Enable Preview Builds** (Settings → Build → Branch control), so that Cloudflare
  never builds a branch that the assistant wrote.
- **Leave out the Workflows permission** unless you need it. With it, a model that was tricked could change a
  workflow on a branch, run it and reach your Actions secrets.
- **Treat repository content as untrusted.** Code, issues and logs can contain text aimed at the model. Read
  Gemini's confirmation card before approving a write.
- **Rotating `MCP_AUTH_TOKEN` disconnects every client**, including Gemini.
- On the consent page, approve only a connection that you started yourself. Authorization codes are only ever
  sent to Google's OAuth redirect addresses.

## Limits

- `list_repos` looks at your 100 most recently updated repositories.
- `edit_file` handles files up to 2 MB.
- `search_code` covers only the default branch and files under 384 KB (about 10 searches a minute).
- At most 5 failed jobs have their logs returned per run.
- The Workers Free plan allows 10 ms of CPU and 50 subrequests per request. Very large repositories or big
  multi-file commits may need the paid plan.

## Development

```bash
npm ci
cp .dev.vars.example .dev.vars   # fill in real values
npm run dev                      # http://localhost:8787
npm test                         # runs against an in-memory fake GitHub
npm run typecheck
```
