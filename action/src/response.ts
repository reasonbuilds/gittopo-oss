export async function readResponseJson(response: Response, signal?: AbortSignal): Promise<unknown> {
  if (!signal || !response.body) return response.json();
  const body = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>(), { signal });
  return new Response(body).json();
}
