import { assertZeroSourceCodeEgress } from "@gittopo/graph-ir";

export async function readResponseText(
  response: Response,
  signal: AbortSignal,
  progress?: () => void,
): Promise<string> {
  if (!response.body) return "";
  const body = response.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, stream) {
        progress?.();
        stream.enqueue(chunk);
      },
    }),
    { signal },
  );
  return new Response(body).text();
}

export function serverReason(text: string, credentials: string[]): string {
  let reason = text.trim();
  if (reason.startsWith("{") || reason.startsWith("[")) {
    try {
      const body = JSON.parse(reason);
      reason =
        [body.error_description, body.error, body.message].find((v) => typeof v === "string") ?? "";
    } catch {
      return ".";
    }
  }
  for (const value of credentials) {
    if (value) reason = reason.replaceAll(value, "[redacted]");
  }
  reason = reason
    .replace(/Bearer\s+(?!tokens?[.,:;!?]?(?:\s|$))\S+/gi, "Bearer [redacted]")
    .replace(/\p{Cc}/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  try {
    assertZeroSourceCodeEgress(reason);
  } catch {
    return ": [redacted]";
  }
  // OSS-L29 keeps logs to 200 characters of the server's reason. Mark any omission.
  const chars = Array.from(reason);
  return reason ? `: ${chars.slice(0, 200).join("")}${chars.length > 200 ? "…" : ""}` : ".";
}
