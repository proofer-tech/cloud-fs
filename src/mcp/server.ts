import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { services as defaultServices, type Services } from '../server/services.js';
import { registerTools } from './tools.js';

/** Who is calling, and which MCP session the call belongs to. */
export type RequestContext = { sub: string; email: string; sessionId: string };

// One server per request.
export function buildServer(ctx: RequestContext, services: Services = defaultServices): McpServer {
  const server = new McpServer({ name: 'cloud-fs', title: 'cloud file-system (cloud-fs)', version: '0.1.0' });
  registerTools(server, services, { user: { sub: ctx.sub, email: ctx.email }, sessionId: ctx.sessionId });
  return server;
}
