const NAMES: Record<string, string> = {
    openai: "OpenAI", "openai-codex": "OpenAI Codex", openrouter: "OpenRouter", deepseek: "DeepSeek", anthropic: "Anthropic",
    google: "Google", gemini: "Gemini", xai: "xAI", grok: "xAI Grok", mistral: "Mistral", minimax: "MiniMax", moonshot: "Moonshot", kimi: "Kimi",
    zai: "Z.ai", qwen: "Qwen", groq: "Groq", nous: "Nous", ollama: "Ollama", meta: "Meta", cohere: "Cohere",
};

/** A model provider's own spelling ("deepseek" → "DeepSeek"); unknown ones get a capital. */
export function providerName(id: string): string {
    return NAMES[id.trim().toLowerCase()] ?? id.charAt(0).toUpperCase() + id.slice(1);
}
