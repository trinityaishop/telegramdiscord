// Minimal LLM port. The assistant depends on this interface only, so the
// provider (or a test double) can be swapped without touching shop logic.
export interface ChatTurn {
  role: "user" | "assistant";
  content: string;
}

export interface LlmClient {
  complete(system: string, turns: ChatTurn[], maxTokens: number): Promise<string>;
}

export class AnthropicClient implements LlmClient {
  constructor(
    private readonly cfg: { apiKey: string; model: string; timeoutMs?: number },
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async complete(system: string, turns: ChatTurn[], maxTokens: number): Promise<string> {
    const res = await this.fetchImpl("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "x-api-key": this.cfg.apiKey,
        "anthropic-version": "2023-06-01",
        "content-type": "application/json",
      },
      body: JSON.stringify({ model: this.cfg.model, max_tokens: maxTokens, system, messages: turns }),
      signal: AbortSignal.timeout(this.cfg.timeoutMs ?? 30_000),
    });
    const body = await res.text();
    if (!res.ok) throw new Error(`anthropic ${res.status}: ${body.slice(0, 300)}`);
    const data = JSON.parse(body) as { content?: { type: string; text?: string }[] };
    return (data.content ?? []).filter((c) => c.type === "text").map((c) => c.text ?? "").join("");
  }
}
