/**
 * Provider adapter. Two engines behind one interface:
 *  - "openai": any OpenAI-compatible chat API (set OPENAI_API_KEY).
 *  - "local":  deterministic rules in local.ts (default, works offline).
 * Every LLM answer is schema-checked by the caller; anything invalid,
 * slow or failing falls back to the local engine, so the product never
 * depends on the model being up.
 */

export const provider = () => (process.env.LLM_PROVIDER === 'local' || !process.env.OPENAI_API_KEY ? 'local' : 'openai');
export const modelName = () => (provider() === 'openai' ? process.env.OPENAI_MODEL || 'gpt-4o-mini' : 'local-rules-v1');

export async function llmJson(system: string, user: string): Promise<any | null> {
  if (provider() !== 'openai') return null;
  try {
    const r = await fetch(`${process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1'}/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${process.env.OPENAI_API_KEY}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: modelName(),
        temperature: 0.1,
        response_format: { type: 'json_object' },
        messages: [{ role: 'system', content: system + '\nReply with a single JSON object only.' }, { role: 'user', content: user }],
      }),
      signal: AbortSignal.timeout(25_000),
    });
    if (!r.ok) throw new Error(`HTTP ${r.status}: ${(await r.text()).slice(0, 200)}`);
    const j: any = await r.json();
    return JSON.parse(j.choices?.[0]?.message?.content ?? 'null');
  } catch (e: any) {
    console.warn('[llm] falling back to local engine:', e?.message || e);
    return null;
  }
}
