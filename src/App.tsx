import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  Check,
  Copy,
  Database,
  Eye,
  EyeOff,
  KeyRound,
  Layers,
  Play,
  RefreshCw,
  Search,
  Server,
  ShieldCheck,
  Terminal,
} from 'lucide-react';

interface ChannelStatus {
  id: string;
  vendor: string;
  displayName: string;
  status: 'active' | 'degraded' | 'unconfigured';
  credentialSource: string;
  discoveryMethod: 'live-api' | 'platform-catalog' | 'none';
  modelCount: number;
  nativePrefix: string;
  nativeAliasPrefix: string;
  sillyTavernPath?: string;
  supportedProtocols: string[];
  refreshedAt: string | null;
  error?: string;
  note?: string;
}

interface UnavailableIntegration {
  id: string;
  name: string;
  category: string;
  reason: string;
}

interface ModelItem {
  id: string;
  object: string;
  created: number;
  owned_by: string;
  channel: string;
  vendor: string;
  upstream_id: string;
  protocols: string[];
  capabilities: string[];
  discovery_method: string;
  refreshed_at: string;
}

type ActiveTab = 'channels' | 'models' | 'playground';
type PlaygroundMode = 'openai-chat' | 'native-anthropic' | 'native-gemini' | 'native-typesafe' | 'openai-responses';

const SESSION_KEY_STORAGE = 'switchboard_gateway_api_key';

export default function App() {
  const [healthOk, setHealthOk] = useState<boolean | null>(null);
  const [apiKey, setApiKey] = useState<string>(() => {
    try {
      return sessionStorage.getItem(SESSION_KEY_STORAGE) ?? '';
    } catch {
      return '';
    }
  });
  const [showKey, setShowKey] = useState(false);
  const [connected, setConnected] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [refreshing, setRefreshing] = useState(false);

  const [channels, setChannels] = useState<ChannelStatus[]>([]);
  const [unavailable, setUnavailable] = useState<UnavailableIntegration[]>([]);
  const [models, setModels] = useState<ModelItem[]>([]);
  const [refreshedAt, setRefreshedAt] = useState<string | null>(null);

  const [activeTab, setActiveTab] = useState<ActiveTab>('channels');
  const [channelFilter, setChannelFilter] = useState<string>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [copiedId, setCopiedId] = useState<string | null>(null);

  // Playground state
  const [pgMode, setPgMode] = useState<PlaygroundMode>('openai-chat');
  const [pgModel, setPgModel] = useState('');
  const [pgSystem, setPgSystem] = useState('You are a concise technical assistant.');
  const [pgPrompt, setPgPrompt] = useState('Reply with a single short sentence confirming this gateway route works.');
  const [pgStream, setPgStream] = useState(true);
  const [pgRunning, setPgRunning] = useState(false);
  const [pgOutput, setPgOutput] = useState('');
  const [pgMeta, setPgMeta] = useState<string | null>(null);

  const origin = typeof window !== 'undefined' ? window.location.origin : '';

  const checkHealth = useCallback(async () => {
    try {
      const r = await fetch('/healthz');
      const data = (await r.json()) as { ok?: boolean };
      setHealthOk(Boolean(r.ok && data.ok));
    } catch {
      setHealthOk(false);
    }
  }, []);

  const loadGatewayData = useCallback(
    async (keyToUse: string, forceRefresh = false) => {
      if (!keyToUse.trim()) {
        setAuthError('Enter your Gateway API Key to load channels and dynamic models.');
        setConnected(false);
        return;
      }

      setLoading(true);
      setAuthError(null);
      try {
        try {
          sessionStorage.setItem(SESSION_KEY_STORAGE, keyToUse);
        } catch {
          // Ignore storage unavailability
        }

        if (forceRefresh) {
          const refreshRes = await fetch('/api/models/refresh', {
            method: 'POST',
            headers: { Authorization: `Bearer ${keyToUse}` },
          });
          if (!refreshRes.ok) {
            const errJson = (await refreshRes.json().catch(() => ({}))) as { error?: { message?: string } };
            throw new Error(errJson.error?.message || `HTTP ${refreshRes.status}`);
          }
        }

        const [chanRes, modRes] = await Promise.all([
          fetch('/api/channels', {
            headers: { Authorization: `Bearer ${keyToUse}` },
          }),
          fetch('/v1/models', {
            headers: { Authorization: `Bearer ${keyToUse}` },
          }),
        ]);

        if (!chanRes.ok) {
          const errJson = (await chanRes.json().catch(() => ({}))) as { error?: { message?: string } };
          throw new Error(errJson.error?.message || `Channels request failed (${chanRes.status})`);
        }
        if (!modRes.ok) {
          const errJson = (await modRes.json().catch(() => ({}))) as { error?: { message?: string } };
          throw new Error(errJson.error?.message || `Models request failed (${modRes.status})`);
        }

        const chanJson = (await chanRes.json()) as {
          channels: ChannelStatus[];
          unavailable_integrations: UnavailableIntegration[];
          refreshed_at: string;
        };
        const modJson = (await modRes.json()) as { data: ModelItem[] };

        setChannels(chanJson.channels ?? []);
        setUnavailable(chanJson.unavailable_integrations ?? []);
        setModels(modJson.data ?? []);
        setRefreshedAt(chanJson.refreshed_at ?? null);
        setConnected(true);
        if (!pgModel && modJson.data?.length) {
          const preferred =
            modJson.data.find((m) => m.channel === 'openai' && m.id.includes('mini')) ?? modJson.data[0];
          setPgModel(preferred.id);
        }
      } catch (err) {
        setConnected(false);
        setAuthError(err instanceof Error ? err.message : 'Failed to connect to gateway');
      } finally {
        setLoading(false);
      }
    },
    [pgModel],
  );

  useEffect(() => {
    void checkHealth();
    if (apiKey) {
      void loadGatewayData(apiKey, false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleRefresh = async () => {
    setRefreshing(true);
    await loadGatewayData(apiKey, true);
    setRefreshing(false);
  };

  const copyText = (id: string, text: string) => {
    void navigator.clipboard?.writeText(text);
    setCopiedId(id);
    setTimeout(() => setCopiedId((prev) => (prev === id ? null : prev)), 1600);
  };

  const filteredModels = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return models.filter((m) => {
      if (channelFilter !== 'all' && m.channel !== channelFilter) return false;
      if (!q) return true;
      return (
        m.id.toLowerCase().includes(q) ||
        m.upstream_id.toLowerCase().includes(q) ||
        m.channel.toLowerCase().includes(q) ||
        m.vendor.toLowerCase().includes(q)
      );
    });
  }, [models, channelFilter, searchQuery]);

  const runPlayground = async () => {
    if (!apiKey.trim()) {
      setAuthError('Gateway API key is required to execute requests.');
      return;
    }
    if (!pgModel.trim()) {
      setPgMeta('Select a model first.');
      return;
    }

    setPgRunning(true);
    setPgOutput('');
    setPgMeta(null);
    const started = performance.now();

    try {
      let endpoint = '/v1/chat/completions';
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      };
      let body: Record<string, unknown> = {};

      if (pgMode === 'openai-chat') {
        endpoint = '/v1/chat/completions';
        body = {
          model: pgModel,
          stream: pgStream,
          max_tokens: 256,
          messages: [
            ...(pgSystem.trim() ? [{ role: 'system', content: pgSystem.trim() }] : []),
            { role: 'user', content: pgPrompt },
          ],
        };
      } else if (pgMode === 'openai-responses') {
        endpoint = '/openai/v1/responses';
        body = {
          model: pgModel,
          max_output_tokens: 256,
          input: pgPrompt,
        };
      } else if (pgMode === 'native-anthropic') {
        endpoint = '/anthropic/v1/messages';
        headers['x-api-key'] = apiKey;
        headers['anthropic-version'] = '2023-06-01';
        delete headers.Authorization;
        body = {
          model: pgModel,
          max_tokens: 256,
          stream: pgStream,
          ...(pgSystem.trim() ? { system: pgSystem.trim() } : {}),
          messages: [{ role: 'user', content: pgPrompt }],
        };
      } else if (pgMode === 'native-gemini') {
        const cleanModel = pgModel.includes(':') ? pgModel.split(':').slice(1).join(':') : pgModel;
        const action = pgStream ? 'streamGenerateContent?alt=sse' : 'generateContent';
        endpoint = `/gemini/v1beta/models/${encodeURIComponent(cleanModel)}:${action}`;
        headers['x-goog-api-key'] = apiKey;
        delete headers.Authorization;
        body = {
          ...(pgSystem.trim() ? { systemInstruction: { parts: [{ text: pgSystem.trim() }] } } : {}),
          contents: [{ role: 'user', parts: [{ text: pgPrompt }] }],
          generationConfig: { maxOutputTokens: 256 },
        };
      } else if (pgMode === 'native-typesafe') {
        endpoint = '/typesafe/v1/systemone';
        body = {
          model: pgModel,
          state: pgPrompt,
          questions: {
            affirmative: {
              type: 'noul',
              instructions: 'Does this state confirm or ask about operational status?',
            },
          },
        };
      }

      const resp = await fetch(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
      });

      const contentType = resp.headers.get('content-type') ?? '';
      if (!resp.ok) {
        const errText = await resp.text();
        setPgOutput(errText);
        setPgMeta(`HTTP ${resp.status} · ${endpoint} · ${Math.round(performance.now() - started)}ms`);
        return;
      }

      if (contentType.includes('text/event-stream') && resp.body) {
        const reader = resp.body.getReader();
        const decoder = new TextDecoder();
        let rawSse = '';
        let assembled = '';
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          const chunk = decoder.decode(value, { stream: true });
          rawSse += chunk;

          for (const line of chunk.split('\n')) {
            if (!line.startsWith('data:')) continue;
            const dataStr = line.slice(5).trim();
            if (!dataStr || dataStr === '[DONE]') continue;
            try {
              const obj = JSON.parse(dataStr) as Record<string, unknown>;
              // OpenAI delta
              const choices = obj.choices as Array<{ delta?: { content?: string } }> | undefined;
              if (choices?.[0]?.delta?.content) {
                assembled += choices[0].delta.content;
              }
              // Anthropic delta
              const delta = obj.delta as { type?: string; text?: string } | undefined;
              if (delta?.type === 'text_delta' && delta.text) {
                assembled += delta.text;
              }
              // Gemini delta
              const candidates = obj.candidates as Array<{ content?: { parts?: Array<{ text?: string }> } }> | undefined;
              const gText = candidates?.[0]?.content?.parts?.[0]?.text;
              if (gText) {
                assembled += gText;
              }
            } catch {
              // Ignore partial JSON lines across chunk boundaries
            }
          }
          setPgOutput(assembled ? `${assembled}\n\n--- RAW SSE FRAMES ---\n${rawSse}` : rawSse);
        }
        setPgMeta(`HTTP 200 SSE · ${endpoint} · ${Math.round(performance.now() - started)}ms`);
      } else {
        const text = await resp.text();
        try {
          setPgOutput(JSON.stringify(JSON.parse(text), null, 2));
        } catch {
          setPgOutput(text);
        }
        setPgMeta(`HTTP ${resp.status} · ${endpoint} · ${Math.round(performance.now() - started)}ms`);
      }
    } catch (err) {
      setPgOutput(err instanceof Error ? err.message : 'Request error');
      setPgMeta('Network error');
    } finally {
      setPgRunning(false);
    }
  };

  const activeChannelCount = channels.filter((c) => c.status === 'active').length;

  return (
    <div className="min-h-screen bg-[#0b0f14] text-[#e6edf3] grid-surface">
      {/* Top Bar */}
      <header className="sticky top-0 z-30 border-b border-[#1e2733] bg-[#0b0f14]/95 backdrop-blur">
        <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-4 px-5 py-3.5">
          <div className="flex items-center gap-3">
            <div className="flex h-9 w-9 items-center justify-center rounded-md border border-emerald-500/40 bg-emerald-500/10 text-emerald-400">
              <Server className="h-4 w-4" />
            </div>
            <div>
              <div className="flex items-center gap-2.5">
                <h1 className="text-sm font-semibold tracking-wide text-[#f0f6fc] uppercase">
                  Switchboard Gateway
                </h1>
                <span
                  className={`inline-flex items-center gap-1.5 rounded border px-2 py-0.5 font-mono text-[11px] ${
                    healthOk
                      ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-400'
                      : healthOk === false
                        ? 'border-rose-500/30 bg-rose-500/10 text-rose-400'
                        : 'border-slate-700 bg-slate-800/50 text-slate-400'
                  }`}
                >
                  <span
                    className={`h-1.5 w-1.5 rounded-full ${
                      healthOk ? 'bg-emerald-400' : healthOk === false ? 'bg-rose-400' : 'bg-slate-400'
                    }`}
                  />
                  /healthz {healthOk ? 'OK' : healthOk === false ? 'DOWN' : '...'}
                </span>
              </div>
              <p className="font-mono text-[11px] text-[#8b98a8]">
                Netlify AI Gateway · Multi-Channel Native Passthrough &amp; OpenAI Compat
              </p>
            </div>
          </div>

          <form
            onSubmit={(e) => {
              e.preventDefault();
              void loadGatewayData(apiKey, false);
            }}
            className="flex flex-wrap items-center gap-2"
          >
            <div className="relative flex items-center">
              <KeyRound className="pointer-events-none absolute left-2.5 h-3.5 w-3.5 text-[#8b98a8]" />
              <input
                type={showKey ? 'text' : 'password'}
                value={apiKey}
                onChange={(e) => setApiKey(e.target.value)}
                placeholder="Gateway API Key"
                aria-label="Gateway API Key"
                className="h-9 w-52 rounded-md border border-[#1e2733] bg-[#111720] pl-8 pr-8 font-mono text-xs text-[#e6edf3] placeholder-[#5c6878] focus:border-emerald-500/60 focus:outline-none"
              />
              <button
                type="button"
                onClick={() => setShowKey((s) => !s)}
                aria-label="Toggle key visibility"
                className="absolute right-2 text-[#8b98a8] hover:text-[#e6edf3]"
              >
                {showKey ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
              </button>
            </div>
            <button
              type="submit"
              disabled={loading}
              className="inline-flex h-9 items-center gap-1.5 rounded-md border border-emerald-500/40 bg-emerald-500/15 px-3 font-mono text-xs font-medium text-emerald-300 transition hover:bg-emerald-500/25 disabled:opacity-50"
            >
              <ShieldCheck className="h-3.5 w-3.5" />
              {loading ? 'Connecting...' : connected ? 'Connected' : 'Connect'}
            </button>
            {connected && (
              <button
                type="button"
                onClick={() => void handleRefresh()}
                disabled={refreshing}
                className="inline-flex h-9 items-center gap-1.5 rounded-md border border-[#1e2733] bg-[#111720] px-3 font-mono text-xs text-[#c9d3df] transition hover:border-[#303d4e] hover:bg-[#161e29] disabled:opacity-50"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${refreshing ? 'animate-spin' : ''}`} />
                Refresh
              </button>
            )}
          </form>
        </div>
      </header>

      <main className="mx-auto max-w-7xl px-5 py-6">
        {authError && (
          <div className="mb-5 flex items-center gap-2.5 rounded-md border border-amber-500/30 bg-amber-500/10 px-4 py-3 font-mono text-xs text-amber-200">
            <AlertTriangle className="h-4 w-4 shrink-0 text-amber-400" />
            <span>{authError}</span>
          </div>
        )}

        {/* Telemetry Summary Strip */}
        <section className="mb-6 grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <div className="rounded-md border border-[#1e2733] bg-[#111720]/90 p-4">
            <div className="flex items-center justify-between text-xs text-[#8b98a8]">
              <span>Active Channels</span>
              <Layers className="h-3.5 w-3.5 text-emerald-400" />
            </div>
            <div className="mt-2 font-mono text-2xl font-semibold text-[#f0f6fc]">
              {connected ? `${activeChannelCount} / ${channels.length}` : '—'}
            </div>
            <div className="mt-1 font-mono text-[11px] text-[#6d7a8a]">
              Netlify AI Gateway billing active
            </div>
          </div>

          <div className="rounded-md border border-[#1e2733] bg-[#111720]/90 p-4">
            <div className="flex items-center justify-between text-xs text-[#8b98a8]">
              <span>Discovered Models</span>
              <Database className="h-3.5 w-3.5 text-emerald-400" />
            </div>
            <div className="mt-2 font-mono text-2xl font-semibold text-[#f0f6fc]">
              {connected ? models.length : '—'}
            </div>
            <div className="mt-1 font-mono text-[11px] text-[#6d7a8a]">
              {refreshedAt ? `Synced ${new Date(refreshedAt).toLocaleTimeString()}` : 'Authenticate to inspect'}
            </div>
          </div>

          <div className="rounded-md border border-[#1e2733] bg-[#111720]/90 p-4">
            <div className="flex items-center justify-between text-xs text-[#8b98a8]">
              <span>Protocol Modes</span>
              <Activity className="h-3.5 w-3.5 text-amber-400" />
            </div>
            <div className="mt-2 font-mono text-base font-semibold text-[#f0f6fc]">
              Native + OpenAI /v1
            </div>
            <div className="mt-1 font-mono text-[11px] text-[#6d7a8a]">
              50MB JSON &amp; raw multipart/binary
            </div>
          </div>

          <div className="rounded-md border border-[#1e2733] bg-[#111720]/90 p-4">
            <div className="flex items-center justify-between text-xs text-[#8b98a8]">
              <span>External Blocked</span>
              <AlertTriangle className="h-3.5 w-3.5 text-amber-400" />
            </div>
            <div className="mt-2 font-mono text-2xl font-semibold text-[#f0f6fc]">
              {connected ? unavailable.length : '—'}
            </div>
            <div className="mt-1 font-mono text-[11px] text-[#6d7a8a]">
              OAuth / service authorization pending
            </div>
          </div>
        </section>

        {/* Navigation Tabs */}
        <div className="mb-5 flex flex-wrap items-center gap-1 border-b border-[#1e2733]">
          {(
            [
              { id: 'channels', label: 'Channels & Endpoints' },
              { id: 'models', label: `Model Registry (${models.length})` },
              { id: 'playground', label: 'Gateway Tester' },
            ] as const
          ).map((tab) => (
            <button
              key={tab.id}
              type="button"
              onClick={() => setActiveTab(tab.id)}
              className={`border-b-2 px-4 py-2.5 font-mono text-xs transition ${
                activeTab === tab.id
                  ? 'border-emerald-400 text-emerald-300'
                  : 'border-transparent text-[#8b98a8] hover:text-[#e6edf3]'
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>

        {!connected ? (
          <div className="rounded-md border border-[#1e2733] bg-[#111720]/80 p-8 text-center">
            <KeyRound className="mx-auto h-7 w-7 text-emerald-400/80" />
            <h2 className="mt-3 text-base font-semibold text-[#f0f6fc]">Gateway Authentication Required</h2>
            <p className="mx-auto mt-1.5 max-w-lg text-sm text-[#8b98a8]">
              All model registry and proxy routes except <code className="text-emerald-300">/healthz</code> require
              your Gateway API Key. Enter the key in the top bar to inspect live channels, models, and run test
              requests.
            </p>
          </div>
        ) : null}

        {connected && activeTab === 'channels' && (
          <div className="space-y-6">
            <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
              {channels.map((ch) => (
                <div
                  key={ch.id}
                  className="rounded-md border border-[#1e2733] bg-[#111720]/90 p-4 transition hover:border-[#2a3646]"
                >
                  <div className="flex items-start justify-between gap-3">
                    <div>
                      <div className="flex items-center gap-2">
                        <span className="font-mono text-sm font-semibold text-[#f0f6fc]">{ch.vendor}</span>
                        <span className="rounded border border-[#243040] bg-[#0b0f14] px-1.5 py-0.5 font-mono text-[10px] text-[#8b98a8]">
                          {ch.id}
                        </span>
                      </div>
                      <p className="mt-0.5 text-xs text-[#8b98a8]">{ch.displayName}</p>
                    </div>
                    <span
                      className={`rounded border px-2 py-0.5 font-mono text-[11px] ${
                        ch.status === 'active'
                          ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300'
                          : ch.status === 'degraded'
                            ? 'border-rose-500/30 bg-rose-500/10 text-rose-300'
                            : 'border-amber-500/30 bg-amber-500/10 text-amber-300'
                      }`}
                    >
                      {ch.status.toUpperCase()} · {ch.modelCount} models
                    </span>
                  </div>

                  <div className="mt-3 space-y-1.5 border-t border-[#1a222d] pt-3 font-mono text-[11px]">
                    <div className="flex items-center justify-between text-[#c9d3df]">
                      <span className="text-[#8b98a8]">Native Prefix:</span>
                      <button
                        type="button"
                        onClick={() => copyText(`nat-${ch.id}`, `${origin}${ch.nativePrefix}`)}
                        className="inline-flex items-center gap-1 text-emerald-300 hover:underline"
                      >
                        {ch.nativePrefix}
                        {copiedId === `nat-${ch.id}` ? (
                          <Check className="h-3 w-3" />
                        ) : (
                          <Copy className="h-3 w-3 opacity-70" />
                        )}
                      </button>
                    </div>
                    {ch.sillyTavernPath && (
                      <div className="flex items-center justify-between text-[#c9d3df]">
                        <span className="text-[#8b98a8]">SillyTavern Base URL:</span>
                        <button
                          type="button"
                          onClick={() => copyText(`st-${ch.id}`, `${origin}${ch.sillyTavernPath}`)}
                          className="inline-flex items-center gap-1 text-amber-300 hover:underline"
                        >
                          {ch.sillyTavernPath}
                          {copiedId === `st-${ch.id}` ? (
                            <Check className="h-3 w-3" />
                          ) : (
                            <Copy className="h-3 w-3 opacity-70" />
                          )}
                        </button>
                      </div>
                    )}
                    <div className="flex items-center justify-between">
                      <span className="text-[#8b98a8]">Discovery:</span>
                      <span className="text-[#c9d3df]">{ch.discoveryMethod}</span>
                    </div>
                    <div className="flex flex-wrap gap-1 pt-1">
                      {ch.supportedProtocols.map((p) => (
                        <span
                          key={p}
                          className="rounded bg-[#17202c] px-1.5 py-0.5 text-[10px] text-[#9fb0c4]"
                        >
                          {p}
                        </span>
                      ))}
                    </div>
                  </div>

                  {(ch.note || ch.error) && (
                    <p
                      className={`mt-2.5 text-[11px] ${
                        ch.error ? 'text-rose-300' : 'text-[#7f8c9d]'
                      }`}
                    >
                      {ch.error ?? ch.note}
                    </p>
                  )}
                </div>
              ))}
            </div>

            {unavailable.length > 0 && (
              <div className="rounded-md border border-[#1e2733] bg-[#111720]/80 p-4">
                <h3 className="font-mono text-xs font-semibold uppercase tracking-wider text-amber-300">
                  Unavailable External Integrations (Authorization Required)
                </h3>
                <div className="mt-3 grid grid-cols-1 gap-2.5 md:grid-cols-2 lg:grid-cols-3">
                  {unavailable.map((item) => (
                    <div key={item.id} className="rounded border border-[#1e2733] bg-[#0b0f14] p-3">
                      <div className="flex items-center justify-between">
                        <span className="font-mono text-xs font-medium text-[#e6edf3]">{item.name}</span>
                        <span className="font-mono text-[10px] text-[#8b98a8]">{item.category}</span>
                      </div>
                      <p className="mt-1 text-[11px] text-[#8b98a8]">{item.reason}</p>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}

        {connected && activeTab === 'models' && (
          <div className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex flex-wrap items-center gap-1.5">
                {['all', ...channels.map((c) => c.id)].map((cid) => (
                  <button
                    key={cid}
                    type="button"
                    onClick={() => setChannelFilter(cid)}
                    className={`rounded-md border px-2.5 py-1 font-mono text-xs transition ${
                      channelFilter === cid
                        ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
                        : 'border-[#1e2733] bg-[#111720] text-[#8b98a8] hover:text-[#e6edf3]'
                    }`}
                  >
                    {cid}
                  </button>
                ))}
              </div>
              <div className="relative">
                <Search className="pointer-events-none absolute left-2.5 top-2.5 h-3.5 w-3.5 text-[#8b98a8]" />
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Filter model ID..."
                  className="h-8 w-64 rounded-md border border-[#1e2733] bg-[#111720] pl-8 pr-3 font-mono text-xs text-[#e6edf3] placeholder-[#5c6878] focus:border-emerald-500/60 focus:outline-none"
                />
              </div>
            </div>

            <div className="overflow-x-auto rounded-md border border-[#1e2733] bg-[#111720]/90">
              <table className="w-full text-left font-mono text-xs">
                <thead className="border-b border-[#1e2733] bg-[#0e141c] text-[11px] text-[#8b98a8]">
                  <tr>
                    <th className="px-4 py-2.5">External Model ID</th>
                    <th className="px-4 py-2.5">Channel</th>
                    <th className="px-4 py-2.5">Upstream ID</th>
                    <th className="px-4 py-2.5">Protocols</th>
                    <th className="px-4 py-2.5">Capabilities</th>
                    <th className="px-4 py-2.5 text-right">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#1a222d]">
                  {filteredModels.map((m) => (
                    <tr key={`${m.channel}:${m.id}`} className="hover:bg-[#161e29]/70">
                      <td className="px-4 py-2.5 font-medium text-[#f0f6fc]">{m.id}</td>
                      <td className="px-4 py-2.5 text-emerald-300">{m.channel}</td>
                      <td className="px-4 py-2.5 text-[#8b98a8]">{m.upstream_id}</td>
                      <td className="px-4 py-2.5">
                        <div className="flex flex-wrap gap-1">
                          {m.protocols.map((p) => (
                            <span key={p} className="rounded bg-[#1a2431] px-1.5 py-0.5 text-[10px] text-[#a7b6c8]">
                              {p}
                            </span>
                          ))}
                        </div>
                      </td>
                      <td className="px-4 py-2.5 text-[11px] text-[#8b98a8]">{m.capabilities.join(', ')}</td>
                      <td className="px-4 py-2.5 text-right">
                        <button
                          type="button"
                          onClick={() => {
                            setPgModel(m.id);
                            if (m.channel === 'anthropic') setPgMode('native-anthropic');
                            else if (m.channel === 'gemini') setPgMode('native-gemini');
                            else if (m.channel === 'typesafe') setPgMode('native-typesafe');
                            else setPgMode('openai-chat');
                            setActiveTab('playground');
                          }}
                          className="rounded border border-[#283546] bg-[#0b0f14] px-2 py-1 text-[11px] text-emerald-300 hover:border-emerald-500/50"
                        >
                          Test
                        </button>
                      </td>
                    </tr>
                  ))}
                  {filteredModels.length === 0 && (
                    <tr>
                      <td colSpan={6} className="px-4 py-8 text-center text-[#8b98a8]">
                        No models matched your filter.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {connected && activeTab === 'playground' && (
          <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
            <div className="space-y-4 rounded-md border border-[#1e2733] bg-[#111720]/90 p-4 lg:col-span-5">
              <div className="flex items-center gap-2 font-mono text-xs font-semibold uppercase tracking-wider text-emerald-300">
                <Terminal className="h-3.5 w-3.5" />
                Request Builder
              </div>

              <div>
                <label className="mb-1 block font-mono text-[11px] text-[#8b98a8]">Gateway Mode</label>
                <select
                  value={pgMode}
                  onChange={(e) => setPgMode(e.target.value as PlaygroundMode)}
                  className="h-9 w-full rounded-md border border-[#1e2733] bg-[#0b0f14] px-2.5 font-mono text-xs text-[#e6edf3] focus:border-emerald-500/60 focus:outline-none"
                >
                  <option value="openai-chat">POST /v1/chat/completions (OpenAI Compat + Native)</option>
                  <option value="openai-responses">POST /openai/v1/responses (OpenAI Responses)</option>
                  <option value="native-anthropic">POST /anthropic/v1/messages (Anthropic Native)</option>
                  <option value="native-gemini">POST /gemini/v1beta/models/... (Gemini Native)</option>
                  <option value="native-typesafe">POST /typesafe/v1/systemone (Typesafe Native)</option>
                </select>
              </div>

              <div>
                <label className="mb-1 block font-mono text-[11px] text-[#8b98a8]">Target Model</label>
                <select
                  value={pgModel}
                  onChange={(e) => setPgModel(e.target.value)}
                  className="h-9 w-full rounded-md border border-[#1e2733] bg-[#0b0f14] px-2.5 font-mono text-xs text-[#e6edf3] focus:border-emerald-500/60 focus:outline-none"
                >
                  {models.map((m) => (
                    <option key={`${m.channel}:${m.id}`} value={m.id}>
                      [{m.channel}] {m.id}
                    </option>
                  ))}
                </select>
              </div>

              {pgMode !== 'native-typesafe' && pgMode !== 'openai-responses' && (
                <div>
                  <label className="mb-1 block font-mono text-[11px] text-[#8b98a8]">System Prompt</label>
                  <textarea
                    rows={2}
                    value={pgSystem}
                    onChange={(e) => setPgSystem(e.target.value)}
                    className="w-full rounded-md border border-[#1e2733] bg-[#0b0f14] p-2.5 font-mono text-xs text-[#e6edf3] focus:border-emerald-500/60 focus:outline-none"
                  />
                </div>
              )}

              <div>
                <label className="mb-1 block font-mono text-[11px] text-[#8b98a8]">
                  {pgMode === 'native-typesafe' ? 'State Text' : 'User Prompt'}
                </label>
                <textarea
                  rows={4}
                  value={pgPrompt}
                  onChange={(e) => setPgPrompt(e.target.value)}
                  className="w-full rounded-md border border-[#1e2733] bg-[#0b0f14] p-2.5 font-mono text-xs text-[#e6edf3] focus:border-emerald-500/60 focus:outline-none"
                />
              </div>

              {(pgMode === 'openai-chat' || pgMode === 'native-anthropic' || pgMode === 'native-gemini') && (
                <label className="flex items-center gap-2 font-mono text-xs text-[#c9d3df]">
                  <input
                    type="checkbox"
                    checked={pgStream}
                    onChange={(e) => setPgStream(e.target.checked)}
                    className="h-3.5 w-3.5 accent-emerald-500"
                  />
                  Stream SSE response
                </label>
              )}

              <button
                type="button"
                onClick={() => void runPlayground()}
                disabled={pgRunning}
                className="inline-flex h-9 w-full items-center justify-center gap-2 rounded-md border border-emerald-500/40 bg-emerald-500/20 font-mono text-xs font-semibold text-emerald-200 transition hover:bg-emerald-500/30 disabled:opacity-50"
              >
                <Play className="h-3.5 w-3.5" />
                {pgRunning ? 'Executing...' : 'Send Gateway Request'}
              </button>
            </div>

            <div className="flex flex-col rounded-md border border-[#1e2733] bg-[#111720]/90 p-4 lg:col-span-7">
              <div className="flex items-center justify-between border-b border-[#1e2733] pb-2.5">
                <span className="font-mono text-xs font-semibold uppercase tracking-wider text-[#c9d3df]">
                  Response Stream / Payload
                </span>
                {pgMeta && <span className="font-mono text-[11px] text-emerald-300">{pgMeta}</span>}
              </div>
              <pre className="mt-3 min-h-[320px] flex-1 overflow-auto whitespace-pre-wrap rounded border border-[#1a222d] bg-[#080b0f] p-3.5 font-mono text-xs leading-relaxed text-[#d7e0ea]">
                {pgOutput || 'Run a request to inspect live gateway output.'}
              </pre>
            </div>
          </div>
        )}
      </main>
    </div>
  );
}
