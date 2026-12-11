export const GATEWAY_API_KEY = 'QQliutao011007.';

export const MAX_BODY_BYTES = 50 * 1024 * 1024; // 50 MB
export const MODEL_CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes
export const SSE_KEEPALIVE_INTERVAL_MS = 5000; // 5 seconds
export const UPSTREAM_CONNECT_TIMEOUT_MS = 30000; // 30 seconds for headers/non-streaming discovery

export type ChannelId =
  | 'openai'
  | 'anthropic'
  | 'gemini'
  | 'openrouter'
  | 'meta'
  | 'typesafe';

export type ProtocolType =
  | 'openai-chat'
  | 'openai-responses'
  | 'openai-images'
  | 'anthropic-messages'
  | 'gemini-generate-content'
  | 'typesafe-systemone'
  | 'openai-chat-compat';

export interface ChannelConfig {
  id: ChannelId;
  vendor: string;
  displayName: string;
  nativePrefix: string;
  nativeAliasPrefix: string;
  authMode: 'bearer' | 'anthropic' | 'gemini';
  supportedProtocols: ProtocolType[];
  envUrlVar: string;
  envKeyVar: string;
  discoveryEndpoint?: string;
  sillyTavernPath?: string;
  notes: string;
}

export interface UnavailableIntegration {
  id: string;
  name: string;
  category: string;
  reason: string;
}

export const CHANNELS: Record<ChannelId, ChannelConfig> = {
  openai: {
    id: 'openai',
    vendor: 'OpenAI',
    displayName: 'OpenAI (Netlify AI Gateway)',
    nativePrefix: '/openai',
    nativeAliasPrefix: '/native/openai',
    authMode: 'bearer',
    supportedProtocols: ['openai-chat', 'openai-responses', 'openai-images'],
    envUrlVar: 'OPENAI_BASE_URL',
    envKeyVar: 'OPENAI_API_KEY',
    discoveryEndpoint: '/v1/models',
    sillyTavernPath: '/openai/v1',
    notes: 'Supports /v1/models, /v1/chat/completions, /v1/responses, /v1/images/generations via native passthrough.',
  },
  anthropic: {
    id: 'anthropic',
    vendor: 'Anthropic',
    displayName: 'Anthropic Claude (Netlify AI Gateway)',
    nativePrefix: '/anthropic',
    nativeAliasPrefix: '/native/anthropic',
    authMode: 'anthropic',
    supportedProtocols: ['anthropic-messages', 'openai-chat-compat'],
    envUrlVar: 'ANTHROPIC_BASE_URL',
    envKeyVar: 'ANTHROPIC_API_KEY',
    discoveryEndpoint: '/v1/models',
    sillyTavernPath: '/anthropic',
    notes: 'Native /v1/messages passthrough plus OpenAI Chat Completions text conversion.',
  },
  gemini: {
    id: 'gemini',
    vendor: 'Google',
    displayName: 'Google Gemini (Netlify AI Gateway)',
    nativePrefix: '/gemini',
    nativeAliasPrefix: '/native/gemini',
    authMode: 'gemini',
    supportedProtocols: ['gemini-generate-content', 'openai-chat-compat'],
    envUrlVar: 'GOOGLE_GEMINI_BASE_URL',
    envKeyVar: 'GEMINI_API_KEY',
    discoveryEndpoint: '/v1beta/models',
    sillyTavernPath: '/gemini',
    notes: 'Native /v1beta/models/* passthrough plus OpenAI Chat Completions text conversion.',
  },
  openrouter: {
    id: 'openrouter',
    vendor: 'OpenRouter',
    displayName: 'OpenRouter (Netlify AI Gateway)',
    nativePrefix: '/openrouter',
    nativeAliasPrefix: '/native/openrouter',
    authMode: 'bearer',
    supportedProtocols: ['openai-chat'],
    envUrlVar: 'OPENROUTER_BASE_URL',
    envKeyVar: 'OPENROUTER_API_KEY',
    sillyTavernPath: '/openrouter/api/v1',
    notes: 'OpenAI-compatible multi-model catalog (DeepSeek, Qwen, Llama, Mistral, Grok, GLM, Kimi, Perplexity, etc.).',
  },
  meta: {
    id: 'meta',
    vendor: 'Meta',
    displayName: 'Meta Muse (Netlify AI Gateway)',
    nativePrefix: '/meta',
    nativeAliasPrefix: '/native/meta',
    authMode: 'bearer',
    supportedProtocols: ['openai-chat'],
    envUrlVar: 'META_BASE_URL',
    envKeyVar: 'META_API_KEY',
    sillyTavernPath: '/meta/v1',
    notes: 'Meta Muse models routed via OpenAI-compatible Chat Completions passthrough.',
  },
  typesafe: {
    id: 'typesafe',
    vendor: 'Typesafe',
    displayName: 'Typesafe System One (Netlify AI Gateway)',
    nativePrefix: '/typesafe',
    nativeAliasPrefix: '/native/typesafe',
    authMode: 'bearer',
    supportedProtocols: ['typesafe-systemone'],
    envUrlVar: 'TYPESAFE_BASE_URL',
    envKeyVar: 'TYPESAFE_API_KEY',
    discoveryEndpoint: '/v1/models',
    notes: 'Structured classification API (/typesafe/v1/systemone). Not compatible with Chat Completions.',
  },
};

export const UNAVAILABLE_INTEGRATIONS: UnavailableIntegration[] = [
  {
    id: 'elevenlabs',
    name: 'ElevenLabs',
    category: 'Audio / TTS',
    reason: 'External Netlify Connected Service requires user OAuth/API authorization before credentials are available.',
  },
  {
    id: 'fal',
    name: 'fal.ai',
    category: 'Image / Video Generation',
    reason: 'External Netlify Connected Service requires user authorization before credentials are available.',
  },
  {
    id: 'huggingface',
    name: 'Hugging Face',
    category: 'Inference / Models',
    reason: 'External Netlify Connected Service requires user authorization before credentials are available.',
  },
  {
    id: 'assemblyai',
    name: 'AssemblyAI',
    category: 'Speech-to-Text',
    reason: 'External Netlify Connected Service requires user authorization before credentials are available.',
  },
  {
    id: 'deepl',
    name: 'DeepL',
    category: 'Translation',
    reason: 'External Netlify Connected Service requires user authorization before credentials are available.',
  },
];

/**
 * Official Netlify AI Gateway provider model catalog (`netlify api getAIGatewayProviders`).
 * Used when a channel's upstream gateway endpoint does not expose a dedicated `/models` listing route.
 */
export const PLATFORM_PROVIDER_CATALOG: Record<ChannelId, string[]> = {
  anthropic: [
    'claude-fable-5',
    'claude-fable-5-1',
    'claude-fable-5-2',
    'claude-haiku-4-5',
    'claude-haiku-4-5-20251001',
    'claude-haiku-5-5',
    'claude-opus-4-5',
    'claude-opus-4-5-20251101',
    'claude-opus-4-6',
    'claude-opus-4-7',
    'claude-opus-4-8',
    'claude-opus-5',
    'claude-opus-5-5',
    'claude-sonnet-4-6',
    'claude-sonnet-5',
    'claude-sonnet-5-5',
  ],
  gemini: [
    'gemini-2.5-flash-image',
    'gemini-3-flash-preview',
    'gemini-3-pro-image',
    'gemini-3.1-flash-image',
    'gemini-3.1-flash-lite',
    'gemini-3.1-flash-lite-image',
    'gemini-3.1-pro-preview',
    'gemini-3.1-pro-preview-customtools',
    'gemini-3.5-flash',
    'gemini-3.5-flash-lite',
    'gemini-3.7-flash',
    'gemini-3.8-flash',
    'gemini-4-argon',
    'gemini-4-carbon',
    'gemini-4-hydrogen',
    'gemini-4-neon',
    'gemini-flash-latest',
    'gemini-flash-lite-latest',
    'gemini-nano-banana-2.1',
    'gemini-nano-banana-3',
  ],
  meta: [
    'muse-ember-1.0',
    'muse-ember-1.1',
    'muse-spark-1.1',
    'muse-spark-1.2',
    'muse-spark-1.3',
    'muse-wonder-1.0',
  ],
  openai: [
    'chat-latest',
    'gpt-4.1',
    'gpt-4.1-mini',
    'gpt-4o',
    'gpt-4o-mini',
    'gpt-5.1',
    'gpt-5.1-2025-11-13',
    'gpt-5.2',
    'gpt-5.2-2025-12-11',
    'gpt-5.2-pro',
    'gpt-5.2-pro-2025-12-11',
    'gpt-5.3-codex',
    'gpt-5.4',
    'gpt-5.4-2026-03-05',
    'gpt-5.4-mini',
    'gpt-5.4-mini-2026-03-17',
    'gpt-5.4-nano',
    'gpt-5.4-nano-2026-03-17',
    'gpt-5.4-pro',
    'gpt-5.4-pro-2026-03-05',
    'gpt-5.5',
    'gpt-5.5-2026-04-23',
    'gpt-5.5-pro',
    'gpt-5.5-pro-2026-04-23',
    'gpt-5.6-luna',
    'gpt-5.6-sol',
    'gpt-5.6-terra',
    'gpt-6-astra',
    'gpt-6-luna',
    'gpt-6-sol',
    'gpt-6.1-sol',
    'gpt-6.1-terra',
    'gpt-6.2-astra',
    'gpt-6.2-sol',
    'gpt-image-2',
    'gpt-image-2-2026-04-21',
    'gpt-image-2.5-flare',
    'gpt-image-2.5-flare-2026-09-08',
    'gpt-image-2.5-sunburst',
    'gpt-image-2.5-sunburst-2026-09-08',
    'gpt-image-2.6-flare',
    'gpt-image-2.6-sunburst',
  ],
  openrouter: [
    'amazon/ergo-1.0',
    'bytedance/ui-tars-1.5-7b',
    'cognitivecomputations/dolphin-mistral-24b-venice-edition',
    'cohere/command-a-plus',
    'deepseek/deepseek-chat',
    'deepseek/deepseek-chat-v3-0324',
    'deepseek/deepseek-chat-v3.1',
    'deepseek/deepseek-r1-0528',
    'deepseek/deepseek-v3.2',
    'deepseek/deepseek-v4-flash',
    'deepseek/deepseek-v4-flash-0731',
    'deepseek/deepseek-v4-flash-vision-exp',
    'deepseek/deepseek-v4-pro',
    'deepseek/deepseek-v4-pro-0813',
    'deepseek/deepseek-v4.1-flash',
    'deepseek/deepseek-v4.1-flash-1017',
    'deepseek/deepseek-v4.1-flash-1017:tee',
    'elorian/glimpse',
    'fireworks/ember-1',
    'google/gemma-2-27b-it',
    'google/gemma-3-12b-it',
    'google/gemma-3-27b-it',
    'google/gemma-3-4b-it',
    'google/gemma-4-26b-a4b-it',
    'google/gemma-4-31b-it',
    'gryphe/mythomax-l2-13b',
    'ibm-granite/granite-4.2-8b',
    'inclusionai/ling-3.0-flash',
    'inclusionai/ling-3.0-flash-vl',
    'inclusionai/ling-3.2-air',
    'inclusionai/ling-3.2-flash',
    'inclusionai/lingsante-3.1-air-vl',
    'inference-net/schematron-v2-small',
    'inference-net/schematron-v2-turbo',
    'liquid/lfm-2.5-24b-a2b',
    'liquid/lfm-3-1.7b',
    'meta-llama/llama-3.1-8b-instruct',
    'meta-llama/llama-3.2-3b-instruct',
    'meta-llama/llama-3.3-70b-instruct',
    'meta-llama/llama-4-maverick',
    'meta-llama/llama-4-scout',
    'meta-llama/llama-guard-4-12b',
    'meta/muse-glimmer-30b',
    'meta/muse-spark-open',
    'microsoft/phi-4',
    'minimax/minimax-m2.5',
    'minimax/minimax-m2.7',
    'minimax/minimax-m3',
    'minimax/minimax-m3.1-flash',
    'mistralai/codestral-2508',
    'mistralai/ministral-14b-2512',
    'mistralai/ministral-3b-2512',
    'mistralai/ministral-8b-2512',
    'mistralai/mistral-large-2512',
    'mistralai/mistral-large-4-0',
    'mistralai/mistral-medium-3-5',
    'mistralai/mistral-nemo',
    'mistralai/mistral-small-24b-instruct-2501',
    'mistralai/mistral-small-2603',
    'mistralai/mistral-small-3.1-24b-instruct',
    'mistralai/mistral-small-3.2-24b-instruct',
    'mistralai/voxtral-small-24b-2507',
    'moonshotai/kimi-k2.6',
    'moonshotai/kimi-k2.7-code',
    'moonshotai/kimi-k3',
    'moonshotai/kimi-k3.1-pro',
    'morph/morph-v3-fast',
    'morph/morph-v3-large',
    'nousresearch/hermes-4-405b',
    'nvidia/nemotron-3-nano-30b-a3b',
    'nvidia/nemotron-3-super-120b-a12b',
    'nvidia/nemotron-3-ultra-550b-a55b',
    'nvidia/nemotron-3.5-lightning',
    'nvidia/nemotron-3.5-super-vl',
    'nvidia/switchyard',
    'openai/gpt-oss-120b',
    'openai/gpt-oss-20b',
    'openai/gpt-oss-safeguard-20b',
    'openrouter/auto',
    'openrouter/auto-beta',
    'openrouter/auto-code',
    'openrouter/free',
    'openrouter/pareto-code',
    'particle-ai/particle-1',
    'perceptron/perceptron-mk1',
    'perceptron/perceptron-mk1.5',
    'perplexity/sonar',
    'perplexity/sonar-deep-research',
    'perplexity/sonar-pro',
    'perplexity/sonar-pro-search',
    'perplexity/sonar-reasoning-pro',
    'qwen/qwen-2.5-72b-instruct',
    'qwen/qwen-2.5-coder-32b-instruct',
    'qwen/qwen2.5-vl-72b-instruct',
    'qwen/qwen3-14b',
    'qwen/qwen3-235b-a22b-2507',
    'qwen/qwen3-30b-a3b',
    'qwen/qwen3-30b-a3b-instruct-2507',
    'qwen/qwen3-32b',
    'qwen/qwen3-coder',
    'qwen/qwen3-coder-next',
    'qwen/qwen3-next-80b-a3b-instruct',
    'qwen/qwen3-vl-235b-a22b-instruct',
    'qwen/qwen3-vl-30b-a3b-instruct',
    'qwen/qwen3-vl-8b-instruct',
    'qwen/qwen3.5-27b',
    'qwen/qwen3.5-35b-a3b',
    'qwen/qwen3.5-397b-a17b',
    'qwen/qwen3.5-9b',
    'qwen/qwen3.6-27b',
    'qwen/qwen3.6-35b-a3b',
    'qwen/qwen3.8-2.4t-a95b',
    'qwen/qwen3.8-27b',
    'qwen/qwen3.8-flash',
    'qwen/qwen4-35b-a3b',
    'radixark/daisyrose-27b',
    'reflection/beam-1.0-501b-a23b',
    'rekaai/reka-edge',
    'rekaai/reka-flash-3',
    'relace/relace-apply-3',
    'relace/relace-search',
    'ricursiveai/ripple-65b-preview',
    'sao10k/l3-lunaris-8b',
    'scaledown/extract',
    'scaledown/summarize',
    'scaledown/toolcall:free',
    'stepfun/step-5',
    'tencent/hy4',
    'tencent/hy4-flash',
    'thedrummer/cydonia-24b-v4.1',
    'thedrummer/skyfall-36b-v2',
    'thedrummer/unslopnemo-12b',
    'thinkingmachines/inkling',
    'thinkingmachines/inkling-2-mini',
    'thinkingmachines/inkling-2-small',
    'thinkingmachines/inkling-small',
    'tngtech/deepseek-r1t2-chimera',
    'typesafe/jev-router',
    'upstage/solar-mini-4-5',
    'upstage/solar-pro4',
    'x-ai/grok-4.20',
    'x-ai/grok-4.20-multi-agent',
    'x-ai/grok-4.3',
    'x-ai/grok-4.5',
    'x-ai/grok-4.6',
    'x-ai/grok-4.7',
    'xiaomi/mimo-v2.6-flash',
    'xiaomi/mimo-v2.6-flash-mopd',
    'xiaomi/mimo-v2.6-pro',
    'z-ai/glm-4.6',
    'z-ai/glm-4.7',
    'z-ai/glm-4.7-flash',
    'z-ai/glm-5.2',
    'z-ai/glm-5.3',
    'z-ai/glm-5.3-flash',
    'z-ai/glm-5.3-flash:tee',
    'z-ai/glm-5.4',
    '~deepseek/deepseek-flash-latest',
    '~deepseek/deepseek-flash-latest:tee',
    '~deepseek/deepseek-pro-latest',
    '~deepseek/deepseek-v4-flash-latest',
    '~moonshotai/kimi-latest',
    '~moonshotai/kimi-pro-latest',
    '~x-ai/grok-latest',
    '~z-ai/glm-flash-latest',
    '~z-ai/glm-flash-latest:tee',
    '~z-ai/glm-latest',
  ],
  typesafe: ['jev-1.13.0', 'jev-1.14.0', 'jev-latest', 'jev-preview'],
};

export interface UpstreamCredentials {
  baseUrl: string;
  apiKey: string;
  source: 'channel-env' | 'gateway-env';
}

export function resolveChannelUpstream(channelId: ChannelId): UpstreamCredentials | null {
  const cfg = CHANNELS[channelId];
  const channelUrl = process.env[cfg.envUrlVar]?.trim();
  const channelKey = process.env[cfg.envKeyVar]?.trim();
  const gwUrl = process.env.NETLIFY_AI_GATEWAY_URL?.trim();
  const gwKey = process.env.NETLIFY_AI_GATEWAY_KEY?.trim();

  if (channelUrl && channelKey) {
    return {
      baseUrl: channelUrl.replace(/\/+$/, ''),
      apiKey: channelKey,
      source: 'channel-env',
    };
  }
  if (gwUrl && gwKey) {
    return {
      baseUrl: gwUrl.replace(/\/+$/, ''),
      apiKey: gwKey,
      source: 'gateway-env',
    };
  }
  return null;
}

/**
 * Joins an upstream base URL and a route path without duplicating `/v1` or trailing slashes.
 */
export function joinUpstreamUrl(baseUrl: string, routePath: string, search = ''): string {
  const cleanBase = baseUrl.replace(/\/+$/, '');
  const cleanPath = routePath.startsWith('/') ? routePath : `/${routePath}`;

  let finalPath = cleanPath;
  if (cleanBase.endsWith('/v1') && (cleanPath === '/v1' || cleanPath.startsWith('/v1/'))) {
    finalPath = cleanPath.slice(3) || '';
  } else if (cleanBase.endsWith('/v1beta') && (cleanPath === '/v1beta' || cleanPath.startsWith('/v1beta/'))) {
    finalPath = cleanPath.slice(7) || '';
  }

  return `${cleanBase}${finalPath}${search}`;
}
