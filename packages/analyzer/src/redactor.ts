import { createHmac, randomBytes } from "node:crypto";
import path from "node:path";
import {
  type GraphDomain,
  type GraphEdge,
  type GraphIR,
  type GraphNode,
  KNOWN_AI_SDK_IDS,
  hasHelperName,
  hasSensitiveName,
  isHotspotExemptName,
  isServerClientUse,
  isSharedArea,
  isTestOrExamplePath,
} from "@gittopo/graph-ir";

/**
 * Hex digits kept of each HMAC-SHA-256 value (RFC 2104 and FIPS 198-1). RFC 2104 section 5
 * recommends keeping at least half of the hash output and at least 80 bits: half of 256 bits is
 * 128 bits, 32 hex digits.
 */
const HASH_HEX_DIGITS = 32;

/**
 * Bytes of the key drawn when no key is given: the output length of SHA-256. RFC 2104 section 3
 * discourages keys shorter than the hash output.
 */
const RANDOM_KEY_BYTES = 32;

/** Symbols the analyzer writes for how a file loads another, not names from the code. */
const LOAD_SYMBOLS: ReadonlySet<string> = new Set(["*", "import()"]);

function prefixOf(id: string): string {
  return id.slice(0, id.indexOf(":") + 1);
}

/** What the readers decide from the real names, kept as marks (see GraphNode in @gittopo/graph-ir). */
function nodeMarks(node: GraphNode): Partial<GraphNode> {
  return {
    ...(hasHelperName(node) ? { helperName: true } : {}),
    ...(node.filePath && isTestOrExamplePath(node.filePath) ? { testOrExample: true } : {}),
    ...(isHotspotExemptName(node) ? { hotspotExemptName: true } : {}),
    ...(node.filePath && hasSensitiveName(node.filePath) ? { sensitiveName: true } : {}),
    ...(node.kind === "external_sdk" && KNOWN_AI_SDK_IDS.has(node.id) ? { aiSdk: true } : {}),
  };
}

/**
 * Replaces every name in the map with a keyed hash: file paths, symbols, and the names of tables,
 * areas, apps and outside packages. The hash is HMAC-SHA-256 with the given key, so two runs with
 * the same key give the same ids. Without a key, a random key is drawn for this run only, and the
 * ids of two runs differ. The key itself is never written to the map. The repository owner and
 * name, the branch and the commit stay as they are.
 */
export function redactGraphIR(
  ir: GraphIR,
  key?: string,
  nodeIdMap = new Map<string, string>(),
): GraphIR {
  const secret = key && key.length > 0 ? key : randomBytes(RANDOM_KEY_BYTES).toString("hex");
  const hash = (kind: string, value: string) =>
    createHmac("sha256", secret)
      .update(`${kind}\0${value}`)
      .digest("hex")
      .slice(0, HASH_HEX_DIGITS);
  const hashSymbol = (symbol: string) =>
    LOAD_SYMBOLS.has(symbol)
      ? symbol
      : symbol
          .split(".")
          .map((part) => `sym_${hash("symbol", part)}`)
          .join(".");
  const hiddenPath = (filePath: string) =>
    `redacted/${hash("path", filePath)}${path.extname(filePath)}`;
  const hiddenId = (id: string) => {
    if (id.startsWith("file:")) return `file:${hiddenPath(id.slice("file:".length))}`;
    const prefix = prefixOf(id);
    return `${prefix}${hash(prefix, id.slice(prefix.length))}`;
  };
  const shownName = (id: string) =>
    id.startsWith("file:") ? path.basename(id) : id.slice(prefixOf(id).length);

  for (const node of ir.nodes) nodeIdMap.set(node.id, hiddenId(node.id));

  const nodes: GraphNode[] = ir.nodes.map((node) => {
    const { summary: _omitSummary, ...rest } = node;
    const id = nodeIdMap.get(node.id) ?? hiddenId(node.id);
    return {
      ...rest,
      id,
      label: shownName(id),
      ...(node.filePath ? { filePath: hiddenPath(node.filePath) } : {}),
      ...(node.domainId ? { domainId: hiddenId(node.domainId) } : {}),
      ...(node.appId ? { appId: hiddenId(node.appId) } : {}),
      exportedSymbols: node.exportedSymbols.map(hashSymbol),
      ...nodeMarks(node),
    };
  });

  const edgeBuckets = new Map<string, GraphEdge>();
  for (const edge of ir.edges) {
    const newSource = nodeIdMap.get(edge.source) ?? hiddenId(edge.source);
    const newTarget = nodeIdMap.get(edge.target) ?? hiddenId(edge.target);
    const newId = `${newSource}->${newTarget}:${edge.kind}`;
    const newSymbols = edge.symbols.map(hashSymbol);
    const provesServerCode =
      edge.kind === "sdk_call" && isServerClientUse(edge.target, edge.symbols);

    const existing = edgeBuckets.get(newId);
    if (existing) {
      const merged = new Set([...existing.symbols, ...newSymbols]);
      existing.symbols = [...merged];
      if (edge.line !== undefined && (existing.line === undefined || edge.line < existing.line)) {
        existing.line = edge.line;
      }
      if (provesServerCode) existing.serverClientUse = true;
    } else {
      edgeBuckets.set(newId, {
        ...edge,
        id: newId,
        source: newSource,
        target: newTarget,
        symbols: newSymbols,
        ...(provesServerCode ? { serverClientUse: true } : {}),
      });
    }
  }

  const domains: GraphDomain[] = ir.domains.map((domain) => {
    const { summary: _omitSummary, ...rest } = domain;
    const id = hiddenId(domain.id);
    return {
      ...rest,
      id,
      label: shownName(id),
      ...(domain.appId ? { appId: hiddenId(domain.appId) } : {}),
      ...(isSharedArea(domain.id) ? { sharedArea: true } : {}),
    };
  });

  const edges = [...edgeBuckets.values()];

  return {
    ...ir,
    redacted: true,
    domains,
    nodes,
    edges,
    stats: {
      ...ir.stats,
      totalNodes: nodes.length,
      totalEdges: edges.length,
    },
  };
}
