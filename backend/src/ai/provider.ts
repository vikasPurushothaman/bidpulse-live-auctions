/** One question for an AI model. `schema` is the JSON Schema of the answer we want. */
export type AiRequest = {
  system: string;
  prompt: string;
  images?: { mime: string; base64: string }[];
  schema: object;
  /** 1 for the first try. A provider can use another model for the next one. */
  attempt?: number;
};

export interface AiProvider {
  readonly name: string;
  readonly model: string;
  /** Returns the raw text. It is not trusted: callers go through generateJson(). */
  complete(request: AiRequest, signal: AbortSignal): Promise<string>;
}

/** `retry` is false when asking again cannot help, for example with a wrong key. */
export class AiError extends Error {
  constructor(
    message: string,
    readonly retry: boolean,
  ) {
    super(message);
  }
}

export async function postJson(url: string, headers: Record<string, string>, body: object, signal: AbortSignal): Promise<any> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
    signal,
  });
  if (!res.ok) {
    // The error text can help in the logs. It never contains our key, which is only in a header.
    const text = (await res.text().catch(() => '')).replace(/\s+/g, ' ').slice(0, 300);
    throw new AiError(`HTTP ${res.status}: ${text}`, res.status === 429 || res.status >= 500);
  }
  return res.json();
}
