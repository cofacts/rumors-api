// Covers how rumors-api uses request-filtering-agent, not the package itself: our URL
// checks, our default agent options, and that the agent stays on the Request through
// redirects and media-manager's re-wrapping.
import http from 'http';
import fetch, { Request } from 'node-fetch';
import {
  assertMediaUrl,
  createSafeAgents,
  createSafeMediaRequest,
  MediaUrlNotAllowedError,
  FETCH_TIMEOUT,
  MAX_REDIRECTS,
} from '../safeMediaUrl';

describe('assertMediaUrl', () => {
  it.each([
    'https://example.com/image.jpg',
    'http://example.com:8080/a.mp4',
    'https://[2606:4700:4700::1111]/a.png',
  ])('allows %s', (url) => {
    expect(assertMediaUrl(url)).toBeInstanceOf(URL);
  });

  it.each([
    'not a url',
    '/relative/path.jpg',
    'file:///etc/passwd',
    'data:image/png;base64,AAAA',
    'http://localhost/',
    'http://LOCALHOST../',
    'http://foo.localhost/',
    'http://metadata/',
    'http://metadata.google.internal/computeMetadata/v1/',
  ])('rejects %s', async (url) => {
    expect(() => assertMediaUrl(url)).toThrow(MediaUrlNotAllowedError);
    await expect(createSafeMediaRequest(url)).rejects.toThrow(
      MediaUrlNotAllowedError
    );
  });
});

describe('default agents', () => {
  // Refused before connecting, so no request leaves the machine.
  it.each(['127.0.0.1', '169.254.169.254', '[::1]'])(
    'refuse %s without revealing the address',
    async (host) => {
      const error = await fetch(
        await createSafeMediaRequest(`http://${host}/latest/meta-data/`)
      ).catch((e) => e);
      expect(error.message).toBe(
        `request to http://${host}/latest/meta-data/ failed, reason: Media URL must not point to a non-public address`
      );
    }
  );
});

describe('createSafeMediaRequest', () => {
  let server;
  let port;
  const requestedPaths = [];

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      requestedPaths.push(req.url);
      const redirectTo = new URL(req.url, 'http://x').searchParams.get('to');
      if (redirectTo) {
        res.writeHead(302, { location: redirectTo });
        return res.end();
      }
      res.writeHead(200, { 'content-type': 'image/jpeg' });
      res.end('ok');
    });
    await new Promise((resolve) => server.listen(0, '0.0.0.0', resolve));
    port = server.address().port;
  });

  afterAll(() => new Promise((resolve) => server.close(resolve)));
  beforeEach(() => {
    requestedPaths.length = 0;
  });

  // The test server is on loopback, so treat 127.0.0.1 as public and 127.0.0.2 as private.
  const testAgents = () =>
    createSafeAgents({
      filter: (address) => address === '127.0.0.1',
      lookup: (hostname, options, callback) => {
        const address = '127.0.0.1'; // public.test
        return options.all
          ? callback(null, [{ address, family: 4 }])
          : callback(null, address, 4);
      },
    });

  it('fetches from an allowed address', async () => {
    const resp = await fetch(
      await createSafeMediaRequest(
        `http://public.test:${port}/a.jpg`,
        await testAgents()
      )
    );
    expect(await resp.text()).toBe('ok');
    expect(requestedPaths).toEqual(['/a.jpg']);
  });

  it('keeps checking addresses on redirects', async () => {
    const to = encodeURIComponent(`http://127.0.0.2:${port}/secret`);
    await expect(
      fetch(
        await createSafeMediaRequest(
          `http://public.test:${port}/r?to=${to}`,
          await testAgents()
        )
      )
    ).rejects.toThrow(/is not allowed/);
    expect(requestedPaths).toEqual([`/r?to=${to}`]);
  });

  it('sets redirect limit and timeout', async () => {
    const request = await createSafeMediaRequest('https://example.com/a.jpg');
    expect(request.follow).toBe(MAX_REDIRECTS);
    expect(request.timeout).toBe(FETCH_TIMEOUT);
  });

  it('reads as its URL in strings, as media-manager puts it in error messages', async () => {
    const request = await createSafeMediaRequest('https://example.com/a.jpg');
    expect(`${request}`).toBe('https://example.com/a.jpg');
  });

  it('keeps the agent when re-wrapped, as media-manager does', async () => {
    const request = await createSafeMediaRequest('https://example.com/a.jpg');
    // node-fetch's fetch(input) does `new Request(input)`
    expect(new Request(request).agent).toBe(request.agent);
  });
});

describe('media-manager integration', () => {
  it('media-manager uses the same node-fetch module, so it honors our Request', () => {
    // If media-manager ever bundles its own node-fetch, it would not recognize our
    // Request object. That fails closed (invalid URL), but media fetching breaks.
    const mediaManagerDir = require.resolve('@cofacts/media-manager');
    expect(require.resolve('node-fetch', { paths: [mediaManagerDir] })).toBe(
      require.resolve('node-fetch')
    );
  });
});
