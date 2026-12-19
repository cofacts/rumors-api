import {
  jest,
  describe,
  beforeEach,
  afterEach,
  it,
  expect,
} from '@jest/globals';

type AsyncFn = (...args: unknown[]) => Promise<unknown>;
const mockCount = jest.fn<AsyncFn>();
const mockUpdateByQuery = jest.fn<AsyncFn>();
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const mockGetAllDocs = jest.fn<(...args: unknown[]) => AsyncGenerator<any>>();
const mockMediaGet = jest.fn<AsyncFn>();
const mockProbe = jest.fn<AsyncFn>();

// jest.mock factories are hoisted above the `const mock*` declarations, so they
// call the mocks through wrappers instead of referencing them directly.
jest.mock('util/client', () => ({
  __esModule: true,
  default: {
    count: (...args: unknown[]) => mockCount(...args),
    updateByQuery: (...args: unknown[]) => mockUpdateByQuery(...args),
  },
}));
jest.mock('util/getAllDocs', () => ({
  __esModule: true,
  default: (...args: unknown[]) => mockGetAllDocs(...args),
}));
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

import main, { fillArticle, buildQuery } from '../fillAttachmentMetadata';

const METADATA = { width: 540, height: 960, duration: 55300 };
const opts = { dryRun: false };
const entry = { id: 'hash1', type: 'video' };

beforeEach(() => {
  mockMediaGet.mockResolvedValue(entry);
  mockProbe.mockResolvedValue(METADATA);
  mockUpdateByQuery.mockResolvedValue({ updated: 1 });
});

afterEach(() => {
  jest.clearAllMocks();
  jest.restoreAllMocks();
});

describe('buildQuery', () => {
  it('finds media articles without attachmentMetadata', () => {
    expect(buildQuery('2026-01-01T00:00:00Z')).toEqual({
      bool: {
        filter: [
          { terms: { articleType: ['IMAGE', 'VIDEO', 'AUDIO'] } },
          { exists: { field: 'attachmentHash' } },
          { range: { createdAt: { gte: '2026-01-01T00:00:00Z' } } },
        ],
        must_not: [{ exists: { field: 'attachmentMetadata' } }],
      },
    });
  });
});

describe('fillArticle', () => {
  it('skips an article without an attachment or a media entry', async () => {
    expect((await fillArticle('a1', {}, opts)).result).toBe('no-media');
    mockMediaGet.mockResolvedValue(null);
    expect(
      (await fillArticle('a1', { attachmentHash: 'hash1' }, opts)).result
    ).toBe('no-media');
    expect(mockProbe).not.toHaveBeenCalled();
  });

  it('saves the metadata to every article with the attachment that lacks it', async () => {
    const outcome = await fillArticle('a1', { attachmentHash: 'hash1' }, opts);

    expect(outcome).toEqual({
      articleId: 'a1',
      attachmentHash: 'hash1',
      result: 'saved',
      attachmentMetadata: METADATA,
    });
    expect(mockProbe).toHaveBeenCalledWith(entry);
    expect(mockUpdateByQuery).toHaveBeenCalledWith(
      expect.objectContaining({
        index: 'articles',
        query: {
          bool: {
            filter: [{ term: { attachmentHash: 'hash1' } }],
            must_not: [{ exists: { field: 'attachmentMetadata' } }],
          },
        },
        script: expect.objectContaining({
          params: { attachmentMetadata: METADATA },
        }),
      })
    );
  });

  it('saves a probe that failed for good, so that it is not probed again', async () => {
    const failed = { error: { code: 'UNRECOGNIZED_FORMAT' } };
    mockProbe.mockResolvedValue(failed);

    const outcome = await fillArticle('a1', { attachmentHash: 'hash1' }, opts);

    expect(outcome.result).toBe('saved-error');
    expect(mockUpdateByQuery).toHaveBeenCalledWith(
      expect.objectContaining({
        script: expect.objectContaining({
          params: { attachmentMetadata: failed },
        }),
      })
    );
  });

  it('saves nothing on a temporary failure', async () => {
    mockProbe.mockRejectedValue(new Error('503 Service Unavailable'));

    await expect(
      fillArticle('a1', { attachmentHash: 'hash1' }, opts)
    ).rejects.toThrow('503');
    expect(mockUpdateByQuery).not.toHaveBeenCalled();
  });

  it('probes but saves nothing on a dry run', async () => {
    const outcome = await fillArticle(
      'a1',
      { attachmentHash: 'hash1' },
      { dryRun: true }
    );

    expect(outcome.result).toBe('would-save');
    expect(mockUpdateByQuery).not.toHaveBeenCalled();
  });
});

describe('main', () => {
  async function* docsGen(docs: object[]) {
    for (const doc of docs) yield doc;
  }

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

  it('walks articles without metadata and counts the results', async () => {
    mockCount.mockResolvedValue({ count: 4 });
    mockGetAllDocs.mockReturnValue(
      docsGen([
        { _id: 'a1', _source: { attachmentHash: 'hash1' } },
        { _id: 'a2', _source: { attachmentHash: 'hash1' } },
        { _id: 'a3', _source: { attachmentHash: 'hash2' } },
        { _id: 'a4', _source: { attachmentHash: 'hash3' } },
      ])
    );
    mockProbe
      .mockResolvedValueOnce(METADATA)
      .mockResolvedValueOnce({ error: { code: 'NO_MEDIA_TRACK' } })
      .mockRejectedValueOnce(new Error('GCS down'));

    const counts = await run();

    expect(mockGetAllDocs.mock.calls[0][1]).toEqual(buildQuery());
    expect(counts).toMatchObject({
      saved: 1,
      shared: 1,
      'saved-error': 1,
      error: 1,
    });
    // An attachment shared by two articles is probed once
    expect(mockProbe).toHaveBeenCalledTimes(3);
  });

  it('stops after too many errors in a row', async () => {
    mockCount.mockResolvedValue({ count: 5 });
    mockGetAllDocs.mockReturnValue(
      docsGen(
        ['h1', 'h2', 'h3', 'h4', 'h5'].map((h, i) => ({
          _id: `a${i}`,
          _source: { attachmentHash: h },
        }))
      )
    );
    mockProbe.mockRejectedValue(new Error('permission denied'));

    await expect(
      run({ concurrency: 1, maxConsecutiveErrors: 2 })
    ).rejects.toThrow(/stopped after 2 errors in a row.*permission denied/);
    expect(mockProbe).toHaveBeenCalledTimes(2);
  });
});
