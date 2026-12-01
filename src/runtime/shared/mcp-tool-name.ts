/** Apply the canonical Runtime MCP tool prefix without depending on adapter code. */
export function applyRuntimeMcpToolNamePrefix(
  name: string,
  prefix = process.env.FORGE_MCP_TOOL_PREFIX?.trim() ?? '',
): string {
  if (!prefix || name.startsWith(prefix)) return name;
  return `${prefix}${name}`;
}
