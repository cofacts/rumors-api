import {
  jest,
  describe,
  beforeEach,
  afterEach,
  it,
  expect,
} from '@jest/globals';

const THUMBNAIL = 'jpg240h0000000000.jpeg';
const PREVIEW = 'sprite0000000000.jpeg';

type AsyncFn = (...args: unknown[]) => Promise<unknown>;
const mockMediaGet = jest.fn<AsyncFn>();
const mockCreateJob = jest.fn<AsyncFn>();
const mockListJobs = jest.fn<AsyncFn>();

// jest.mock factories are hoisted above the `const mock*` declarations, so they
// call the mocks through wrappers instead of referencing them directly.
jest.mock('util/videoVariants', () => ({
  VIDEO_VARIANTS: ['jpg240h0000000000.jpeg', 'sprite0000000000.jpeg'],
  createVideoVariantJob: (...args: unknown[]) => mockCreateJob(...args),
  getVideoVariantOutputUri: (entry: { id: string }) =>
    `gs://bucket/media/video/${entry.id}/`,
  listLatestVideoVariantJobs: (...args: unknown[]) => mockListJobs(...args),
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

import { loadFixtures, unloadFixtures } from 'util/fixtures';
import main, {
  parseArgs,
  ensureArticle,
  createPacer,
  DISCARD_FILE,
} from '../ensureVideoVariants';

const JOB = 'projects/p/locations/asia-east1/jobs/job-1';
const METADATA = { width: 540, height: 960, duration: 55300 };
const SOURCE = { attachmentHash: 'hash1', attachmentMetadata: METADATA };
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
  mockListJobs.mockResolvedValue(new Map());
});

/** The latest Transcoder job of `hash1`, as listLatestVideoVariantJobs returns it */
function latestJob(job: object) {
  return new Map([['gs://bucket/media/video/hash1/', { name: JOB, ...job }]]);
}

afterEach(() => {
  jest.clearAllMocks();
  jest.restoreAllMocks();
});

describe('ensureArticle', () => {
  it('skips an article without an attachment', async () => {
    expect(await ensureArticle('a1', {}, opts, pace)).toEqual({
      articleId: 'a1',
      result: 'no-media',
    });
  });

  it('skips an attachment without a media entry', async () => {
    mockMediaGet.mockResolvedValue(null);
    expect((await ensureArticle('a1', SOURCE, opts, pace)).result).toBe(
      'no-media'
    );
  });

  it('creates a batch job when a variant is missing', async () => {
    const entry = withVariants([THUMBNAIL]);

    const outcome = await ensureArticle('a1', SOURCE, opts, pace);

    expect(outcome).toEqual({
      articleId: 'a1',
      attachmentHash: 'hash1',
      result: 'created',
      missing: [PREVIEW],
      jobName: JOB,
    });
    expect(mockCreateJob).toHaveBeenCalledWith(entry, {
      batch: true,
      metadata: METADATA,
    });
  });

  it('skips a video without attachmentMetadata', async () => {
    withVariants([THUMBNAIL]);

    const outcome = await ensureArticle(
      'a1',
      { attachmentHash: 'hash1' },
      opts,
      pace
    );

    expect(outcome.result).toBe('no-metadata');
    expect(mockCreateJob).not.toHaveBeenCalled();
  });

  it('creates a job for a video whose probe failed for good', async () => {
    const entry = withVariants([]);
    const attachmentMetadata = {
      error: { code: 'UNRECOGNIZED_FORMAT' as const },
    };

    const outcome = await ensureArticle(
      'a1',
      { attachmentHash: 'hash1', attachmentMetadata },
      opts,
      pace
    );

    expect(outcome.result).toBe('created');
    expect(mockCreateJob).toHaveBeenCalledWith(entry, {
      batch: true,
      metadata: attachmentMetadata,
    });
  });

  it.each(['PENDING', 'RUNNING'])(
    'skips a video whose latest job is %s',
    async (state) => {
      withVariants([]);

      const outcome = await ensureArticle(
        'a1',
        SOURCE,
        opts,
        pace,
        latestJob({ state })
      );

      expect(outcome).toMatchObject({ result: 'in-progress', jobName: JOB });
      expect(mockCreateJob).not.toHaveBeenCalled();
    }
  );

  it('skips a video whose latest job FAILED, unless --retry-failed', async () => {
    withVariants([]);
    const jobs = latestJob({
      state: 'FAILED',
      error: { message: 'Input is too short' },
    });

    expect(await ensureArticle('a1', SOURCE, opts, pace, jobs)).toMatchObject({
      result: 'failed',
      jobName: JOB,
      jobError: 'Input is too short',
    });
    expect(mockCreateJob).not.toHaveBeenCalled();

    const retried = await ensureArticle(
      'a1',
      SOURCE,
      { ...opts, retryFailed: true },
      pace,
      jobs
    );
    expect(retried.result).toBe('created');
    expect(mockCreateJob).toHaveBeenCalledTimes(1);
  });

  it('reports, and does not rebuild, a variant missing after a job SUCCEEDED', async () => {
    withVariants([THUMBNAIL]);

    const outcome = await ensureArticle(
      'a1',
      SOURCE,
      opts,
      pace,
      latestJob({ state: 'SUCCEEDED' })
    );

    expect(outcome).toMatchObject({
      result: 'missing-after-success',
      missing: [PREVIEW],
      jobName: JOB,
    });
    expect(mockCreateJob).not.toHaveBeenCalled();
  });

  it('deletes discard.mp4 of a complete video', async () => {
    withVariants([THUMBNAIL, PREVIEW, DISCARD_FILE]);

    const outcome = await ensureArticle('a1', SOURCE, opts, pace);

    expect(outcome).toMatchObject({ result: 'complete', discardDeleted: true });
    expect(deleted).toEqual([`media/video/hash1/${DISCARD_FILE}`]);
    expect(mockCreateJob).not.toHaveBeenCalled();
  });

  it('leaves a complete video without discard.mp4 alone', async () => {
    withVariants([THUMBNAIL, PREVIEW]);

    const outcome = await ensureArticle('a1', SOURCE, opts, pace);

    expect(outcome).toMatchObject({
      result: 'complete',
      discardDeleted: false,
    });
    expect(deleted).toEqual([]);
  });

  it('creates and deletes nothing on a dry run', async () => {
    withVariants([DISCARD_FILE]);

    const outcome = await ensureArticle('a1', SOURCE, { dryRun: true }, pace);

    expect(outcome.result).toBe('would-create');
    expect(mockCreateJob).not.toHaveBeenCalled();
    expect(deleted).toEqual([]);

    withVariants([THUMBNAIL, PREVIEW, DISCARD_FILE]);
    await ensureArticle('a1', SOURCE, { dryRun: true }, pace);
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

    const outcome = await ensureArticle('a1', SOURCE, opts, pace);

    expect(outcome.result).toBe('created');
    expect(mockCreateJob).toHaveBeenCalledTimes(2);
  });

  it('does not retry an error that is not about the quota', async () => {
    withVariants([]);
    mockCreateJob.mockRejectedValue(new Error('4 DEADLINE_EXCEEDED: 4290ms'));

    await expect(ensureArticle('a1', SOURCE, opts, pace)).rejects.toThrow(
      'DEADLINE_EXCEEDED'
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
  const video = (attachmentHash?: string, extra = {}) => ({
    articleType: 'VIDEO',
    ...(attachmentHash ? { attachmentHash } : {}),
    attachmentMetadata: METADATA,
    status: 'NORMAL',
    createdAt: '2026-06-01T00:00:00.000Z',
    ...extra,
  });
  const PROBE_FAILED = { error: { code: 'UNRECOGNIZED_FORMAT' } };

  const fixtures = {
    '/articles/doc/ensure-new': video('ensure-new'),
    '/articles/doc/ensure-broken': video('ensure-broken', {
      attachmentMetadata: PROBE_FAILED,
    }),
    '/articles/doc/ensure-unprobed': video('ensure-unprobed', {
      attachmentMetadata: undefined,
    }),
    '/articles/doc/ensure-done': video('ensure-done'),
    '/articles/doc/ensure-shared-1': video('ensure-shared'),
    '/articles/doc/ensure-shared-2': video('ensure-shared'),
    '/articles/doc/ensure-no-hash': video(),
    '/articles/doc/ensure-old': video('ensure-old', {
      createdAt: '2025-01-01T00:00:00.000Z',
    }),
    '/articles/doc/ensure-blocked': video('ensure-blocked', {
      status: 'BLOCKED',
    }),
    '/articles/doc/ensure-image': video('ensure-image', {
      articleType: 'IMAGE',
    }),
  };

  /** Every attachment lacks both variants, unless it is listed here */
  const COMPLETE = ['ensure-done', 'ensure-shared'];

  const entryOf = (hash: string) => ({
    id: hash,
    type: 'video',
    variants: COMPLETE.includes(hash)
      ? ['original', THUMBNAIL, PREVIEW]
      : ['original'],
    getFile: (v = 'original') => mockGcsFile(`media/video/${hash}/${v}`),
  });

  /** The attachment hashes looked up on GCS */
  const lookedUp = () => mockMediaGet.mock.calls.map(([hash]) => hash).sort();

  /** The attachment hashes that got a job, with the metadata used to size it */
  const jobs = () =>
    Object.fromEntries(
      mockCreateJob.mock.calls.map(([entry, options]) => [
        (entry as { id: string }).id,
        (options as { metadata: unknown }).metadata,
      ])
    );

  beforeEach(async () => {
    await loadFixtures(fixtures);
    mockMediaGet.mockImplementation(async (hash) => entryOf(hash as string));
    jest.spyOn(console, 'info').mockImplementation(() => undefined);
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => unloadFixtures(fixtures));

  const run = (extra = {}) =>
    main({
      concurrency: 2,
      jobsPerMinute: 6000,
      maxConsecutiveErrors: 10,
      dryRun: false,
      ...extra,
    });

  it('walks NORMAL VIDEO articles and counts the results', async () => {
    const counts = await run();

    // BLOCKED and non-VIDEO articles are not walked, and a shared attachment
    // is checked once
    expect(lookedUp()).toEqual([
      'ensure-broken',
      'ensure-done',
      'ensure-new',
      'ensure-old',
      'ensure-shared',
      'ensure-unprobed',
    ]);
    expect(jobs()).toEqual({
      'ensure-new': METADATA,
      'ensure-broken': PROBE_FAILED,
      'ensure-old': METADATA,
    });
    expect(counts).toMatchObject({
      created: 3,
      'no-metadata': 1,
      complete: 2,
      shared: 1,
      'no-media': 1,
      error: 0,
    });
  });

  it('walks only articles created since --from', async () => {
    await run({ from: '2026-01-01T00:00:00Z' });

    expect(lookedUp()).not.toContain('ensure-old');
    expect(lookedUp()).toContain('ensure-new');
  });

  it('reads the jobs Transcoder keeps once, and skips a video whose job is running', async () => {
    mockListJobs.mockResolvedValue(
      new Map([
        [
          'gs://bucket/media/video/ensure-new/',
          { name: JOB, state: 'RUNNING' },
        ],
      ])
    );

    const counts = await run();

    expect(mockListJobs).toHaveBeenCalledTimes(1);
    expect(counts['in-progress']).toBe(1);
    expect(jobs()).not.toHaveProperty('ensure-new');
  });

  it('logs each job it creates', async () => {
    await run();

    expect(console.info).toHaveBeenCalledWith(
      expect.stringContaining(`created ensure-new (${THUMBNAIL}, ${PREVIEW})`)
    );
  });

  it('stops at the limit', async () => {
    const counts = await run({ limit: 1 });

    expect(Object.values(counts).reduce((sum, n) => sum + n, 0)).toBe(1);
  });

  it('creates at most --max-jobs jobs, also when articles run at once', async () => {
    const counts = await run({ concurrency: 5, maxJobs: 2 });

    expect(mockCreateJob).toHaveBeenCalledTimes(2);
    expect(counts.created).toBe(2);
  });

  it('continues with the next videos when --max-jobs is repeated', async () => {
    const created = new Map();
    mockCreateJob.mockImplementation(async (entry) => {
      const { id } = entry as { id: string };
      created.set(`gs://bucket/media/video/${id}/`, {
        name: JOB,
        state: 'PENDING',
      });
      return { name: JOB, state: 'PENDING' };
    });
    mockListJobs.mockImplementation(async () => new Map(created));

    await run({ maxJobs: 1 });
    await run({ maxJobs: 1 });

    expect(created.size).toBe(2);
  });

  it('counts a job whose creation failed towards --max-jobs', async () => {
    mockCreateJob.mockRejectedValue(new Error('4 DEADLINE_EXCEEDED'));

    const counts = await run({ maxJobs: 1 });

    expect(mockCreateJob).toHaveBeenCalledTimes(1);
    expect(counts.error).toBe(1);
  });

  it('applies --max-jobs to a dry run', async () => {
    const counts = await run({ maxJobs: 1, dryRun: true });

    expect(counts['would-create']).toBe(1);
    expect(mockCreateJob).not.toHaveBeenCalled();
  });

  it('stops after too many errors in a row', async () => {
    mockMediaGet.mockRejectedValue(new Error('403 Forbidden'));

    await expect(
      run({ concurrency: 1, maxConsecutiveErrors: 2 })
    ).rejects.toThrow(/2 errors in a row.*403 Forbidden/);

    // Stops before looking up all 6 attachments
    expect(mockMediaGet.mock.calls.length).toBeLessThan(6);
  });

  it('does not stop when an error is followed by a success', async () => {
    mockMediaGet.mockRejectedValueOnce(new Error('GCS down'));

    const counts = await run({ concurrency: 1, maxConsecutiveErrors: 2 });

    expect(counts.error).toBe(1);
    expect(Object.values(counts).reduce((sum, n) => sum + n, 0)).toBe(8);
  });
});

describe('parseArgs', () => {
  it.each([
    [['--max-job', '50']],
    [['--max-jobs']],
    [['--max-jobs', '--dry-run']],
    [['--max-jobs', 'abc']],
    [['--max-jobs', '0']],
    [['--limit', '-5']],
    [['--from']],
    [['--dryrun']],
    [['--dry-run=yes']],
    [['--dry-run=True']],
    [['--dry-run=']],
    [['--dryRun=1']],
    [['--retry-failed=yes']],
    [['--from', '']],
    [['--from=']],
    [['--', '--dry-run', '--max-jobs', '50']],
  ])('exits with an error on %j', (args) => {
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const exit = jest.spyOn(process, 'exit').mockImplementation(((
      code: number
    ) => {
      throw new Error(`exit ${code}`);
    }) as unknown as typeof process.exit);

    expect(() => parseArgs(args)).toThrow('exit 1');
    expect(exit).toHaveBeenCalledWith(1);
  });

  it('reads the options', () => {
    expect(parseArgs(['--max-jobs', '50', '--dry-run'])).toMatchObject({
      'max-jobs': 50,
      'dry-run': true,
      'jobs-per-minute': 90,
    });
  });

  it.each([
    [['--dry-run'], true],
    [['--dry-run=true'], true],
    [['--dry-run=false'], false],
    [['--no-dry-run'], false],
    [['--from=2026-01-01T00:00:00Z'], false],
  ])('reads %j as dry-run %s', (args, dryRun) => {
    expect(parseArgs(args)['dry-run']).toBe(dryRun);
  });
});
