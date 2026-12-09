import { type GraphIR, GraphIRSchema } from "./schema.js";

const FORBIDDEN_EGRESS_KEYS = new Set([
  "sourcecode",
  "source_code",
  "rawsource",
  "raw_source",
  "rawbody",
  "raw_body",
  "filecontent",
  "file_content",
  "content",
  "envvalue",
  "env_value",
  "secret",
  "secrets",
  "apikey",
  "api_key",
  "privatekey",
  "private_key",
  "token",
  "password",
]);

const SECRET_VALUE_PATTERNS: ReadonlyArray<{ name: string; regex: RegExp }> = [
  { name: "Stripe live key", regex: /\bsk_live_[A-Za-z0-9]{16,}\b/ },
  { name: "Stripe restricted key", regex: /\brk_live_[A-Za-z0-9]{16,}\b/ },
  { name: "GitHub PAT", regex: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/ },
  { name: "GitHub fine-grained PAT", regex: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/ },
  { name: "Google API key", regex: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { name: "AWS access key", regex: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: "PEM private key", regex: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
];

export class GraphIRValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GraphIRValidationError";
  }
}

export function assertZeroSourceCodeEgress(payload: unknown, path = "$"): void {
  if (payload === null || payload === undefined) {
    return;
  }

  if (typeof payload === "string") {
    for (const pattern of SECRET_VALUE_PATTERNS) {
      if (pattern.regex.test(payload)) {
        throw new GraphIRValidationError(
          `Zero-trust egress violation at ${path}: detected secret pattern (${pattern.name})`,
        );
      }
    }
    return;
  }

  if (Array.isArray(payload)) {
    for (let i = 0; i < payload.length; i++) {
      assertZeroSourceCodeEgress(payload[i], `${path}[${i}]`);
    }
    return;
  }

  if (typeof payload === "object") {
    for (const [key, value] of Object.entries(payload)) {
      if (FORBIDDEN_EGRESS_KEYS.has(key.toLowerCase())) {
        throw new GraphIRValidationError(
          `Zero-trust egress violation at ${path}.${key}: forbidden key "${key}" is never permitted in GraphIR`,
        );
      }
      assertZeroSourceCodeEgress(value, `${path}.${key}`);
    }
  }
}

export function parseGraphIR(input: unknown): GraphIR {
  assertZeroSourceCodeEgress(input);

  const parsed = GraphIRSchema.safeParse(input);
  if (!parsed.success) {
    throw new GraphIRValidationError(`Invalid GraphIR v1 payload: ${parsed.error.message}`);
  }

  const ir = parsed.data;
  if (!ir.stats.truncated && ir.stats.droppedCodeFiles !== undefined) {
    throw new GraphIRValidationError("A complete map cannot have dropped code files");
  }
  const nodeIds = new Set<string>();

  for (const node of ir.nodes) {
    if (nodeIds.has(node.id)) {
      throw new GraphIRValidationError(`Duplicate node ID "${node.id}"`);
    }
    nodeIds.add(node.id);
  }

  const edgeIds = new Set<string>();
  for (const edge of ir.edges) {
    if (edgeIds.has(edge.id)) {
      throw new GraphIRValidationError(`Duplicate edge ID "${edge.id}"`);
    }
    edgeIds.add(edge.id);

    if (!nodeIds.has(edge.source)) {
      throw new GraphIRValidationError(
        `Dangling edge "${edge.id}": missing source node "${edge.source}"`,
      );
    }
    if (!nodeIds.has(edge.target)) {
      throw new GraphIRValidationError(
        `Dangling edge "${edge.id}": missing target node "${edge.target}"`,
      );
    }
  }

  return ir;
}

function compareLex(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function canonicalizeGraphIR(ir: GraphIR): GraphIR {
  const domains = [...ir.domains].sort((a, b) => compareLex(a.id, b.id));

  const nodes = [...ir.nodes]
    .map((node) => ({
      ...node,
      exportedSymbols: [...new Set(node.exportedSymbols)].sort(compareLex),
      ...(node.httpMethods ? { httpMethods: [...new Set(node.httpMethods)].sort(compareLex) } : {}),
    }))
    .sort((a, b) => compareLex(a.id, b.id));

  const edges = [...ir.edges]
    .map((edge) => ({
      ...edge,
      symbols: [...new Set(edge.symbols)].sort(compareLex),
    }))
    .sort((a, b) => compareLex(a.id, b.id));

  return {
    ...ir,
    domains,
    nodes,
    edges,
  };
}
