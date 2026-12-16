import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  beginChatGPTAuth, storePending, takePending, cancelPendingChatGPTAuth,
  chatGPTConnection, completeChatGPTSignIn, exchangeChatGPTCode, isCompleteChatGPTProfile,
} from '../chatgptPlanAuth';
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });
const begin = (subject_id: string) => beginChatGPTAuth({ subject_id, generation: 'one', host_id: 'host', client_id: 'dynamic_agent_client', redirect_uri: 'http://127.0.0.1:23000/api/models/openai/callback', ui_origin: 'http://127.0.0.1:23000' });
describe('ChatGPT auth connection boundary', () => {
  it('cancels one user pending callbacks without affecting another user', () => {
    const one = begin('one'), two = begin('two'); storePending(one.pending); storePending(two.pending);
    cancelPendingChatGPTAuth('one'); expect(takePending(one.pending.state, 'one')).toBeNull(); expect(takePending(two.pending.state, 'two')?.subject_id).toBe('two');
    expect(takePending(two.pending.state, 'two')).toBeNull();
    expect(new URL(begin('one').authorizationUrl).searchParams.has('login_hint')).toBe(false);
  });
  it('does not consume a callback belonging to another TINA user', async () => {
    const login = begin('one'); storePending(login.pending);
    const url = new URL('http://127.0.0.1:23000/api/models/openai/callback');
    url.search = new URLSearchParams({ state: login.pending.state, error: 'access_denied' }).toString();
    await expect(completeChatGPTSignIn('other', url)).rejects.toThrow('another TINA user');
    await expect(completeChatGPTSignIn('one', url)).rejects.toThrow('plan access was not approved');
    await expect(completeChatGPTSignIn('one', url)).rejects.toThrow('already used');
  });
  it('uses the authenticated internal broker and does not send secrets on an unconfigured edge', async () => {
    const fetch = vi.fn().mockResolvedValue(Response.json({ generation: 'test' })); vi.stubGlobal('fetch', fetch);
    vi.stubEnv('TINA_INTERNAL_API_SECRET', 'private-internal'); vi.stubEnv('AGENT_API_URL', 'http://agent-api:8100');
    expect(await chatGPTConnection('one', 'GET')).toEqual({ generation: 'test' });
    expect(fetch.mock.calls[0][0]).toBe('http://agent-api:8100/internal/openai-auth/one');
    expect(fetch.mock.calls[0][1].headers['X-Internal-Secret']).toBe('private-internal');
    await expect(chatGPTConnection('../two', 'DELETE')).rejects.toThrow('Invalid TINA subject');
    vi.stubEnv('TINA_INTERNAL_API_SECRET', ''); await expect(chatGPTConnection('one', 'GET')).rejects.toThrow('not configured');
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it('does not persist a half-registered client_id when token exchange fails and surfaces safe OAuth errors', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const fetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ error: 'invalid_grant', error_description: 'ChatGPT plan is not eligible for direct usage.' }), {
        status: 400, headers: { 'Content-Type': 'application/json' },
      }),
    );
    vi.stubGlobal('fetch', fetch);
    vi.stubEnv('TINA_OPENAI_AUTH_DIR', '/tmp/tina-nonexistent-auth-dir');
    vi.stubEnv('TINA_INTERNAL_API_SECRET', 'private-internal');
    vi.stubEnv('AGENT_API_URL', 'http://agent-api:8100');

    const login = begin('one');
    storePending(login.pending);
    const url = new URL('http://127.0.0.1:23000/api/models/openai/callback');
    url.search = new URLSearchParams({ state: login.pending.state, code: 'synthetic-auth-code', client_id: 'oaiapp_dynamic_123' }).toString();

    await expect(completeChatGPTSignIn('one', url)).rejects.toThrow(
      'OpenAI token exchange failed (HTTP 400, invalid_grant): ChatGPT plan is not eligible for direct usage.',
    );
    // Only the OpenAI token endpoint was called — no PUT to /internal/openai-auth/one persisted an orphan client_id.
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0][0]).toBe('https://auth.openai.com/api/accounts/oauth/token');
    expect(warn).toHaveBeenCalledWith('[chatgpt-oauth] token exchange failed', {
      status: 400, oauth_error: 'invalid_grant', oauth_description: 'ChatGPT plan is not eligible for direct usage.',
    });
  });
  it('supports nested OpenAI error JSON and redacts/drops secrets or non-JSON bodies on token exchange failure', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { pending } = begin('one');
    const authCode = 'secret-code-value-99999';

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ error: { code: 'subscription_required', message: 'Upgrade required.' } }), { status: 400 }),
    ));
    await expect(exchangeChatGPTCode({ code: authCode, callbackClientId: 'oaiapp_1', pending })).rejects.toThrow(
      'OpenAI token exchange failed (HTTP 400, subscription_required): Upgrade required.',
    );

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ error: 'invalid_grant', error_description: `Echoed ${pending.verifier} and eyJhbGciOi.payload.sig` }), { status: 400 }),
    ));
    const secretErr = await exchangeChatGPTCode({ code: authCode, callbackClientId: 'oaiapp_1', pending }).catch((e: Error) => e.message);
    expect(secretErr).toBe('OpenAI token exchange failed (HTTP 400, invalid_grant); restart sign-in.');
    expect(secretErr).not.toContain(pending.verifier);
    expect(secretErr).not.toContain('eyJ');

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('<html>Bad Gateway</html>', { status: 502 })));
    await expect(exchangeChatGPTCode({ code: authCode, callbackClientId: 'oaiapp_1', pending })).rejects.toThrow(
      'OpenAI token exchange failed (HTTP 502); restart sign-in.',
    );
  });
  it('recognizes only profiles with client_id, tokens, and required plan scopes as complete', () => {
    expect(isCompleteChatGPTProfile(null)).toBe(false);
    expect(isCompleteChatGPTProfile({ client_id: 'oaiapp_orphan', host_id: 'urn:uuid:1', access_token: '', refresh_token: '', scopes: [] })).toBe(false);
    expect(isCompleteChatGPTProfile({
      client_id: 'oaiapp_ok', access_token: 'a', refresh_token: 'r',
      scopes: ['openid', 'chatgpt.tokens.use.direct', 'resource.invoke'],
    })).toBe(true);
  });
});
