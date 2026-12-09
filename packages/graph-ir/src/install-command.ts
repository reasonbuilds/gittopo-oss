export const GITTOPO_SOURCE_URL = "https://github.com/reasonbuilds/gittopo-oss.git";
export const GITTOPO_CHECKOUT = "~/gittopo-oss";
export const GITTOPO_SETUP_COMMAND = `git clone --depth 1 ${GITTOPO_SOURCE_URL} ${GITTOPO_CHECKOUT} && npx -y pnpm@12.26.0 --dir ${GITTOPO_CHECKOUT} install --frozen-lockfile && npx -y pnpm@12.26.0 --dir ${GITTOPO_CHECKOUT} build`;
export const GITTOPO_CLI_COMMAND = `node ${GITTOPO_CHECKOUT}/packages/cli/dist/cli.js`;
export const GITTOPO_MCP_COMMAND = `node ${GITTOPO_CHECKOUT}/packages/mcp-local/dist/bin.js`;
export const GITTOPO_SETUP_HINT = `GitTopo runs from a local build of its source code. If \`${GITTOPO_CHECKOUT}\` is missing, build it once with \`${GITTOPO_SETUP_COMMAND}\`.`;

const PLAIN_PATH = /^[\w./+-]+$/;

export function nodeCommandFor(scriptPath: string, homeDir: string, platform: string): string {
  if (platform === "win32") {
    return PLAIN_PATH.test(scriptPath.replaceAll("\\", "/").replace(/^[A-Za-z]:/, ""))
      ? `node ${scriptPath}`
      : `node "${scriptPath}"`;
  }
  const home = homeDir.replace(/\/+$/, "");
  if (home.length > 0 && scriptPath.startsWith(`${home}/`)) {
    const rest = scriptPath.slice(home.length + 1);
    return PLAIN_PATH.test(rest)
      ? `node ~/${rest}`
      : `node "$HOME/${rest.replace(/["\\$`]/g, "\\$&")}"`;
  }
  return PLAIN_PATH.test(scriptPath)
    ? `node ${scriptPath}`
    : `node '${scriptPath.replaceAll("'", `'\\''`)}'`;
}
