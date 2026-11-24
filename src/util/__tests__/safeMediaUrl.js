import http from 'http';
import fetch from 'node-fetch';
import {
  assertMediaUrl,
  createSafeAgents,
  createSafeMediaRequest,
  isPublicAddress,
  MediaUrlNotAllowedError,
  MAX_REDIRECTS,
} from '../safeMediaUrl';

describe('isPublicAddress', () => {
  it.each([
    '8.8.8.8',
    '1.1.1.1',
    '140.112.8.116',
    '172.32.0.1', // just outside 172.16.0.0/12
    '100.128.0.1', // just outside 100.64.0.0/10
    '2606:4700:4700::1111',
    '2001:4860:4860::8888',
    '::ffff:8.8.8.8',
  ])('allows public address %s', (address) => {
    expect(isPublicAddress(address)).toBe(true);
  });

  it.each([
    '127.0.0.1',
    '127.1.2.3',
    '0.0.0.0',
    '10.0.0.1',
    '172.16.0.1',
    '172.31.255.255',
    '192.168.1.1',
    '169.254.169.254', // cloud metadata
    '169.254.0.1',
    '100.64.0.1',
    '192.0.0.1',
    '198.18.0.1',
    '224.0.0.1',
    '255.255.255.255',
    '::',
    '::1',
    '[::1]',
    'fe80::1',
    'fc00::1',
    'fd00:ec2::254', // AWS IMDS over IPv6
    'ff02::1',
    '::ffff:127.0.0.1',
    '::ffff:7f00:1', // IPv4-mapped 127.0.0.1 in hex form
    '::ffff:a9fe:a9fe', // IPv4-mapped 169.254.169.254
    '::ffff:10.0.0.1',
    '::127.0.0.1', // IPv4-compatible
    '64:ff9b::7f00:1', // NAT64 of 127.0.0.1
    '2002:7f00:1::', // 6to4 of 127.0.0.1
    '2001::1', // Teredo
    'not-an-ip',
    '',
    undefined,
  ])('rejects non-public address %s', (address) => {
    expect(isPublicAddress(address)).toBe(false);
  });
});

describe('assertMediaUrl', () => {
  it.each([
    'https://example.com/image.jpg',
    'http://example.com:8080/a.mp4',
    'https://8.8.8.8/a.png',
    'https://[2606:4700:4700::1111]/a.png',
  ])('allows %s', (url) => {
    expect(assertMediaUrl(url)).toBeInstanceOf(URL);
  });

  it.each([
    ['not a url'],
    ['/relative/path.jpg'],
    ['file:///etc/passwd'],
    ['ftp://example.com/a.jpg'],
    ['gopher://example.com/'],
    ['data:image/png;base64,AAAA'],
    ['http://127.0.0.1/'],
    ['http://127.0.0.1:9200/_cat/indices'],
    ['http://169.254.169.254/latest/meta-data/'],
    ['http://[::1]/'],
    ['http://[::ffff:127.0.0.1]/'],
    ['http://[fd00:ec2::254]/'],
    ['http://0.0.0.0/'],
    ['http://10.1.2.3/'],
    ['http://192.168.0.1/'],
    ['http://2130706433/'], // decimal 127.0.0.1
    ['http://0x7f.1/'], // hex 127.0.0.1
    ['http://0251.0376.0251.0376/'], // octal 169.254.169.254
    ['http://localhost/'],
    ['http://LOCALHOST./'],
    ['http://foo.localhost/'],
    ['http://metadata.google.internal/computeMetadata/v1/'],
    ['http://metadata/'],
    ['http://something.internal/'],
  ])('rejects %s', (url) => {
    expect(() => assertMediaUrl(url)).toThrow(MediaUrlNotAllowedError);
  });
});

describe('safe agents', () => {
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

  // Fake DNS: public.test -> 127.0.0.1 (treated as public in these tests),
  // evil.test -> 127.0.0.2 (treated as private).
  const fakeLookup = jest.fn((hostname, options, callback) => {
    const address = {
      'public.test': '127.0.0.1',
      'evil.test': '127.0.0.2',
      'mixed.test': ['127.0.0.1', '127.0.0.2'],
    }[hostname];
    if (!address) {
      const err = new Error(`getaddrinfo ENOTFOUND ${hostname}`);
      err.code = 'ENOTFOUND';
      return callback(err);
    }
    const addresses = []
      .concat(address)
      .map((a) => ({ address: a, family: 4 }));
    if (options.all) return callback(null, addresses);
    return callback(null, addresses[0].address, 4);
  });
  const testAgents = () =>
    createSafeAgents({
      isAllowedAddress: (address) => address === '127.0.0.1',
      lookup: fakeLookup,
    });

  it('blocks loopback by default, via hostname and via literal IP', async () => {
    await expect(
      fetch(`http://localhost:${port}/a.jpg`, {
        agent: createSafeAgents().agent,
      })
    ).rejects.toThrow(/non-public address/);
    await expect(
      fetch(`http://127.0.0.1:${port}/a.jpg`, {
        agent: createSafeAgents().agent,
      })
    ).rejects.toThrow(/non-public address/);
    expect(requestedPaths).toEqual([]);
  });

  it('fetches from an allowed address, connecting to the resolved address', async () => {
    const resp = await fetch(
      createSafeMediaRequest(`http://public.test:${port}/a.jpg`, testAgents())
    );
    expect(resp.status).toBe(200);
    expect(await resp.text()).toBe('ok');
    expect(requestedPaths).toEqual(['/a.jpg']);
  });

  it('blocks a hostname resolving to a disallowed address', async () => {
    await expect(
      fetch(
        createSafeMediaRequest(`http://evil.test:${port}/a.jpg`, testAgents())
      )
    ).rejects.toThrow(/evil\.test.+non-public address/);
    expect(requestedPaths).toEqual([]);
  });

  it('blocks a hostname if any of its addresses is disallowed', async () => {
    await expect(
      fetch(
        createSafeMediaRequest(`http://mixed.test:${port}/a.jpg`, testAgents())
      )
    ).rejects.toThrow(/non-public address/);
    expect(requestedPaths).toEqual([]);
  });

  it('re-checks redirects to a disallowed literal IP', async () => {
    const to = encodeURIComponent(`http://127.0.0.2:${port}/secret`);
    await expect(
      fetch(
        createSafeMediaRequest(
          `http://public.test:${port}/r?to=${to}`,
          testAgents()
        )
      )
    ).rejects.toThrow(/non-public address/);
    expect(requestedPaths).toEqual([`/r?to=${to}`]);
  });

  it('re-checks redirects to a hostname resolving to a disallowed address', async () => {
    const to = encodeURIComponent(`http://evil.test:${port}/secret`);
    await expect(
      fetch(
        createSafeMediaRequest(
          `http://public.test:${port}/r?to=${to}`,
          testAgents()
        )
      )
    ).rejects.toThrow(/non-public address/);
    expect(requestedPaths).toEqual([`/r?to=${to}`]);
  });

  it('follows redirects between allowed addresses', async () => {
    const to = encodeURIComponent(`http://public.test:${port}/b.jpg`);
    const resp = await fetch(
      createSafeMediaRequest(
        `http://public.test:${port}/r?to=${to}`,
        testAgents()
      )
    );
    expect(resp.status).toBe(200);
    expect(requestedPaths).toEqual([`/r?to=${to}`, '/b.jpg']);
  });

  it('rejects redirects to non-http protocols', async () => {
    const to = encodeURIComponent('file:///etc/passwd');
    await expect(
      fetch(
        createSafeMediaRequest(
          `http://public.test:${port}/r?to=${to}`,
          testAgents()
        )
      )
    ).rejects.toThrow();
  });

  it('limits the number of redirects', async () => {
    const request = createSafeMediaRequest(
      `http://public.test:${port}/a.jpg`,
      testAgents()
    );
    expect(request.follow).toBe(MAX_REDIRECTS);
  });

  it('keeps agent when the Request is re-wrapped, as media-manager does', async () => {
    const agents = testAgents();
    const request = createSafeMediaRequest(
      `http://evil.test:${port}/a.jpg`,
      agents
    );
    // node-fetch's fetch(input) does `new Request(input)`
    const { Request } = jest.requireActual('node-fetch');
    expect(new Request(request).agent).toBe(agents.agent);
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
