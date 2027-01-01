import { env } from "cloudflare:workers";
import { Client, StreamableHTTPClientTransport, type VersionNegotiationMode } from "@modelcontextprotocol/client";
import { createNutritionMcpHandler } from "../src/mcp.js";

/** Exercise the real MCP client/HTTP protocol with a verified synthetic principal. */
export async function withClient<T>(id: string, scopes: string[], mode: VersionNegotiationMode, run: (client: Client) => Promise<T>): Promise<T> {
  const handler = createNutritionMcpHandler(env, { id, scopes });
  const client = new Client({ name: "myfood-test", version: "1" }, { versionNegotiation: { mode } });
  const transport = new StreamableHTTPClientTransport(new URL("https://myfood.andyguck.com/mcp"), {
    fetch: (url, init) => handler.fetch(new Request(String(url), init)),
  });
  await client.connect(transport);
  try {
    await client.listTools();
    return await run(client);
  } finally {
    await client.close();
    await handler.close();
  }
}
