import { botFetch, type BotConnection } from './bot-transcript';

export interface SseStreamOptions {
  onEvent: (payload: unknown) => boolean | void;
  onStateChange?: (connected: boolean) => void;
  initialRetryMs?: number;
  maxRetryMs?: number;
  /** Abort a byte-silent attempt and reconnect after this many ms (default 45s = 3x server 15s keepalive; 0 disables). */
  idleTimeoutMs?: number;
}

const PERMANENT_STOP_STATUSES = new Set([401, 403, 404, 405, 410]);
const DEFAULT_IDLE_TIMEOUT_MS = 45000;

/**
 * Bearer-authenticated SSE consumer over `botFetch` (never puts tokens in query strings).
 * Returns a stop function that aborts the active fetch and cancels pending reconnect timers.
 */
export function openSseStream(config: BotConnection, path: string, options: SseStreamOptions): () => void {
  const abort = new AbortController();
  const baseRetry = options.initialRetryMs ?? 1500;
  const maxRetry = options.maxRetryMs ?? 12000;
  const idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
  let retryMs = baseRetry;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let connected = false;
  let closed = false;

  const setConnected = (next: boolean) => {
    if (connected === next) return;
    connected = next;
    if (!closed) options.onStateChange?.(next);
  };

  const stop = () => {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    if (connected) {
      connected = false;
      options.onStateChange?.(false);
    }
    abort.abort();
  };

  const dispatchBlock = (block: string): boolean => {
    const dataLines: string[] = [];
    for (const rawLine of block.split('\n')) {
      const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
      if (!line || line.startsWith(':')) continue;
      if (line.startsWith('data:')) {
        dataLines.push(line.startsWith('data: ') ? line.slice(6) : line.slice(5));
      }
    }
    if (!dataLines.length) return true;
    try {
      const parsed = JSON.parse(dataLines.join('\n'));
      return options.onEvent(parsed) !== false;
    } catch {
      return true;
    }
  };

  const connect = async () => {
    if (closed || abort.signal.aborted) return;
    const attemptAbort = new AbortController();
    const onOuterAbort = () => attemptAbort.abort();
    abort.signal.addEventListener('abort', onOuterAbort, { once: true });
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    const armIdleWatchdog = () => {
      if (idleTimer) clearTimeout(idleTimer);
      if (idleTimeoutMs > 0) {
        idleTimer = setTimeout(() => attemptAbort.abort(), idleTimeoutMs);
      }
    };
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    let shouldReconnect = true;
    try {
      armIdleWatchdog();
      const response = await botFetch(config, path, {
        method: 'GET',
        headers: { Accept: 'text/event-stream' },
        signal: attemptAbort.signal,
      });
      if (!response.ok) {
        if (PERMANENT_STOP_STATUSES.has(response.status)) shouldReconnect = false;
        return;
      }
      const contentType = (response.headers.get('content-type') || '').toLowerCase();
      if (!contentType.includes('text/event-stream') || !response.body) {
        shouldReconnect = false;
        return;
      }
      retryMs = baseRetry;
      setConnected(true);
      reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      while (!closed && !attemptAbort.signal.aborted) {
        armIdleWatchdog();
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        // Normalize CRLF on the combined buffer so a `\r` / `\n` split across chunks is never missed.
        if (buffer.includes('\r')) buffer = buffer.replace(/\r\n/g, '\n');
        let sep = buffer.indexOf('\n\n');
        while (sep !== -1) {
          const block = buffer.slice(0, sep);
          buffer = buffer.slice(sep + 2);
          if (!dispatchBlock(block)) {
            shouldReconnect = false;
            return;
          }
          sep = buffer.indexOf('\n\n');
        }
      }
      buffer += decoder.decode();
      if (buffer.includes('\r')) buffer = buffer.replace(/\r\n/g, '\n');
      if (buffer.trim() && !dispatchBlock(buffer)) shouldReconnect = false;
    } catch {
      // Transient drop, idle timeout, or abort; fallback poller keeps the UI alive.
    } finally {
      if (idleTimer) clearTimeout(idleTimer);
      abort.signal.removeEventListener('abort', onOuterAbort);
      if (reader) {
        try { await reader.cancel(); } catch { /* ignore */ }
      }
      setConnected(false);
    }
    if (!closed && !abort.signal.aborted && shouldReconnect) {
      const jitter = 0.8 + Math.random() * 0.4;
      const delay = Math.round(retryMs * jitter);
      retryMs = Math.min(maxRetry, retryMs * 2);
      timer = setTimeout(() => { void connect(); }, delay);
    }
  };

  void connect();
  return stop;
}
