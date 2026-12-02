/**
 * Guards for URLs that users submit and the server then fetches (e.g. `mediaUrl`
 * in ListArticles and CreateMediaArticle).
 *
 * The URL is fetched by @cofacts/media-manager with node-fetch. node-fetch copies
 * `agent` and `follow` from a `Request` passed in as the URL, and hands the same
 * `agent` to every redirect it follows. So instead of a string, we give media-manager
 * a `Request` whose agent is from request-filtering-agent, which:
 *
 * - resolves the hostname and refuses to connect if any resolved address is not a
 *   public unicast address. The socket connects to the address that was just checked,
 *   so a DNS answer cannot change between the check and the connection (DNS rebinding).
 * - refuses to connect to a literal IP host (which skips DNS lookup) that is not public.
 *
 * Because the check happens when each connection is made, it also covers every hop
 * of a redirect, and every time media-manager fetches the URL again.
 *
 * Ref: https://github.com/azu/request-filtering-agent
 */
import dns from 'dns';
import { Request } from 'node-fetch';

/** Max number of redirects to follow for a media URL */
export const MAX_REDIRECTS = 5;

/**
 * Timeout (ms) for connecting and receiving response headers of each fetch, including
 * the re-fetches in media-manager's insert(). It does not limit reading the body.
 */
export const FETCH_TIMEOUT = 30000;

const ALLOWED_PROTOCOLS = new Set(['http:', 'https:']);

/**
 * Hostnames rejected before any lookup. The agent's address check is what actually
 * protects us; this only gives a clearer error for well-known internal names.
 */
const BLOCKED_HOSTNAME_PATTERNS = [
  /^localhost$/,
  /\.localhost$/,
  /^metadata$/,
  /\.internal$/,
  /\.local$/,
];

export class MediaUrlNotAllowedError extends Error {
  constructor(message) {
    super(message);
    this.name = 'MediaUrlNotAllowedError';
    this.code = 'ERR_MEDIA_URL_NOT_ALLOWED';
  }
}

/**
 * Checks what can be checked on the URL alone: syntax, protocol and hostname.
 * IP addresses, literal or resolved, are checked when connecting; see
 * {@link createSafeAgents}.
 *
 * @param {string} mediaUrl
 * @returns {URL} the parsed URL
 * @throws {MediaUrlNotAllowedError}
 */
export function assertMediaUrl(mediaUrl) {
  let url;
  try {
    url = new URL(mediaUrl);
  } catch (e) {
    throw new MediaUrlNotAllowedError('Media URL is not a valid absolute URL');
  }

  if (!ALLOWED_PROTOCOLS.has(url.protocol)) {
    throw new MediaUrlNotAllowedError(
      'Media URL must use http or https protocol'
    );
  }

  // WHATWG URL lower-cases hostnames, and normalizes IPv4 like `0x7f.1` into dotted form.
  const hostname = url.hostname.replace(/\.+$/, '');
  if (!hostname) {
    throw new MediaUrlNotAllowedError('Media URL must have a hostname');
  }

  if (BLOCKED_HOSTNAME_PATTERNS.some((re) => re.test(hostname))) {
    throw new MediaUrlNotAllowedError(
      'Media URL must not point to an internal host'
    );
  }

  return url;
}

/**
 * Allows only public unicast addresses. `range` is computed by request-filtering-agent
 * (ipaddr.js range, where IPv6 outside of 2000::/3 is "reserved"), the same range its
 * built-in check uses.
 *
 * Unlike the built-in check, the error does not include the address or hostname, as it
 * is returned to API clients and would reveal internal DNS records.
 */
function allowOnlyPublicAddress(address, { range }) {
  if (range === 'unicast') return true;
  throw new MediaUrlNotAllowedError(
    'Media URL must not point to a non-public address'
  );
}

const DEFAULT_AGENT_OPTIONS = {
  // Leave the decision to `filter`, so that blocked connections get its generic error
  allowPrivateIPAddress: true,
  allowMetaIPAddress: true,
  filter: allowOnlyPublicAddress,
  // Same as the agent's default, but resolved through this module's `dns`, so tests
  // can mock DNS answers.
  lookup: (...args) => dns.lookup(...args),
};

/**
 * @param {object} [agentOptions] - overrides request-filtering-agent options; only for testing.
 * @returns {Promise<{httpAgent: http.Agent, httpsAgent: https.Agent, agent: (parsedURL: URL) => http.Agent}>}
 *   `agent` is for node-fetch's `agent` option, picking the agent for each URL / redirect hop.
 */
export async function createSafeAgents(agentOptions = {}) {
  // request-filtering-agent is ESM-only. Jest (run with --experimental-vm-modules)
  // cannot require() it, so it is loaded with a dynamic import.
  const { RequestFilteringHttpAgent, RequestFilteringHttpsAgent } =
    await import('request-filtering-agent');
  const options = { ...DEFAULT_AGENT_OPTIONS, ...agentOptions };
  const httpAgent = new RequestFilteringHttpAgent(options);
  const httpsAgent = new RequestFilteringHttpsAgent(options);
  return {
    httpAgent,
    httpsAgent,
    agent: (parsedURL) =>
      parsedURL.protocol === 'https:' ? httpsAgent : httpAgent,
  };
}

let defaultAgentsPromise;

/**
 * A node-fetch Request that reads as its URL in strings, as media-manager puts the
 * URL it is given into error messages.
 */
class MediaRequest extends Request {
  toString() {
    return this.url;
  }
}

/**
 * Validates `mediaUrl` and wraps it in a node-fetch `Request` that can only reach
 * public addresses, including on redirects.
 *
 * @param {string} mediaUrl
 * @param {object} [agents] - from {@link createSafeAgents}; for testing.
 * @returns {Promise<Request>}
 * @throws {MediaUrlNotAllowedError}
 */
export async function createSafeMediaRequest(mediaUrl, agents) {
  const url = assertMediaUrl(mediaUrl);
  if (!agents) {
    defaultAgentsPromise ??= createSafeAgents();
    agents = await defaultAgentsPromise;
  }
  return new MediaRequest(url.href, {
    agent: agents.agent,
    follow: MAX_REDIRECTS,
    timeout: FETCH_TIMEOUT,
  });
}
