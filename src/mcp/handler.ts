import type { Context } from 'hono';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import { readBearer, unauthorized } from '../server/oauth.js';
import { buildServer, type RequestContext } from './server.js';
import { issueSessionId, readSessionId } from './session.js';

const rpcError = (c: Context, status: 400 | 404 | 405, code: number, message: string) =>
  c.json({ jsonrpc: '2.0', error: { code, message }, id: null }, status);

export async function handleMcp(c: Context, build: (ctx: RequestContext) => ReturnType<typeof buildServer> = buildServer) {
  const auth = await readBearer(c);
  if (!auth) return unauthorized(c);
  // No standalone SSE stream, and a sealed session id cannot be deleted.
  if (c.req.method !== 'POST') return rpcError(c, 405, -32000, 'Method not allowed');

  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return rpcError(c, 400, -32700, 'Parse error');
  }

  const initializing = (Array.isArray(body) ? body : [body]).some((m) => isInitializeRequest(m));
  const header = initializing ? issueSessionId(auth.sub) : c.req.header('mcp-session-id');
  if (!header) return rpcError(c, 400, -32000, 'Mcp-Session-Id header is required');
  const sessionId = readSessionId(header, auth.sub);
  // 404 tells the client to start a new session.
  if (!sessionId) return rpcError(c, 404, -32001, 'Session not found');

  const server = await build({ sub: auth.sub, email: auth.em, sessionId, initializing });
  // Claude Code drops a request whose response headers take more than 60s. An SSE response sends them at once.
  const calling = (Array.isArray(body) ? body : [body]).some((m) => (m as { method?: unknown } | null)?.method === 'tools/call');
  // The SDK's own session mode keeps state in memory, so it stays off here.
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: !calling });
  await server.connect(transport);
  const res = await transport.handleRequest(c.req.raw, { parsedBody: body });
  if (initializing && res.ok) res.headers.set('mcp-session-id', header);
  return res;
}
