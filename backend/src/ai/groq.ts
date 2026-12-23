import { AiError, postJson, type AiProvider } from './provider.js';

const MAX_IMAGES = 3; // Groq's limit for one request

export function groq(apiKey: string, model: string): AiProvider {
  return {
    name: 'groq',
    model,
    async complete({ system, prompt, images = [], schema }, signal) {
      const data = await postJson(
        'https://api.groq.com/openai/v1/chat/completions',
        { authorization: `Bearer ${apiKey}` },
        {
          model,
          response_format: { type: 'json_object' },
          messages: [
            { role: 'system', content: `${system}\nAnswer with JSON that matches this JSON Schema: ${JSON.stringify(schema)}` },
            {
              role: 'user',
              content: [
                { type: 'text', text: prompt },
                ...images.slice(0, MAX_IMAGES).map((i) => ({ type: 'image_url', image_url: { url: `data:${i.mime};base64,${i.base64}` } })),
              ],
            },
          ],
        },
        signal,
      );
      const text = data.choices?.[0]?.message?.content;
      if (!text) throw new AiError('Empty answer', true);
      return text;
    },
  };
}
