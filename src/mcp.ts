/** MCP over Streamable HTTP: stateless JSON-RPC 2.0, one JSON response per POST. */
import { loadConfig, type Env } from './config.ts';
import { callTool, describeTools } from './tools/index.ts';
import type { Args } from './validate.ts';

const SUPPORTED_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const FALLBACK_VERSION = '2024-11-05';

const INSTRUCTIONS =
  'Read, edit and ship code in the GitHub repositories this server allows. Changes are committed to feature ' +
  'branches and reach protected branches only through pull requests. CI runs on GitHub Actions.';

type Id = string | number | null;

interface RpcResponse {
  jsonrpc: '2.0';
  id: Id;
  result?: unknown;
  error?: { code: number; message: string };
}

const success = (id: Id, result: unknown): RpcResponse => ({ jsonrpc: '2.0', id, result });
const failure = (id: Id, code: number, message: string): RpcResponse => ({ jsonrpc: '2.0', id, error: { code, message } });

export function jsonResponse(data: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers },
  });
}

/** Returns null when the message needs no response (a notification). */
async function handleMessage(message: unknown, env: Env): Promise<RpcResponse | null> {
  if (typeof message !== 'object' || message === null || Array.isArray(message)) {
    return failure(null, -32600, 'Invalid Request');
  }
  const { jsonrpc, id, method, params } = message as Record<string, unknown>;
  if (jsonrpc !== '2.0') return failure(null, -32600, 'Invalid Request: "jsonrpc" must be "2.0"');
  if (typeof method !== 'string') {
    // A response to a server request. This server sends none, so only acknowledge it.
    if ('result' in message || 'error' in message) return null;
    return failure(null, -32600, 'Invalid Request: "method" is missing');
  }
  if (id === undefined) return null; // e.g. notifications/initialized
  if (typeof id !== 'string' && typeof id !== 'number') {
    return failure(null, -32600, 'Invalid Request: "id" must be a string or number');
  }

  try {
    switch (method) {
      case 'initialize': {
        const requested = (params as { protocolVersion?: unknown } | undefined)?.protocolVersion;
        const known = typeof requested === 'string' && SUPPORTED_VERSIONS.includes(requested);
        return success(id, {
          protocolVersion: known ? requested : FALLBACK_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name: 'multi-repo-github-mcp', version: '1.0.0' },
          instructions: INSTRUCTIONS,
        });
      }
      case 'ping':
        return success(id, {});
      case 'tools/list':
        return success(id, { tools: describeTools(loadConfig(env)) });
      case 'tools/call': {
        const { name, arguments: args = {} } = (params ?? {}) as { name?: unknown; arguments?: unknown };
        if (typeof name !== 'string' || typeof args !== 'object' || args === null || Array.isArray(args)) {
          return failure(id, -32602, 'Invalid params: expected "name" and an "arguments" object');
        }
        const result = await callTool(env, name, args as Args);
        return result ? success(id, result) : failure(id, -32602, `Unknown tool: ${name}`);
      }
      default:
        return failure(id, -32601, `Method not found: ${method}`);
    }
  } catch (error) {
    console.error(`${method} failed:`, error);
    return failure(id, -32603, `Internal error: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export async function handleMcpPost(request: Request, env: Env): Promise<Response> {
  let body: unknown;
  try {
    body = JSON.parse(await request.text());
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return jsonResponse(failure(null, -32700, 'Parse error'), 400);
  }

  // Batches only exist in protocol 2025-03-26, but cost little to accept.
  const messages: unknown[] = Array.isArray(body) ? body : [body];
  if (messages.length === 0) return jsonResponse(failure(null, -32600, 'Invalid Request: empty batch'), 400);

  const version = request.headers.get('mcp-protocol-version');
  const initializing = messages.some((item) => (item as { method?: unknown } | null)?.method === 'initialize');
  if (version && !initializing && !SUPPORTED_VERSIONS.includes(version)) {
    return jsonResponse(failure(null, -32600, `Unsupported MCP-Protocol-Version: ${version}`), 400);
  }

  const responses: RpcResponse[] = [];
  for (const message of messages) {
    const response = await handleMessage(message, env);
    if (response) responses.push(response);
  }
  if (responses.length === 0) return new Response(null, { status: 202 });
  if (Array.isArray(body)) return jsonResponse(responses);
  const [response] = responses;
  return jsonResponse(response, response!.error?.code === -32600 ? 400 : 200);
}
