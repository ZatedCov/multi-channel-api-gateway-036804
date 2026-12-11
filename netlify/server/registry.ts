import {
  CHANNELS,
  MODEL_CACHE_TTL_MS,
  PLATFORM_PROVIDER_CATALOG,
  UPSTREAM_CONNECT_TIMEOUT_MS,
  joinUpstreamUrl,
  resolveChannelUpstream,
  type ChannelConfig,
  type ChannelId,
  type ProtocolType,
} from './config.js';

export interface ModelEntry {
  externalId: string;
  channel: ChannelId;
  vendor: string;
  upstreamModelId: string;
  protocols: ProtocolType[];
  capabilities: string[];
  created?: number;
  ownedBy: string;
  refreshedAt: string;
  discoveryMethod: 'live-api' | 'platform-catalog';
}

export interface ChannelStatus {
  id: ChannelId;
  vendor: string;
  displayName: string;
  status: 'active' | 'degraded' | 'unconfigured';
  credentialSource: 'channel-env' | 'gateway-env' | 'none';
  discoveryMethod: 'live-api' | 'platform-catalog' | 'none';
  modelCount: number;
  nativePrefix: string;
  nativeAliasPrefix: string;
  sillyTavernPath?: string;
  supportedProtocols: ProtocolType[];
  refreshedAt: string | null;
  error?: string;
  note?: string;
}

export interface RegistrySnapshot {
  models: ModelEntry[];
  byExternalId: Map<string, ModelEntry>;
  byChannelAndId: Map<string, ModelEntry>;
  channels: Record<ChannelId, ChannelStatus>;
  refreshedAt: string;
  expiresAtMs: number;
}

interface RawDiscoveredModel {
  id: string;
  created?: number;
  ownedBy?: string;
}

function inferCapabilities(channel: ChannelId, modelId: string): string[] {
  const lower = modelId.toLowerCase();
  if (channel === 'typesafe') {
    return ['typed_questions', 'choice', 'noul', 'score', 'structured_classification'];
  }
  if (lower.includes('gpt-image') || lower.includes('-image') || lower.includes('nano-banana')) {
    return ['image_generation', 'multimodal'];
  }
  const caps = new Set<string>(['text', 'streaming']);
  if (channel === 'openai') {
    caps.add('tools');
    caps.add('structured_outputs');
    caps.add('vision');
    if (lower.includes('pro') || lower.includes('gpt-5') || lower.includes('gpt-6') || lower.includes('codex')) {
      caps.add('reasoning');
    }
  } else if (channel === 'anthropic') {
    caps.add('tools');
    caps.add('vision');
    caps.add('prompt_caching');
    if (lower.includes('opus') || lower.includes('sonnet')) {
      caps.add('reasoning');
    }
  } else if (channel === 'gemini') {
    caps.add('tools');
    caps.add('vision');
    caps.add('audio');
    caps.add('video');
    caps.add('structured_outputs');
  } else if (channel === 'openrouter') {
    caps.add('tools');
    if (lower.includes('vl') || lower.includes('vision')) {
      caps.add('vision');
    }
    if (lower.includes('r1') || lower.includes('reasoning')) {
      caps.add('reasoning');
    }
  } else if (channel === 'meta') {
    caps.add('tools');
  }
  return Array.from(caps);
}

function inferProtocols(channel: ChannelId, modelId: string): ProtocolType[] {
  const lower = modelId.toLowerCase();
  if (channel === 'openai') {
    if (lower.includes('gpt-image')) {
      return ['openai-images'];
    }
    return ['openai-chat', 'openai-responses'];
  }
  if (channel === 'anthropic') {
    return ['anthropic-messages', 'openai-chat-compat'];
  }
  if (channel === 'gemini') {
    return ['gemini-generate-content', 'openai-chat-compat'];
  }
  if (channel === 'openrouter' || channel === 'meta') {
    return ['openai-chat'];
  }
  return ['typesafe-systemone'];
}

export class ModelRegistry {
  private snapshot: RegistrySnapshot | null = null;
  private inflightRefresh: Promise<RegistrySnapshot> | null = null;
  private readonly fetchImpl: typeof fetch;
  private readonly ttlMs: number;

  constructor(options: { fetchImpl?: typeof fetch; ttlMs?: number } = {}) {
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.ttlMs = options.ttlMs ?? MODEL_CACHE_TTL_MS;
  }

  public clearCache(): void {
    this.snapshot = null;
  }

  public async getSnapshot(forceRefresh = false): Promise<RegistrySnapshot> {
    const now = Date.now();
    if (!forceRefresh && this.snapshot && now < this.snapshot.expiresAtMs) {
      return this.snapshot;
    }
    if (this.inflightRefresh) {
      return this.inflightRefresh;
    }
    this.inflightRefresh = this.buildSnapshot()
      .then((snap) => {
        this.snapshot = snap;
        return snap;
      })
      .finally(() => {
        this.inflightRefresh = null;
      });
    return this.inflightRefresh;
  }

  public async resolveModel(
    requestedModelId: string,
    preferredChannel?: ChannelId,
  ): Promise<{ entry: ModelEntry; refreshed: boolean } | null> {
    let snap = await this.getSnapshot(false);
    let found = this.lookupInSnapshot(snap, requestedModelId, preferredChannel);
    if (found) {
      return { entry: found, refreshed: false };
    }

    // Unknown model: force refresh once before returning error
    snap = await this.getSnapshot(true);
    found = this.lookupInSnapshot(snap, requestedModelId, preferredChannel);
    if (found) {
      return { entry: found, refreshed: true };
    }
    return null;
  }

  private lookupInSnapshot(
    snap: RegistrySnapshot,
    requestedModelId: string,
    preferredChannel?: ChannelId,
  ): ModelEntry | null {
    const trimmed = requestedModelId.trim();
    if (!trimmed) return null;

    if (preferredChannel) {
      const direct = snap.byChannelAndId.get(`${preferredChannel}:${trimmed}`);
      if (direct) return direct;
      const prefixed = snap.byExternalId.get(trimmed);
      if (prefixed && prefixed.channel === preferredChannel) return prefixed;
      return null;
    }

    const byExternal = snap.byExternalId.get(trimmed);
    if (byExternal) return byExternal;

    // Support explicit `<channel>:<model>` or `<channel>/<model>` lookup
    for (const channelId of Object.keys(CHANNELS) as ChannelId[]) {
      if (trimmed.startsWith(`${channelId}:`)) {
        const inner = trimmed.slice(channelId.length + 1);
        const entry = snap.byChannelAndId.get(`${channelId}:${inner}`);
        if (entry) return entry;
      }
      if (trimmed.startsWith(`${channelId}/`)) {
        const inner = trimmed.slice(channelId.length + 1);
        const entry = snap.byChannelAndId.get(`${channelId}:${inner}`);
        if (entry) return entry;
      }
    }

    return null;
  }

  private async buildSnapshot(): Promise<RegistrySnapshot> {
    const channelIds = Object.keys(CHANNELS) as ChannelId[];
    const results = await Promise.all(
      channelIds.map((id) => this.discoverChannel(CHANNELS[id])),
    );

    const rawEntries: Array<{
      channel: ChannelId;
      vendor: string;
      upstreamModelId: string;
      created?: number;
      ownedBy: string;
      refreshedAt: string;
      discoveryMethod: 'live-api' | 'platform-catalog';
    }> = [];

    const channelsRecord = {} as Record<ChannelId, ChannelStatus>;

    for (const res of results) {
      channelsRecord[res.status.id] = res.status;
      for (const m of res.models) {
        rawEntries.push({
          channel: res.status.id,
          vendor: res.status.vendor,
          upstreamModelId: m.id,
          created: m.created,
          ownedBy: m.ownedBy || res.status.id,
          refreshedAt: res.status.refreshedAt ?? new Date().toISOString(),
          discoveryMethod: res.status.discoveryMethod === 'live-api' ? 'live-api' : 'platform-catalog',
        });
      }
    }

    // Detect cross-channel model ID collisions
    const idCounts = new Map<string, number>();
    for (const item of rawEntries) {
      idCounts.set(item.upstreamModelId, (idCounts.get(item.upstreamModelId) ?? 0) + 1);
    }

    const models: ModelEntry[] = [];
    const byExternalId = new Map<string, ModelEntry>();
    const byChannelAndId = new Map<string, ModelEntry>();

    for (const item of rawEntries) {
      const hasCollision = (idCounts.get(item.upstreamModelId) ?? 0) > 1;
      const externalId = hasCollision ? `${item.channel}:${item.upstreamModelId}` : item.upstreamModelId;
      const entry: ModelEntry = {
        externalId,
        channel: item.channel,
        vendor: item.vendor,
        upstreamModelId: item.upstreamModelId,
        protocols: inferProtocols(item.channel, item.upstreamModelId),
        capabilities: inferCapabilities(item.channel, item.upstreamModelId),
        created: item.created,
        ownedBy: item.ownedBy,
        refreshedAt: item.refreshedAt,
        discoveryMethod: item.discoveryMethod,
      };
      models.push(entry);
      byExternalId.set(entry.externalId, entry);
      byChannelAndId.set(`${entry.channel}:${entry.upstreamModelId}`, entry);
      // Also allow explicit channel-namespaced lookup even when there's no collision
      byChannelAndId.set(`${entry.channel}:${entry.externalId}`, entry);
    }

    const refreshedAt = new Date().toISOString();
    return {
      models,
      byExternalId,
      byChannelAndId,
      channels: channelsRecord,
      refreshedAt,
      expiresAtMs: Date.now() + this.ttlMs,
    };
  }

  private async discoverChannel(cfg: ChannelConfig): Promise<{
    status: ChannelStatus;
    models: RawDiscoveredModel[];
  }> {
    const nowIso = new Date().toISOString();
    const upstream = resolveChannelUpstream(cfg.id);

    if (!upstream) {
      return {
        status: {
          id: cfg.id,
          vendor: cfg.vendor,
          displayName: cfg.displayName,
          status: 'unconfigured',
          credentialSource: 'none',
          discoveryMethod: 'none',
          modelCount: 0,
          nativePrefix: cfg.nativePrefix,
          nativeAliasPrefix: cfg.nativeAliasPrefix,
          sillyTavernPath: cfg.sillyTavernPath,
          supportedProtocols: cfg.supportedProtocols,
          refreshedAt: nowIso,
          error: `Missing Netlify credentials (${cfg.envUrlVar}/${cfg.envKeyVar} or NETLIFY_AI_GATEWAY_URL/NETLIFY_AI_GATEWAY_KEY).`,
        },
        models: [],
      };
    }

    // Channels with no upstream model-listing endpoint on Netlify AI Gateway use the official platform catalog
    if (!cfg.discoveryEndpoint) {
      const catalog = PLATFORM_PROVIDER_CATALOG[cfg.id] ?? [];
      return {
        status: {
          id: cfg.id,
          vendor: cfg.vendor,
          displayName: cfg.displayName,
          status: 'active',
          credentialSource: upstream.source,
          discoveryMethod: 'platform-catalog',
          modelCount: catalog.length,
          nativePrefix: cfg.nativePrefix,
          nativeAliasPrefix: cfg.nativeAliasPrefix,
          sillyTavernPath: cfg.sillyTavernPath,
          supportedProtocols: cfg.supportedProtocols,
          refreshedAt: nowIso,
          note: 'No dedicated model-listing endpoint exposed by upstream proxy; synced from official Netlify AI Gateway catalog.',
        },
        models: catalog.map((id) => ({ id, ownedBy: cfg.id })),
      };
    }

    try {
      const liveResult = await this.fetchLiveModelsPaginated(cfg, upstream.baseUrl, upstream.apiKey);
      if (liveResult.unsupportedEndpoint) {
        const catalog = PLATFORM_PROVIDER_CATALOG[cfg.id] ?? [];
        return {
          status: {
            id: cfg.id,
            vendor: cfg.vendor,
            displayName: cfg.displayName,
            status: 'active',
            credentialSource: upstream.source,
            discoveryMethod: 'platform-catalog',
            modelCount: catalog.length,
            nativePrefix: cfg.nativePrefix,
            nativeAliasPrefix: cfg.nativeAliasPrefix,
            sillyTavernPath: cfg.sillyTavernPath,
            supportedProtocols: cfg.supportedProtocols,
            refreshedAt: nowIso,
            note: `Upstream model list returned HTTP ${liveResult.httpStatus}; loaded from official Netlify AI Gateway catalog.`,
          },
          models: catalog.map((id) => ({ id, ownedBy: cfg.id })),
        };
      }

      return {
        status: {
          id: cfg.id,
          vendor: cfg.vendor,
          displayName: cfg.displayName,
          status: 'active',
          credentialSource: upstream.source,
          discoveryMethod: 'live-api',
          modelCount: liveResult.models.length,
          nativePrefix: cfg.nativePrefix,
          nativeAliasPrefix: cfg.nativeAliasPrefix,
          sillyTavernPath: cfg.sillyTavernPath,
          supportedProtocols: cfg.supportedProtocols,
          refreshedAt: nowIso,
        },
        models: liveResult.models,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        status: {
          id: cfg.id,
          vendor: cfg.vendor,
          displayName: cfg.displayName,
          status: 'degraded',
          credentialSource: upstream.source,
          discoveryMethod: 'none',
          modelCount: 0,
          nativePrefix: cfg.nativePrefix,
          nativeAliasPrefix: cfg.nativeAliasPrefix,
          sillyTavernPath: cfg.sillyTavernPath,
          supportedProtocols: cfg.supportedProtocols,
          refreshedAt: nowIso,
          error: `Model discovery failed: ${msg}`,
        },
        models: [],
      };
    }
  }

  private async fetchLiveModelsPaginated(
    cfg: ChannelConfig,
    baseUrl: string,
    apiKey: string,
  ): Promise<{ unsupportedEndpoint: boolean; httpStatus?: number; models: RawDiscoveredModel[] }> {
    const collected: RawDiscoveredModel[] = [];
    const seen = new Set<string>();
    let cursor: string | undefined;
    let page = 0;
    const MAX_PAGES = 25;

    while (page < MAX_PAGES) {
      page += 1;
      const params = new URLSearchParams();
      if (cursor) {
        if (cfg.id === 'gemini') {
          params.set('pageToken', cursor);
        } else if (cfg.id === 'anthropic') {
          params.set('after_id', cursor);
        } else {
          params.set('after', cursor);
        }
      }
      const search = params.toString() ? `?${params.toString()}` : '';
      const url = joinUpstreamUrl(baseUrl, cfg.discoveryEndpoint!, search);

      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      };
      if (cfg.id === 'anthropic') {
        headers['Authorization'] = `Bearer ${apiKey}`;
        headers['x-api-key'] = apiKey;
        headers['anthropic-version'] = '2023-06-01';
      } else if (cfg.id === 'gemini') {
        headers['x-goog-api-key'] = apiKey;
      } else {
        headers['Authorization'] = `Bearer ${apiKey}`;
      }

      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), UPSTREAM_CONNECT_TIMEOUT_MS);
      let resp: Response;
      try {
        resp = await this.fetchImpl(url, {
          method: 'GET',
          headers,
          signal: controller.signal,
        });
      } finally {
        clearTimeout(timeout);
      }

      // 403/404 on model discovery indicates the proxy endpoint is not exposed on this channel
      if (resp.status === 404 || resp.status === 403 || resp.status === 405) {
        return { unsupportedEndpoint: true, httpStatus: resp.status, models: [] };
      }

      if (!resp.ok) {
        const text = await resp.text().catch(() => '');
        throw new Error(`HTTP ${resp.status} from ${cfg.discoveryEndpoint}: ${text.slice(0, 200)}`);
      }

      const payload = (await resp.json()) as Record<string, unknown>;
      const items = extractModelArray(cfg.id, payload);
      for (const item of items) {
        if (!seen.has(item.id)) {
          seen.add(item.id);
          collected.push(item);
        }
      }

      const nextCursor = extractNextCursor(cfg.id, payload, items);
      if (!nextCursor || nextCursor === cursor) {
        break;
      }
      cursor = nextCursor;
    }

    return { unsupportedEndpoint: false, models: collected };
  }
}

function extractModelArray(channel: ChannelId, payload: Record<string, unknown>): RawDiscoveredModel[] {
  if (channel === 'gemini' && Array.isArray(payload.models)) {
    return payload.models
      .map((raw) => {
        if (!raw || typeof raw !== 'object') return null;
        const rec = raw as Record<string, unknown>;
        const rawName = typeof rec.name === 'string' ? rec.name : typeof rec.id === 'string' ? rec.id : '';
        const cleanId = rawName.replace(/^models\//, '');
        if (!cleanId) return null;
        return { id: cleanId, ownedBy: 'google' } as RawDiscoveredModel;
      })
      .filter((x): x is RawDiscoveredModel => x !== null);
  }

  const list = Array.isArray(payload.data)
    ? payload.data
    : Array.isArray(payload.models)
      ? payload.models
      : [];

  return list
    .map((raw) => {
      if (typeof raw === 'string') {
        return { id: raw, ownedBy: channel } as RawDiscoveredModel;
      }
      if (!raw || typeof raw !== 'object') return null;
      const rec = raw as Record<string, unknown>;
      const id = typeof rec.id === 'string' ? rec.id : '';
      if (!id) return null;
      const created = typeof rec.created === 'number' ? rec.created : undefined;
      const ownedBy = typeof rec.owned_by === 'string' ? rec.owned_by : channel;
      return { id, created, ownedBy } as RawDiscoveredModel;
    })
    .filter((x): x is RawDiscoveredModel => x !== null);
}

function extractNextCursor(
  channel: ChannelId,
  payload: Record<string, unknown>,
  items: RawDiscoveredModel[],
): string | undefined {
  if (channel === 'gemini') {
    return typeof payload.nextPageToken === 'string' && payload.nextPageToken
      ? payload.nextPageToken
      : undefined;
  }
  if (payload.has_more === true) {
    if (typeof payload.last_id === 'string' && payload.last_id) return payload.last_id;
    if (typeof payload.next_cursor === 'string' && payload.next_cursor) return payload.next_cursor;
    if (typeof payload.after === 'string' && payload.after) return payload.after;
    if (items.length > 0) return items[items.length - 1].id;
  }
  if (typeof payload.next_page === 'string' && payload.next_page) {
    return payload.next_page;
  }
  return undefined;
}
