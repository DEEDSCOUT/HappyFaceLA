import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { tsImport } from "tsx/esm/api";

const { createMcpTransport, resolveMcpRuntime } = await tsImport("./src/runtime-config.ts", import.meta.url);

const target = "sc-domain:happyfacesla.com";
const client = new Client({ name: "list-props-check", version: "1.0.0" }, { capabilities: {} });
const transport = createMcpTransport({
  ...resolveMcpRuntime(process.env.GSC_MCP_COMMAND, process.env.GSC_MCP_ARGS_JSON),
  env: process.env
});

await client.connect(transport);
const res = await client.callTool({ name: "list_properties", arguments: {} });
const text = (res.content ?? [])
  .filter((p) => p.type === "text" && typeof p.text === "string")
  .map((p) => p.text)
  .join("\n");

let payload = {};
try {
  payload = JSON.parse(text);
} catch {
  payload = { raw: text };
}

const properties = Array.isArray(payload.properties) ? payload.properties : [];
const match = properties.find((p) => p && (p.site_url === target || p.siteUrl === target));
const permissionLevel = match?.permission_level ?? match?.permissionLevel ?? null;

console.log(JSON.stringify({ found: Boolean(match), permissionLevel }, null, 2));
