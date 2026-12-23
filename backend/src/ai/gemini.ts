import { AiError, postJson, type AiProvider } from './provider.js';

/** Free models are sometimes overloaded, and each one has its own limit. So every second try uses the fallback model. */
export function gemini(apiKey: string, model: string, fallbackModel = model): AiProvider {
  return {
    name: 'gemini',
    model,
    async complete({ system, prompt, images = [], schema, attempt = 1 }, signal) {
      const useModel = attempt % 2 === 1 ? model : fallbackModel;
      const data = await postJson(
        `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(useModel)}:generateContent`,
        { 'x-goog-api-key': apiKey },
        {
          systemInstruction: { parts: [{ text: system }] },
          contents: [
            {
              role: 'user',
              parts: [...images.map((i) => ({ inlineData: { mimeType: i.mime, data: i.base64 } })), { text: prompt }],
            },
          ],
          generationConfig: { responseMimeType: 'application/json', responseJsonSchema: schema },
        },
        signal,
      );
      const parts: { text?: string; thought?: boolean }[] = data.candidates?.[0]?.content?.parts ?? [];
      const text = parts.filter((p) => !p.thought).map((p) => p.text ?? '').join('');
      if (!text) throw new AiError(`Empty answer (${data.promptFeedback?.blockReason ?? data.candidates?.[0]?.finishReason ?? 'unknown'})`, true);
      return text;
    },
  };
}
