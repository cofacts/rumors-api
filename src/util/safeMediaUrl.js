/**
 * Guards for URLs that users submit and the server then fetches (e.g. `mediaUrl`
 * in ListArticles and CreateMediaArticle).
 *
 * The URL is fetched by @cofacts/media-manager with node-fetch. node-fetch copies
 * `agent` and `follow` from a `Request` passed in as the URL, and hands the same
 * `agent` to every redirect it follows. So instead of a string, we give media-manager
 * a `Request` whose agent:
 *
 * - resolves the hostname itself and refuses to connect if any resolved address is
 *   not a public unicast address. The socket connects to the address that was just
 *   checked, so a DNS answer cannot change between the check and the connection
 *   (DNS rebinding).
 * - refuses to connect to a literal IP host (which skips DNS lookup) that is not public.
 *
 * Because the check happens when each connection is made, it also covers every hop
 * of a redirect, and every time media-manager fetches the URL again.
 */
import dns from 'dns';
import http from 'http';
import https from 'https';
import net from 'net';
import { Request } from 'node-fetch';

/** Max number of redirects to follow for a media URL */
export const MAX_REDIRECTS = 5;

const ALLOWED_PROTOCOLS = new Set(['http:', 'https:']);

/**
 * Hostnames rejected before any lookup. The address check below is what actually
 * protects us; this only gives a clearer error for well-known internal names.
 */
const BLOCKED_HOSTNAME_PATTERNS = [
  /^localhost$/,
  /\.localhost$/,
  /^metadata$/,
  /^metadata\.google\.internal$/,
  /\.internal$/,
  /\.local$/,
];

/**
 * Addresses that are not public unicast addresses.
 * Ref: https://www.iana.org/assignments/iana-ipv4-special-registry/
 *      https://www.iana.org/assignments/iana-ipv6-special-registry/
 */
const NON_PUBLIC_RANGES = [
  // IPv4
  ['0.0.0.0', 8, 'ipv4'], // "this" network, 0.0.0.0 connects to localhost
  ['10.0.0.0', 8, 'ipv4'], // private
  ['100.64.0.0', 10, 'ipv4'], // carrier-grade NAT
  ['127.0.0.0', 8, 'ipv4'], // loopback
  ['169.254.0.0', 16, 'ipv4'], // link-local, incl. cloud metadata 169.254.169.254
  ['172.16.0.0', 12, 'ipv4'], // private
  ['192.0.0.0', 24, 'ipv4'], // IETF protocol assignments
  ['192.0.2.0', 24, 'ipv4'], // TEST-NET-1
  ['192.88.99.0', 24, 'ipv4'], // 6to4 relay anycast
  ['192.168.0.0', 16, 'ipv4'], // private
  ['198.18.0.0', 15, 'ipv4'], // benchmarking
  ['198.51.100.0', 24, 'ipv4'], // TEST-NET-2
  ['203.0.113.0', 24, 'ipv4'], // TEST-NET-3
  ['224.0.0.0', 4, 'ipv4'], // multicast
  ['240.0.0.0', 4, 'ipv4'], // reserved, incl. broadcast 255.255.255.255

  // IPv6
  ['::', 96, 'ipv6'], // unspecified, loopback, IPv4-compatible (deprecated)
  ['::ffff:0:0', 96, 'ipv6'], // IPv4-mapped; public ones are re-checked as IPv4 below
  ['::ffff:0:0:0', 96, 'ipv6'], // IPv4-translated (SIIT)
  ['64:ff9b::', 96, 'ipv6'], // NAT64, may embed private IPv4
  ['64:ff9b:1::', 48, 'ipv6'], // local-use NAT64
  ['100::', 64, 'ipv6'], // discard-only
  ['2001::', 23, 'ipv6'], // IETF protocol assignments, incl. Teredo 2001::/32
  ['2001:db8::', 32, 'ipv6'], // documentation
  ['2002::', 16, 'ipv6'], // 6to4, may embed private IPv4
  ['fc00::', 7, 'ipv6'], // unique local
  ['fe80::', 10, 'ipv6'], // link-local
  ['fec0::', 10, 'ipv6'], // site-local (deprecated)
  ['ff00::', 8, 'ipv6'], // multicast
];

// Separate lists per family: a BlockList also matches IPv4 addresses against IPv6
// rules as IPv4-mapped addresses, so `::ffff:0:0/96` would block every IPv4 address.
const nonPublicLists = { ipv4: new net.BlockList(), ipv6: new net.BlockList() };
NON_PUBLIC_RANGES.forEach(([address, prefix, type]) =>
  nonPublicLists[type].addSubnet(address, prefix, type)
);

const IPV4_MAPPED_DOTTED = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i;
const IPV4_MAPPED_HEX = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i;

/**
 * @param {string} address
 * @returns {string} the IPv4 address if `address` is an IPv4-mapped IPv6 address
 */
function unmapIPv4(address) {
  const dotted = address.match(IPV4_MAPPED_DOTTED);
  if (dotted) return dotted[1];

  const hex = address.match(IPV4_MAPPED_HEX);
  if (hex) {
    const hi = parseInt(hex[1], 16);
    const lo = parseInt(hex[2], 16);
    return [hi >> 8, hi & 0xff, lo >> 8, lo & 0xff].join('.');
  }
  return address;
}

/**
 * @param {string} address - an IP address
 * @returns {boolean} true only if `address` is a valid public unicast IP address
 */
export function isPublicAddress(address) {
  if (typeof address !== 'string') return false;
  const unmapped = unmapIPv4(stripBrackets(address));
  const family = net.isIP(unmapped);
  if (family === 4) return !nonPublicLists.ipv4.check(unmapped, 'ipv4');
  if (family === 6) return !nonPublicLists.ipv6.check(unmapped, 'ipv6');
  return false;
}

function stripBrackets(host) {
  return host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
}

export class MediaUrlNotAllowedError extends Error {
  constructor(message) {
    super(message);
    this.name = 'MediaUrlNotAllowedError';
    this.code = 'ERR_MEDIA_URL_NOT_ALLOWED';
  }
}

/**
 * Checks what can be checked on the URL alone: syntax, protocol, hostname and
 * literal IP addresses. Hostnames are checked again with their resolved addresses
 * when connecting; see {@link createSafeAgents}.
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

  // WHATWG URL already normalizes hosts like `0x7f.1` or `2130706433` into dotted IPv4,
  // and lower-cases hostnames.
  const hostname = stripBrackets(url.hostname).replace(/\.$/, '');
  if (!hostname) {
    throw new MediaUrlNotAllowedError('Media URL must have a hostname');
  }

  if (net.isIP(hostname)) {
    if (!isPublicAddress(hostname)) {
      throw new MediaUrlNotAllowedError(
        'Media URL must not point to a non-public address'
      );
    }
  } else if (BLOCKED_HOSTNAME_PATTERNS.some((re) => re.test(hostname))) {
    throw new MediaUrlNotAllowedError(
      'Media URL must not point to an internal host'
    );
  }

  return url;
}

function blockedAddressError(hostname) {
  return new MediaUrlNotAllowedError(
    `Media URL host "${hostname}" resolves to a non-public address`
  );
}

/**
 * Returns a `lookup` function for net.connect() that only resolves to allowed addresses.
 * If any of the addresses a hostname resolves to is not allowed, the lookup fails.
 *
 * @param {object} param
 * @param {(address: string) => boolean} param.isAllowedAddress
 * @param {typeof dns.lookup} param.lookup - the underlying lookup
 */
function createSafeLookup({ isAllowedAddress, lookup }) {
  return function safeLookup(hostname, options, callback) {
    if (typeof options === 'function') {
      callback = options;
      options = {};
    } else if (typeof options === 'number') {
      options = { family: options };
    }
    options = options || {};

    lookup(hostname, { ...options, all: true }, (err, addresses) => {
      if (err) return callback(err);
      if (
        !Array.isArray(addresses) ||
        addresses.length === 0 ||
        addresses.some(({ address }) => !isAllowedAddress(address))
      ) {
        return callback(blockedAddressError(hostname));
      }

      if (options.all) return callback(null, addresses);
      return callback(null, addresses[0].address, addresses[0].family);
    });
  };
}

/**
 * Mixes the address checks into an http(s) Agent class.
 */
function withAddressCheck(BaseAgent) {
  return class SafeAgent extends BaseAgent {
    constructor({ isAllowedAddress, lookup, ...agentOptions }) {
      super({
        ...agentOptions,
        // Agent passes its options to net.connect() / tls.connect(), which uses
        // this lookup to resolve the hostname, then connects to the checked address.
        lookup: createSafeLookup({ isAllowedAddress, lookup }),
      });
      this.isAllowedAddress = isAllowedAddress;
    }

    createConnection(options, callback) {
      // net.connect() skips lookup for literal IP hosts, so check them here.
      const host = stripBrackets(
        String(options.host || options.hostname || '')
      );
      if (net.isIP(host) && !this.isAllowedAddress(host)) {
        process.nextTick(() => callback(blockedAddressError(host)));
        return undefined;
      }
      return super.createConnection(options, callback);
    }
  };
}

const SafeHttpAgent = withAddressCheck(http.Agent);
const SafeHttpsAgent = withAddressCheck(https.Agent);

/**
 * @param {object} [param]
 * @param {(address: string) => boolean} [param.isAllowedAddress] - defaults to {@link isPublicAddress}
 * @param {typeof dns.lookup} [param.lookup] - defaults to dns.lookup
 * @returns {{httpAgent: http.Agent, httpsAgent: https.Agent, agent: (parsedURL: URL) => http.Agent}}
 *   `agent` is for node-fetch's `agent` option, picking the agent for each URL / redirect hop.
 */
export function createSafeAgents({
  isAllowedAddress = isPublicAddress,
  lookup = (...args) => dns.lookup(...args),
} = {}) {
  const httpAgent = new SafeHttpAgent({ isAllowedAddress, lookup });
  const httpsAgent = new SafeHttpsAgent({ isAllowedAddress, lookup });
  return {
    httpAgent,
    httpsAgent,
    agent: (parsedURL) =>
      parsedURL.protocol === 'https:' ? httpsAgent : httpAgent,
  };
}

const defaultAgents = createSafeAgents();

/**
 * Validates `mediaUrl` and wraps it in a node-fetch `Request` that can only reach
 * public addresses, including on redirects.
 *
 * @param {string} mediaUrl
 * @param {object} [agents] - from {@link createSafeAgents}; for testing.
 * @returns {Request}
 * @throws {MediaUrlNotAllowedError}
 */
export function createSafeMediaRequest(mediaUrl, agents = defaultAgents) {
  const url = assertMediaUrl(mediaUrl);
  return new Request(url.href, {
    agent: agents.agent,
    follow: MAX_REDIRECTS,
  });
}
