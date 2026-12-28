import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

/** Who is calling, and which MCP session the call belongs to. */
export type RequestContext = { sub: string; email: string; sessionId: string };

// One server per request. The exec and fs_* tools are registered here later.
export function buildServer(_ctx: RequestContext): McpServer {
  return new McpServer({ name: 'cloud-fs', version: '0.1.0' });
}
