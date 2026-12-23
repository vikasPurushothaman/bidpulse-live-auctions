import { AiError, postJson, type AiProvider } from './provider.js';

/** A model on your own machine. Nothing leaves it, and it needs no key. */
export function ollama(baseUrl: string, model: string): AiProvider {
  return {
    name: 'ollama',
    model,
    async complete({ system, prompt, images = [], schema }, signal) {
      const data = await postJson(
        `${baseUrl.replace(/\/$/, '')}/api/chat`,
        {},
        {
          model,
          stream: false,
          format: schema,
          messages: [
            { role: 'system', content: system },
            { role: 'user', content: prompt, images: images.map((i) => i.base64) },
          ],
        },
        signal,
      );
      const text = data.message?.content;
      if (!text) throw new AiError('Empty answer', true);
      return text;
    },
  };
}
