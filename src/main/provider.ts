import type { ModelConfig } from '../shared/types';

export interface ChatMessage { role: 'system' | 'user' | 'assistant'; content: string }
export type ProviderErrorCode = 'ABORTED' | 'AUTH' | 'BALANCE' | 'RATE_LIMIT' | 'MODEL' | 'NETWORK' | 'FORMAT' | 'TIMEOUT';
export type TimeoutPhase = 'first-token' | 'idle' | 'overall';
const ERRORS: Record<ProviderErrorCode, string> = {
  ABORTED: '已取消生成', AUTH: '认证失败，请检查 API 密钥', BALANCE: '余额或配额不足',
  RATE_LIMIT: '请求过于频繁，请稍后重连', MODEL: '模型不存在或无访问权限',
  NETWORK: '网络连接失败或流意外中断', FORMAT: '服务返回了无法解析的数据', TIMEOUT: '模型响应超时'
};
export class ProviderError extends Error {
  constructor(public code: ProviderErrorCode, public timeoutPhase?: TimeoutPhase) { super(ERRORS[code]); this.name = 'ProviderError'; }
}
export function isAbort(error: unknown): boolean {
  return error instanceof ProviderError && error.code === 'ABORTED' || error instanceof Error && error.name === 'AbortError';
}
export function safeError(error: unknown): string {
  return error instanceof ProviderError ? error.message : '操作失败，请检查配置或稍后重试';
}
function failure(status: number, detail: unknown): ProviderError {
  // Inspect service errors to classify, but never echo any upstream string/URL/key.
  const text = JSON.stringify(detail ?? '').toLowerCase();
  if (/insufficient_quota|balance|credit|billing|quota_exceeded|余额|欠费/.test(text) || status === 402) return new ProviderError('BALANCE');
  if (status === 401 || status === 403 || /invalid_api_key|authentication|unauthorized/.test(text)) return new ProviderError('AUTH');
  if (status === 429 || /rate_limit|too_many_requests/.test(text)) return new ProviderError('RATE_LIMIT');
  if (status === 404 || /model_not_found|invalid_model|model.*does not exist/.test(text)) return new ProviderError('MODEL');
  return new ProviderError(status >= 500 ? 'NETWORK' : 'FORMAT');
}

export function parseModelUrl(value: string): URL {
  let url: URL;
  try { url = new URL(value); } catch { throw new Error('模型服务地址无效'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error('模型服务地址必须是无凭据的 HTTP(S) 地址');
  if (url.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) throw new Error('远程模型服务必须使用 HTTPS；HTTP 仅允许本机回环地址');
  return url;
}

export async function listModels(baseUrl: string, apiKey: string): Promise<string[]> {
  const url = parseModelUrl(baseUrl);
  if (!apiKey || apiKey.length > 8_000 || /[\r\n]/.test(apiKey)) throw new ProviderError('AUTH');
  url.pathname = `${url.pathname.replace(/\/$/, '').replace(/\/chat\/completions$/, '')}/models`;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10_000);
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    const response = await fetch(url, { method: 'GET', redirect: 'error', signal: controller.signal,
      headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' } });
    if (!response.ok) throw failure(response.status, '');
    if (!response.body || !response.headers.get('content-type')?.toLowerCase().includes('application/json')) throw new ProviderError('FORMAT');
    reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      size += next.value.byteLength;
      if (size > 1_000_000) throw new ProviderError('FORMAT');
      chunks.push(next.value);
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
    const result: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    if (!result || typeof result !== 'object' || !Array.isArray((result as { data?: unknown }).data)) throw new ProviderError('FORMAT');
    return [...new Set((result as { data: { id?: unknown }[] }).data
      .map(item => item?.id).filter((id): id is string => typeof id === 'string' && !!id.trim() && id.length <= 200 && !id.includes('\u0000')))].slice(0, 500);
  } catch (error) {
    if (controller.signal.aborted) throw new ProviderError('TIMEOUT');
    if (error instanceof ProviderError) throw error;
    if (error instanceof SyntaxError || error instanceof TypeError && /encod/i.test(error.message)) throw new ProviderError('FORMAT');
    throw new ProviderError('NETWORK');
  } finally {
    clearTimeout(timeout);
    controller.abort();
    if (reader) { await reader.cancel().catch(() => {}); reader.releaseLock(); }
  }
}

export async function streamCompletion(
  model: ModelConfig, apiKey: string, messages: ChatMessage[],
  options: { signal: AbortSignal; onDelta: (content: string, thinking?: string) => void; timeoutMs?: number; firstTokenTimeoutMs?: number; idleTimeoutMs?: number }
): Promise<{ content: string; thinking: string }> {
  if (options.signal.aborted) throw new ProviderError('ABORTED');
  let url: URL;
  try {
    url = parseModelUrl(model.baseUrl);
    url.pathname = url.pathname.replace(/\/$/, '');
    if (!url.pathname.endsWith('/chat/completions')) url.pathname += '/chat/completions';
  } catch { throw new ProviderError('FORMAT'); }
  if (!apiKey) throw new ProviderError('AUTH');
  const controller = new AbortController();
  let timedOut = false;
  let timeoutPhase: TimeoutPhase | undefined;
  const timeout = (phase: TimeoutPhase) => { timedOut = true; timeoutPhase = phase; controller.abort(); };
  const overallTimeout = Math.min(Math.max(options.timeoutMs ?? 180_000, 1), 600_000);
  const firstTokenTimeout = Math.min(Math.max(options.firstTokenTimeoutMs ?? 30_000, 1), overallTimeout, 120_000);
  const idleTimeout = Math.min(Math.max(options.idleTimeoutMs ?? 20_000, 1), overallTimeout, 120_000);
  const overall = setTimeout(() => timeout('overall'), overallTimeout);
  let tokenTimer = setTimeout(() => timeout('first-token'), firstTokenTimeout);
  const abort = () => controller.abort();
  options.signal.addEventListener('abort', abort, { once: true });
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let content = '', thinking = '', finished = false, done = false;
  const accept = (body: unknown) => {
    if (!body || typeof body !== 'object') throw new ProviderError('FORMAT');
    const value = body as { error?: unknown; choices?: { delta?: { content?: unknown; reasoning_content?: unknown; reasoning?: unknown }; finish_reason?: unknown }[] };
    if (value.error) throw failure(0, value.error);
    if (!Array.isArray(value.choices)) throw new ProviderError('FORMAT');
    if (!value.choices.length) return; // OpenAI usage-only event.
    const choice = value.choices[0];
    const delta = choice.delta;
    if (!delta && !choice.finish_reason) throw new ProviderError('FORMAT');
    const text = delta?.content ?? '';
    const reasoning = delta?.reasoning_content ?? delta?.reasoning ?? '';
    if (typeof text !== 'string' || typeof reasoning !== 'string') throw new ProviderError('FORMAT');
    if (text || reasoning) {
      content += text; thinking += reasoning;
      if (content.length > 1_000_000 || thinking.length > 200_000) throw new ProviderError('FORMAT');
      clearTimeout(tokenTimer);
      tokenTimer = setTimeout(() => timeout('idle'), idleTimeout);
      if (!controller.signal.aborted) options.onDelta(text, reasoning);
    }
    if (choice.finish_reason != null) finished = true;
  };
  const event = (data: string) => {
    if (!data.trim()) return;
    if (data.trim() === '[DONE]') { done = true; return; }
    let value: unknown;
    try { value = JSON.parse(data); } catch { throw new ProviderError('FORMAT'); }
    accept(value);
  };
  try {
    const response = await fetch(url, { method: 'POST', redirect: 'error', signal: controller.signal,
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json', Accept: 'text/event-stream' },
      body: JSON.stringify({ model: model.model, messages, stream: true }) });
    if (!response.body) throw new ProviderError('FORMAT');
    reader = response.body.getReader();
    if (!response.ok) {
      let detail = '';
      const decoder = new TextDecoder();
      while (detail.length < 16_384) {
        const next = await reader.read();
        if (next.done) break;
        detail += decoder.decode(next.value, { stream: true }).slice(0, 16_384 - detail.length);
      }
      throw failure(response.status, detail);
    }
    if (!response.headers.get('content-type')?.toLowerCase().includes('text/event-stream')) throw new ProviderError('FORMAT');
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let buffer = '', data: string[] = [], eventSize = 0;
    const parseLines = (eof = false) => {
      for (;;) {
        const at = buffer.search(/[\r\n]/);
        if (at < 0) break;
        if (!eof && buffer[at] === '\r' && at === buffer.length - 1) break;
        const line = buffer.slice(0, at);
        const count = buffer[at] === '\r' && buffer[at + 1] === '\n' ? 2 : 1;
        buffer = buffer.slice(at + count);
        if (!line) { if (data.length) event(data.join('\n')); data = []; eventSize = 0; }
        else if (line.startsWith('data:')) {
          const value = line.slice(5).replace(/^ /, '');
          eventSize += value.length + 1;
          if (eventSize > 1_000_000 || data.length >= 4096) throw new ProviderError('FORMAT');
          data.push(value);
        }
        if (done) return;
      }
      if (buffer.length > 1_000_000) throw new ProviderError('FORMAT');
    };
    while (!done) {
      const next = await reader.read();
      if (next.done) { buffer += decoder.decode(); parseLines(true); break; }
      buffer += decoder.decode(next.value, { stream: true });
      parseLines();
    }
    if (options.signal.aborted) throw new ProviderError('ABORTED');
    if (timedOut) throw new ProviderError('TIMEOUT', timeoutPhase);
    if (!done && !finished) throw new ProviderError('NETWORK');
    if (!content && !thinking) throw new ProviderError('FORMAT');
    return { content, thinking };
  } catch (error) {
    if (options.signal.aborted) throw new ProviderError('ABORTED');
    if (timedOut) throw new ProviderError('TIMEOUT', timeoutPhase);
    if (error instanceof ProviderError) throw error;
    if (error instanceof TypeError && /encoded|encoding/i.test(error.message)) throw new ProviderError('FORMAT');
    throw new ProviderError('NETWORK');
  } finally {
    clearTimeout(overall); clearTimeout(tokenTimer);
    options.signal.removeEventListener('abort', abort);
    controller.abort();
    if (reader) { await reader.cancel().catch(() => {}); reader.releaseLock(); }
  }
}
