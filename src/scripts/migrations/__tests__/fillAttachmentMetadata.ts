import {
  jest,
  describe,
  beforeEach,
  afterEach,
  it,
  expect,
} from '@jest/globals';

type AsyncFn = (...args: unknown[]) => Promise<unknown>;
const mockMediaGet = jest.fn<AsyncFn>();
const mockProbe = jest.fn<AsyncFn>();

// jest.mock factories are hoisted above the `const mock*` declarations, so they
// call the mocks through wrappers instead of referencing them directly.
jest.mock('util/mediaManager', () => ({
  __esModule: true,
  default: { get: (...args: unknown[]) => mockMediaGet(...args) },
}));
jest.mock('util/mediaMetadata', () => ({
  probeAttachmentMetadata: (...args: unknown[]) => mockProbe(...args),
}));
jest.mock('cli-progress', () => ({
  SingleBar: jest.fn().mockImplementation(() => ({
    start: jest.fn(),
    update: jest.fn(),
    stop: jest.fn(),
  })),
}));

import client from 'util/client';
import { loadFixtures, unloadFixtures } from 'util/fixtures';
import main, { fillArticle, parseArgs } from '../fillAttachmentMetadata';

const METADATA = { width: 540, height: 960, duration: 55300 };
const STORED = { width: 100, height: 200 };
const FAILED = { error: { code: 'UNRECOGNIZED_FORMAT' } };
const opts = { dryRun: false };

const media = (articleType: string, attachmentHash: string, extra = {}) => ({
  articleType,
  attachmentHash,
  status: 'NORMAL',
  createdAt: '2026-06-01T00:00:00.000Z',
  ...extra,
});

const fixtures = {
  '/articles/doc/fill-video': media('VIDEO', 'fill-hash-video'),
  '/articles/doc/fill-video-same-file': media('VIDEO', 'fill-hash-video'),
  '/articles/doc/fill-video-already-probed': media('VIDEO', 'fill-hash-video', {
    attachmentMetadata: STORED,
  }),
  '/articles/doc/fill-audio': media('AUDIO', 'fill-hash-audio'),
  '/articles/doc/fill-blocked': media('IMAGE', 'fill-hash-blocked', {
    status: 'BLOCKED',
  }),
  '/articles/doc/fill-old': media('IMAGE', 'fill-hash-old', {
    createdAt: '2025-01-01T00:00:00.000Z',
  }),
  '/articles/doc/fill-probed': media('IMAGE', 'fill-hash-probed', {
    attachmentMetadata: STORED,
  }),
  '/articles/doc/fill-failed-for-good': media('VIDEO', 'fill-hash-broken', {
    attachmentMetadata: FAILED,
  }),
  '/articles/doc/fill-text': {
    articleType: 'TEXT',
    text: 'not a media article',
    status: 'NORMAL',
    createdAt: '2026-06-01T00:00:00.000Z',
  },
};

async function storedMetadata(id: string) {
  const { _source } = await client.get<{ attachmentMetadata?: unknown }>({
    index: 'articles',
    id,
  });
  return _source?.attachmentMetadata;
}

/** The attachment hashes that were probed */
const probed = () =>
  mockProbe.mock.calls.map(([entry]) => (entry as { id: string }).id).sort();

beforeEach(async () => {
  await loadFixtures(fixtures);
  mockMediaGet.mockImplementation(async (hash) => ({
    id: hash,
    type: 'video',
  }));
  mockProbe.mockResolvedValue(METADATA);
});

afterEach(async () => {
  jest.clearAllMocks();
  jest.restoreAllMocks();
  await unloadFixtures(fixtures);
});

describe('fillArticle', () => {
  const source = { attachmentHash: 'fill-hash-video' };

  it('skips an article without an attachment or a media entry', async () => {
    expect((await fillArticle('a1', {}, opts)).result).toBe('no-media');
    mockMediaGet.mockResolvedValue(null);
    expect((await fillArticle('fill-video', source, opts)).result).toBe(
      'no-media'
    );
    expect(mockProbe).not.toHaveBeenCalled();
  });

  it('saves the metadata to every article with the attachment that lacks it', async () => {
    const outcome = await fillArticle('fill-video', source, opts);

    expect(outcome).toEqual({
      articleId: 'fill-video',
      attachmentHash: 'fill-hash-video',
      result: 'saved',
      attachmentMetadata: METADATA,
    });
    expect(await storedMetadata('fill-video')).toEqual(METADATA);
    expect(await storedMetadata('fill-video-same-file')).toEqual(METADATA);
    expect(await storedMetadata('fill-video-already-probed')).toEqual(STORED);
    expect(await storedMetadata('fill-audio')).toBeUndefined();
  });

  it('saves nothing on a temporary failure', async () => {
    mockProbe.mockRejectedValue(new Error('503 Service Unavailable'));

    await expect(fillArticle('fill-video', source, opts)).rejects.toThrow(
      '503'
    );
    expect(await storedMetadata('fill-video')).toBeUndefined();
  });

  it('probes but saves nothing on a dry run', async () => {
    const outcome = await fillArticle('fill-video', source, { dryRun: true });

    expect(outcome.result).toBe('would-save');
    expect(await storedMetadata('fill-video')).toBeUndefined();
  });
});

describe('main', () => {
  beforeEach(() => {
    jest.spyOn(console, 'info').mockImplementation(() => undefined);
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  const run = (extra = {}) =>
    main({
      concurrency: 2,
      maxConsecutiveErrors: 10,
      dryRun: false,
      ...extra,
    });

  it('probes each attachment of the media articles without metadata once', async () => {
    mockProbe.mockImplementation(async (entry) =>
      (entry as { id: string }).id === 'fill-hash-audio' ? FAILED : METADATA
    );

    const counts = await run();

    // Articles that have metadata, a stored error or no attachment are not walked
    expect(probed()).toEqual([
      'fill-hash-audio',
      'fill-hash-blocked',
      'fill-hash-old',
      'fill-hash-video',
    ]);
    expect(counts).toMatchObject({
      saved: 3,
      shared: 1,
      'saved-error': 1,
      error: 0,
    });
    expect(await storedMetadata('fill-audio')).toEqual(FAILED);
    expect(await storedMetadata('fill-blocked')).toEqual(METADATA);
    expect(await storedMetadata('fill-video-same-file')).toEqual(METADATA);
    expect(await storedMetadata('fill-probed')).toEqual(STORED);
    expect(await storedMetadata('fill-failed-for-good')).toEqual(FAILED);
    expect(await storedMetadata('fill-text')).toBeUndefined();
  });

  it('retries only the temporary failures on a rerun', async () => {
    mockProbe.mockImplementation(async (entry) => {
      const { id } = entry as { id: string };
      if (id === 'fill-hash-old') throw new Error('GCS down');
      return id === 'fill-hash-audio' ? FAILED : METADATA;
    });
    expect((await run()).error).toBe(1);
    // updateByQuery does not refresh, so make the first run visible to the next
    await client.indices.refresh({ index: 'articles' });

    mockProbe.mockReset();
    mockProbe.mockResolvedValue(METADATA);
    const counts = await run();

    expect(probed()).toEqual(['fill-hash-old']);
    expect(counts.saved).toBe(1);
    expect(await storedMetadata('fill-old')).toEqual(METADATA);
  });

  it('walks only articles created since --from', async () => {
    await run({ from: '2026-01-01T00:00:00Z' });

    expect(probed()).not.toContain('fill-hash-old');
    expect(await storedMetadata('fill-old')).toBeUndefined();
  });

  it('stops after too many errors in a row', async () => {
    mockProbe.mockRejectedValue(new Error('permission denied'));

    await expect(
      run({ concurrency: 1, maxConsecutiveErrors: 2 })
    ).rejects.toThrow(/stopped after 2 errors in a row.*permission denied/);
    // Stops before probing all 4 attachments
    expect(mockProbe.mock.calls.length).toBeLessThan(4);
  });
});

describe('parseArgs', () => {
  it.each([
    [['--dryrun']],
    [['--dry-run=yes']],
    [['--limit']],
    [['--limit', 'abc']],
    [['--from', '']],
    [['--', '--dry-run']],
  ])('exits with an error on %j', (args) => {
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    jest.spyOn(process, 'exit').mockImplementation(((code: number) => {
      throw new Error(`exit ${code}`);
    }) as unknown as typeof process.exit);

    expect(() => parseArgs(args)).toThrow('exit 1');
  });

  it('reads the options', () => {
    expect(parseArgs(['--limit', '50', '--dry-run'])).toMatchObject({
      limit: 50,
      'dry-run': true,
    });
  });
});
