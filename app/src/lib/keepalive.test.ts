import { afterEach, describe, expect, it, vi } from 'vitest';
import { pingDatabase } from '../../api/keepalive';

const answer = (status: number, body: string) => {
  const fetchMock = vi.fn<typeof fetch>(async () => new Response(body, { status }));
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
};

afterEach(() => vi.unstubAllGlobals());

describe('keepalive', () => {
  it('accepts the refusal that Postgres itself returns', async () => {
    const fetchMock = answer(401, '{"code":"42501","message":"permission denied for schema api"}');
    await expect(pingDatabase('https://db.test', 'key')).resolves.toBeUndefined();
    expect(fetchMock.mock.calls[0]?.[0]).toBe('https://db.test/rest/v1/rpc/me');
  });

  it('fails when the project is paused, the answer comes from the gateway, or the settings are missing', async () => {
    answer(540, '<html>paused</html>');
    await expect(pingDatabase('https://db.test', 'key')).rejects.toThrow('HTTP 540');
    answer(401, '{"message":"Invalid API key"}');
    await expect(pingDatabase('https://db.test', 'key')).rejects.toThrow('HTTP 401');
    await expect(pingDatabase('', 'key')).rejects.toThrow('not set');
  });
});
