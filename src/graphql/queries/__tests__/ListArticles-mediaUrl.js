// Tests ListArticles' filter.mediaUrl with the real util/mediaManager, so that the URL
// goes through the same checks it does in production. Only the parts of
// @cofacts/media-manager that would reach GCS are stubbed.
import dns from 'dns';
import http from 'http';
import { MediaManager } from '@cofacts/media-manager';
import { Request } from 'node-fetch';
import gql from 'util/GraphQL';

const LIST_ARTICLES = (mediaUrl) =>
  gql`
    query ($mediaUrl: String!) {
      ListArticles(filter: { mediaUrl: $mediaUrl }) {
        edges {
          node {
            id
          }
        }
      }
    }
  `({ mediaUrl });

describe('ListArticles filter.mediaUrl', () => {
  let server;
  let port;
  const requestedPaths = [];
  let querySpy;

  beforeAll(async () => {
    // Stands in for an internal service that must not be reachable via mediaUrl
    server = http.createServer((req, res) => {
      requestedPaths.push(req.url);
      res.writeHead(200, { 'content-type': 'image/jpeg' });
      res.end('secret');
    });
    await new Promise((resolve) => server.listen(0, '0.0.0.0', resolve));
    port = server.address().port;
  });

  afterAll(() => new Promise((resolve) => server.close(resolve)));

  beforeEach(() => {
    requestedPaths.length = 0;
    // Calls through to the real MediaManager.query(), which fetches the URL
    querySpy = jest.spyOn(MediaManager.prototype, 'query');
  });
  afterEach(() => querySpy.mockRestore());

  it.each([
    'http://metadata.google.internal/computeMetadata/v1/',
    'http://localhost:9200/_cat/indices',
    'http://localhost..:9200/_cat/indices',
    'file:///etc/passwd',
  ])('rejects %s without fetching it', async (mediaUrl) => {
    const { data, errors } = await LIST_ARTICLES(mediaUrl);
    expect(data.ListArticles).toBeNull();
    expect(errors[0].message).toMatch(/^Media URL/);
    expect(querySpy).not.toHaveBeenCalled();
  });

  it('refuses to connect to non-public literal IPs', async () => {
    for (const mediaUrl of [
      `http://127.0.0.1:${port}/a.jpg`,
      `http://[::1]:${port}/a.jpg`,
      'http://169.254.169.254/latest/meta-data/iam/security-credentials/',
      'http://10.0.0.1/',
    ]) {
      const { data, errors } = await LIST_ARTICLES(mediaUrl);
      expect(data.ListArticles).toBeNull();
      // Must not reveal the address
      expect(errors[0].message).toMatch(/non-public address$/);
    }
    expect(requestedPaths).toEqual([]);
  });

  it('rejects hostnames resolving to a private address without connecting', async () => {
    const { errors } = await LIST_ARTICLES(`http://localhost:${port}/a.jpg`);
    expect(errors[0].message).toMatch(/internal host/);

    // A hostname that is not blocked by name, but its DNS record points to loopback
    // (or changes to loopback after a check, i.e. DNS rebinding).
    // The fetch inside media-manager must be refused when connecting.
    const lookupSpy = jest
      .spyOn(dns, 'lookup')
      .mockImplementation((hostname, options, callback) =>
        options.all
          ? callback(null, [{ address: '127.0.0.1', family: 4 }])
          : callback(null, '127.0.0.1', 4)
      );
    try {
      const { errors: errors2 } = await LIST_ARTICLES(
        `http://rebind.example.com:${port}/a.jpg`
      );
      // Must not reveal what the internal hostname resolves to
      expect(errors2[0].message).toMatch(/non-public address$/);
      expect(errors2[0].message).not.toMatch('127.0.0.1');
      expect(querySpy).toHaveBeenCalledTimes(1);
      expect(lookupSpy).toHaveBeenCalledWith(
        'rebind.example.com',
        expect.anything(),
        expect.any(Function)
      );
    } finally {
      lookupSpy.mockRestore();
    }

    expect(requestedPaths).toEqual([]);
  });

  it('still searches with a public URL', async () => {
    querySpy.mockResolvedValueOnce({
      queryInfo: { type: 'image', id: 'image.not-exist.not-exist' },
      hits: [],
    });

    const { data, errors } = await LIST_ARTICLES(
      'https://example.com/input_image.jpeg'
    );
    expect(errors).toBeUndefined();
    expect(data.ListArticles.edges).toEqual([]);

    // media-manager receives a Request bound to the safe agent, rather than the string
    const [{ url }] = querySpy.mock.calls[0];
    expect(url).toBeInstanceOf(Request);
    expect(url.url).toBe('https://example.com/input_image.jpeg');
    expect(typeof url.agent).toBe('function');
  });
});
