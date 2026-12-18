import {
  jest,
  describe,
  beforeEach,
  afterEach,
  it,
  expect,
} from '@jest/globals';

const THUMBNAIL = 'jpg240h0000000000.jpeg';
const PREVIEW = 'sprite240h0000000000.jpeg';

type AsyncFn = (...args: unknown[]) => Promise<unknown>;
const mockCount = jest.fn<AsyncFn>();
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const mockGetAllDocs = jest.fn<(...args: unknown[]) => AsyncGenerator<any>>();
const mockMediaGet = jest.fn<AsyncFn>();
const mockCreateJob = jest.fn<AsyncFn>();

// jest.mock factories are hoisted above the `const mock*` declarations, so they
// call the mocks through wrappers instead of referencing them directly.
jest.mock('util/client', () => ({
  __esModule: true,
  default: { count: (...args: unknown[]) => mockCount(...args) },
}));
jest.mock('util/getAllDocs', () => ({
  __esModule: true,
  default: (...args: unknown[]) => mockGetAllDocs(...args),
}));
jest.mock('util/videoVariants', () => ({
  VIDEO_VARIANTS: ['jpg240h0000000000.jpeg', 'sprite240h0000000000.jpeg'],
  createVideoVariantJob: (...args: unknown[]) => mockCreateJob(...args),
}));

const deleted: string[] = [];

function mockGcsFile(name: string) {
  return {
    name,
    delete: async () => {
      deleted.push(name);
    },
  };
}

jest.mock('util/mediaManager', () => ({
  __esModule: true,
  default: {
    get: (...args: unknown[]) => mockMediaGet(...args),
  },
}));

jest.mock('cli-progress', () => ({
  SingleBar: jest.fn().mockImplementation(() => ({
    start: jest.fn(),
    update: jest.fn(),
    stop: jest.fn(),
  })),
}));

import main, {
  ensureArticle,
  createPacer,
  DISCARD_FILE,
} from '../ensureVideoVariants';

const JOB = 'projects/p/locations/asia-east1/jobs/job-1';
const opts = { dryRun: false };
const pace = () => Promise.resolve();

/** Makes `hash1` have the given variants on GCS, and returns its media entry */
function withVariants(variants: string[]) {
  const entry = {
    id: 'hash1',
    type: 'video',
    variants: ['original', ...variants],
    getFile: (v = 'original') => mockGcsFile(`media/video/hash1/${v}`),
  };
  mockMediaGet.mockResolvedValue(entry);
  return entry;
}

beforeEach(() => {
  deleted.length = 0;
  mockCreateJob.mockResolvedValue({ name: JOB, state: 'PENDING' });
});

afterEach(() => {
  jest.clearAllMocks();
  jest.restoreAllMocks();
});

describe('ensureArticle', () => {
  it('skips an article without an attachment', async () => {
    expect(await ensureArticle('a1', undefined, opts, pace)).toEqual({
      articleId: 'a1',
      result: 'no-media',
    });
  });

  it('skips an attachment without a media entry', async () => {
    mockMediaGet.mockResolvedValue(null);
    expect((await ensureArticle('a1', 'hash1', opts, pace)).result).toBe(
      'no-media'
    );
  });

  it('creates a batch job when a variant is missing', async () => {
    const entry = withVariants([THUMBNAIL]);

    const outcome = await ensureArticle('a1', 'hash1', opts, pace);

    expect(outcome).toEqual({
      articleId: 'a1',
      attachmentHash: 'hash1',
      result: 'created',
      missing: [PREVIEW],
      jobName: JOB,
    });
    expect(mockCreateJob).toHaveBeenCalledWith(entry, { batch: true });
  });

  it('deletes discard.mp4 of a complete video', async () => {
    withVariants([THUMBNAIL, PREVIEW, DISCARD_FILE]);

    const outcome = await ensureArticle('a1', 'hash1', opts, pace);

    expect(outcome).toMatchObject({ result: 'complete', discardDeleted: true });
    expect(deleted).toEqual([`media/video/hash1/${DISCARD_FILE}`]);
    expect(mockCreateJob).not.toHaveBeenCalled();
  });

  it('leaves a complete video without discard.mp4 alone', async () => {
    withVariants([THUMBNAIL, PREVIEW]);

    const outcome = await ensureArticle('a1', 'hash1', opts, pace);

    expect(outcome).toMatchObject({
      result: 'complete',
      discardDeleted: false,
    });
    expect(deleted).toEqual([]);
  });

  it('creates and deletes nothing on a dry run', async () => {
    withVariants([DISCARD_FILE]);

    const outcome = await ensureArticle('a1', 'hash1', { dryRun: true }, pace);

    expect(outcome.result).toBe('would-create');
    expect(mockCreateJob).not.toHaveBeenCalled();
    expect(deleted).toEqual([]);

    withVariants([THUMBNAIL, PREVIEW, DISCARD_FILE]);
    await ensureArticle('a1', 'hash1', { dryRun: true }, pace);
    expect(deleted).toEqual([]);
  });

  it('retries creating a job on RESOURCE_EXHAUSTED', async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    jest.spyOn(global, 'setTimeout').mockImplementation(((fn: () => void) => {
      fn();
      return 0;
    }) as unknown as typeof setTimeout);
    withVariants([]);
    mockCreateJob
      .mockRejectedValueOnce(new Error('8 RESOURCE_EXHAUSTED: quota'))
      .mockResolvedValueOnce({ name: JOB, state: 'PENDING' });

    const outcome = await ensureArticle('a1', 'hash1', opts, pace);

    expect(outcome.result).toBe('created');
    expect(mockCreateJob).toHaveBeenCalledTimes(2);
  });

  it('does not retry an error that is not about the quota', async () => {
    withVariants([]);
    mockCreateJob.mockRejectedValue(new Error('7 PERMISSION_DENIED'));

    await expect(ensureArticle('a1', 'hash1', opts, pace)).rejects.toThrow(
      'PERMISSION_DENIED'
    );
    expect(mockCreateJob).toHaveBeenCalledTimes(1);
  });
});

describe('createPacer', () => {
  it('spaces calls out by a minute divided by the rate', async () => {
    let now = 1000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    const waits: number[] = [];
    jest.spyOn(global, 'setTimeout').mockImplementation(((
      fn: () => void,
      ms: number
    ) => {
      waits.push(ms);
      now += ms;
      fn();
      return 0;
    }) as unknown as typeof setTimeout);

    const pace = createPacer(60);
    await pace();
    await pace();
    await pace();

    expect(waits).toEqual([1000, 1000]);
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
      jobsPerMinute: 6000,
      maxConsecutiveErrors: 10,
      dryRun: false,
      ...extra,
    });

  it('walks NORMAL VIDEO articles and counts the results', async () => {
    mockCount.mockResolvedValue({ count: 3 });
    mockGetAllDocs.mockReturnValue(
      docsGen([
        { _id: 'a1', _source: { attachmentHash: 'hash1' } },
        { _id: 'a2', _source: {} },
        { _id: 'a3', _source: { attachmentHash: 'hash2' } },
        { _id: 'a4', _source: { attachmentHash: 'hash2' } },
      ])
    );
    withVariants([THUMBNAIL, PREVIEW]);
    mockMediaGet.mockRejectedValueOnce(new Error('GCS down'));

    const counts = await run({ from: '2026-01-01T00:00:00Z' });

    const query = {
      bool: {
        filter: [
          { term: { articleType: 'VIDEO' } },
          { term: { status: 'NORMAL' } },
          { range: { createdAt: { gte: '2026-01-01T00:00:00Z' } } },
        ],
      },
    };
    expect(mockCount).toHaveBeenCalledWith({ index: 'articles', query });
    expect(mockGetAllDocs.mock.calls[0][1]).toEqual(query);
    expect(counts).toMatchObject({
      error: 1,
      'no-media': 1,
      complete: 1,
      shared: 1,
    });
    // An attachment shared by two articles is checked once
    expect(mockMediaGet).toHaveBeenCalledTimes(2);
  });

  it('logs each job it creates', async () => {
    mockCount.mockResolvedValue({ count: 1 });
    mockGetAllDocs.mockReturnValue(
      docsGen([{ _id: 'a1', _source: { attachmentHash: 'hash1' } }])
    );
    withVariants([THUMBNAIL]);

    const counts = await run();

    expect(counts.created).toBe(1);
    expect(console.info).toHaveBeenCalledWith(
      expect.stringContaining(`created a1 (${PREVIEW})`)
    );
  });

  it('stops at the limit', async () => {
    mockCount.mockResolvedValue({ count: 3 });
    mockGetAllDocs.mockReturnValue(
      docsGen([
        { _id: 'a1', _source: {} },
        { _id: 'a2', _source: {} },
      ])
    );

    const counts = await run({ limit: 1 });

    expect(counts['no-media']).toBe(1);
  });

  it('stops after too many errors in a row', async () => {
    mockCount.mockResolvedValue({ count: 5 });
    mockGetAllDocs.mockReturnValue(
      docsGen(
        ['h1', 'h2', 'h3', 'h4', 'h5'].map((h, i) => ({
          _id: `a${i + 1}`,
          _source: { attachmentHash: h },
        }))
      )
    );
    mockMediaGet.mockRejectedValue(new Error('403 Forbidden'));

    await expect(
      run({ concurrency: 1, maxConsecutiveErrors: 2 })
    ).rejects.toThrow(/2 errors in a row.*403 Forbidden/);

    expect(mockMediaGet).toHaveBeenCalledTimes(2);
  });

  it('does not stop when an error is followed by a success', async () => {
    mockCount.mockResolvedValue({ count: 3 });
    mockGetAllDocs.mockReturnValue(
      docsGen([
        { _id: 'a1', _source: { attachmentHash: 'h1' } },
        { _id: 'a2', _source: { attachmentHash: 'h2' } },
        { _id: 'a3', _source: { attachmentHash: 'h3' } },
      ])
    );
    withVariants([THUMBNAIL, PREVIEW]);
    mockMediaGet.mockRejectedValueOnce(new Error('GCS down'));

    const counts = await run({ concurrency: 1, maxConsecutiveErrors: 2 });

    expect(counts).toMatchObject({ error: 1, complete: 2 });
  });
});
