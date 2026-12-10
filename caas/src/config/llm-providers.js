// caas/src/config/llm-providers.js
// Catálogo de proveedores LLM soportados, sus endpoints y modelos disponibles.
// Fuente única de verdad: la usan el gateway BYOK, el runtime y el endpoint
// GET /v1/byok/providers que consume el dashboard.

export const PROVIDERS = {
  openai: {
    label: 'OpenAI',
    mode: 'openai',
    baseUrl: 'https://api.openai.com/v1',
    keyPrefix: 'sk-',
    docsUrl: 'https://platform.openai.com/api-keys',
    models: [
      { id: 'gpt-4o-mini', label: 'GPT-4o mini', context: 128000 },
      { id: 'gpt-4o', label: 'GPT-4o', context: 128000 },
      { id: 'gpt-4.1-mini', label: 'GPT-4.1 mini', context: 1047576 },
      { id: 'gpt-4.1', label: 'GPT-4.1', context: 1047576 },
      { id: 'o4-mini', label: 'o4-mini', context: 200000 },
    ],
    defaultModel: 'gpt-4o-mini',
  },
  anthropic: {
    label: 'Anthropic',
    mode: 'anthropic',
    baseUrl: 'https://api.anthropic.com/v1',
    keyPrefix: 'sk-ant-',
    docsUrl: 'https://console.anthropic.com/settings/keys',
    models: [
      { id: 'claude-3-5-haiku-latest', label: 'Claude 3.5 Haiku', context: 200000 },
      { id: 'claude-3-5-sonnet-latest', label: 'Claude 3.5 Sonnet', context: 200000 },
      { id: 'claude-sonnet-4-20250514', label: 'Claude Sonnet 4', context: 200000 },
      { id: 'claude-opus-4-20250514', label: 'Claude Opus 4', context: 200000 },
    ],
    defaultModel: 'claude-3-5-sonnet-latest',
  },
  google: {
    label: 'Google Gemini',
    mode: 'google',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    keyPrefix: 'AIza',
    docsUrl: 'https://aistudio.google.com/app/apikey',
    models: [
      { id: 'gemini-2.0-flash', label: 'Gemini 2.0 Flash', context: 1048576 },
      { id: 'gemini-1.5-flash', label: 'Gemini 1.5 Flash', context: 1048576 },
      { id: 'gemini-1.5-pro', label: 'Gemini 1.5 Pro', context: 2097152 },
    ],
    defaultModel: 'gemini-2.0-flash',
  },
  groq: {
    label: 'Groq',
    mode: 'openai',
    baseUrl: 'https://api.groq.com/openai/v1',
    keyPrefix: 'gsk_',
    docsUrl: 'https://console.groq.com/keys',
    models: [
      { id: 'llama-3.3-70b-versatile', label: 'Llama 3.3 70B', context: 128000 },
      { id: 'llama-3.1-8b-instant', label: 'Llama 3.1 8B', context: 128000 },
      { id: 'mixtral-8x7b-32768', label: 'Mixtral 8x7B', context: 32768 },
    ],
    defaultModel: 'llama-3.3-70b-versatile',
  },
  mistral: {
    label: 'Mistral',
    mode: 'openai',
    baseUrl: 'https://api.mistral.ai/v1',
    keyPrefix: null,
    docsUrl: 'https://console.mistral.ai/api-keys',
    models: [
      { id: 'mistral-small-latest', label: 'Mistral Small', context: 128000 },
      { id: 'mistral-large-latest', label: 'Mistral Large', context: 128000 },
    ],
    defaultModel: 'mistral-small-latest',
  },
  deepseek: {
    label: 'DeepSeek',
    mode: 'openai',
    baseUrl: 'https://api.deepseek.com/v1',
    keyPrefix: 'sk-',
    docsUrl: 'https://platform.deepseek.com/api_keys',
    models: [
      { id: 'deepseek-chat', label: 'DeepSeek Chat', context: 64000 },
      { id: 'deepseek-reasoner', label: 'DeepSeek Reasoner', context: 64000 },
    ],
    defaultModel: 'deepseek-chat',
  },
  openrouter: {
    label: 'OpenRouter',
    mode: 'openai',
    baseUrl: 'https://openrouter.ai/api/v1',
    keyPrefix: 'sk-or-',
    docsUrl: 'https://openrouter.ai/keys',
    models: [
      { id: 'openai/gpt-4o-mini', label: 'OpenAI GPT-4o mini', context: 128000 },
      { id: 'anthropic/claude-3.5-sonnet', label: 'Anthropic Claude 3.5 Sonnet', context: 200000 },
      { id: 'meta-llama/llama-3.3-70b-instruct', label: 'Llama 3.3 70B', context: 131072 },
    ],
    defaultModel: 'openai/gpt-4o-mini',
  },
  cohere: {
    label: 'Cohere',
    mode: 'cohere',
    baseUrl: 'https://api.cohere.com/v2',
    keyPrefix: null,
    docsUrl: 'https://dashboard.cohere.com/api-keys',
    models: [
      { id: 'command-r-plus', label: 'Command R+', context: 128000 },
      { id: 'command-r', label: 'Command R', context: 128000 },
    ],
    defaultModel: 'command-r-plus',
  },
  custom: {
    label: 'Custom (OpenAI-compatible)',
    mode: 'openai',
    baseUrl: null,
    keyPrefix: null,
    docsUrl: null,
    models: [{ id: 'default', label: 'Modelo por defecto del endpoint', context: null }],
    defaultModel: 'default',
  },
};

export const PROVIDER_IDS = Object.keys(PROVIDERS);

export function getProvider(provider) {
  return PROVIDERS[provider] || null;
}

export function isKnownProvider(provider) {
  return Object.prototype.hasOwnProperty.call(PROVIDERS, provider);
}

export function defaultModelFor(provider) {
  return PROVIDERS[provider]?.defaultModel || null;
}

/** Catálogo público para el dashboard: sin exponer nada sensible. */
export function publicCatalog() {
  return PROVIDER_IDS.map((id) => {
    const p = PROVIDERS[id];
    return {
      id,
      label: p.label,
      mode: p.mode,
      keyPrefix: p.keyPrefix,
      docsUrl: p.docsUrl,
      requiresBaseUrl: !p.baseUrl,
      models: p.models,
      defaultModel: p.defaultModel,
    };
  });
}
