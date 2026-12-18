import {
  jest,
  describe,
  beforeEach,
  afterEach,
  it,
  expect,
} from '@jest/globals';
import fs from 'fs';
import os from 'os';
import path from 'path';

const THUMBNAIL = 'jpg240h0000000000.jpeg';
const PREVIEW = 'sprite240h0000000000.jpeg';

type AsyncFn = (...args: unknown[]) => Promise<unknown>;
const mockCount = jest.fn<AsyncFn>();
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const mockGetAllDocs = jest.fn<(...args: unknown[]) => AsyncGenerator<any>>();
const mockMediaGet = jest.fn<AsyncFn>();
const mockCreateJob = jest.fn<AsyncFn>();
const mockGetJob = jest.fn<AsyncFn>();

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
  getVideoVariantJob: (...args: unknown[]) => mockGetJob(...args),
}));

/** Stands in for the GCS bucket: file name to content */
let files: Map<string, string>;
const deleted: string[] = [];

function mockGcsFile(name: string) {
  return {
    name,
    bucket: { file: (n: string) => mockGcsFile(n) },
    exists: async () => [files.has(name)],
    download: async () => [Buffer.from(files.get(name) ?? '')],
    save: async (content: string) => {
      files.set(name, content);
    },
    delete: async () => {
      deleted.push(name);
      files.delete(name);
    },
  };
}

jest.mock('util/mediaManager', () => ({
  __esModule: true,
  default: {
    get: (...args: unknown[]) => mockMediaGet(...args),
    getFile: (id: string, variant = 'original') =>
      mockGcsFile(`media/video/${id}/${variant}`),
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
  getJobRecordFile,
  DISCARD_FILE,
} from '../ensureVideoVariants';

const RECORD = 'media/variant-jobs/video/hash1.json';
const JOB = 'projects/p/locations/asia-east1/jobs/job-1';
const opts = { retryFailed: false, dryRun: false };
const pace = () => Promise.resolve();

/** Puts the given variants of `hash1` on GCS, and returns its media entry */
function withVariants(variants: string[]) {
  const entry = {
    id: 'hash1',
    type: 'video',
    variants: ['original', ...variants],
    getFile: (v = 'original') => mockGcsFile(`media/video/hash1/${v}`),
  };
  entry.variants.forEach((v) => files.set(`media/video/hash1/${v}`, ''));
  mockMediaGet.mockResolvedValue(entry);
  return entry;
}

function withRecord(state: string, extra = {}) {
  files.set(
    RECORD,
    JSON.stringify({ name: JOB, createdAt: '2026-12-15', state, ...extra })
  );
}

const savedRecord = () => JSON.parse(files.get(RECORD) as string);

beforeEach(() => {
  files = new Map();
  deleted.length = 0;
  mockCreateJob.mockResolvedValue({ name: JOB, state: 'PENDING' });
});

afterEach(() => {
  jest.clearAllMocks();
  jest.restoreAllMocks();
});

describe('getJobRecordFile', () => {
  it('keeps the record next to the media folders, not inside the entry', () => {
    expect(getJobRecordFile('hash1').name).toBe(RECORD);
  });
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

  it('creates a batch job and saves its record when a variant is missing', async () => {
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
    expect(savedRecord()).toMatchObject({ name: JOB, state: 'PENDING' });
  });

  it('deletes discard.mp4 of a complete video', async () => {
    withVariants([THUMBNAIL, PREVIEW, DISCARD_FILE]);

    const outcome = await ensureArticle('a1', 'hash1', opts, pace);

    expect(outcome).toMatchObject({ result: 'complete', discardDeleted: true });
    expect(deleted).toEqual([`media/video/hash1/${DISCARD_FILE}`]);
    expect(mockCreateJob).not.toHaveBeenCalled();
  });

  it('skips a job that is still running', async () => {
    withVariants([]);
    withRecord('RUNNING');
    mockGetJob.mockResolvedValue({ name: JOB, state: 'RUNNING' });

    const outcome = await ensureArticle('a1', 'hash1', opts, pace);

    expect(outcome).toMatchObject({ result: 'running', jobName: JOB });
    expect(mockMediaGet).not.toHaveBeenCalled();
    expect(mockCreateJob).not.toHaveBeenCalled();
  });

  it('saves the new state of a job that has succeeded', async () => {
    withVariants([THUMBNAIL, PREVIEW, DISCARD_FILE]);
    withRecord('PENDING');
    mockGetJob.mockResolvedValue({ name: JOB, state: 'SUCCEEDED' });

    const outcome = await ensureArticle('a1', 'hash1', opts, pace);

    expect(outcome.result).toBe('complete');
    expect(savedRecord().state).toBe('SUCCEEDED');
    expect(deleted).toEqual([`media/video/hash1/${DISCARD_FILE}`]);
  });

  it('saves how long a finished job took, and reports it once', async () => {
    withVariants([THUMBNAIL, PREVIEW]);
    withRecord('RUNNING');
    mockGetJob.mockResolvedValue({
      name: JOB,
      state: 'SUCCEEDED',
      startTime: { seconds: '1765800000', nanos: 0 },
      endTime: { seconds: '1765800002', nanos: 500000000 },
    });

    const first = await ensureArticle('a1', 'hash1', opts, pace);
    const second = await ensureArticle('a1', 'hash1', opts, pace);

    expect(savedRecord()).toMatchObject({
      state: 'SUCCEEDED',
      startTime: '2025-12-15T12:00:00.000Z',
      endTime: '2025-12-15T12:00:02.500Z',
    });
    expect(first).toMatchObject({ result: 'complete', processingSeconds: 2.5 });
    expect(second).not.toHaveProperty('processingSeconds');
    expect(mockGetJob).toHaveBeenCalledTimes(1);
  });

  it('does not rebuild a job that succeeded without its variants', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    withVariants([THUMBNAIL]);
    withRecord('SUCCEEDED');

    const outcome = await ensureArticle('a1', 'hash1', opts, pace);

    expect(outcome).toMatchObject({
      result: 'succeeded-missing',
      missing: [PREVIEW],
    });
    expect(mockCreateJob).not.toHaveBeenCalled();
    expect(console.error).toHaveBeenCalledTimes(1);
  });

  it('records a job that has failed, and skips it', async () => {
    withVariants([]);
    withRecord('RUNNING');
    mockGetJob.mockResolvedValue({
      name: JOB,
      state: 'FAILED',
      error: { message: 'Input has no video stream' },
    });

    const outcome = await ensureArticle('a1', 'hash1', opts, pace);

    expect(outcome).toMatchObject({
      result: 'failed',
      error: 'Input has no video stream',
    });
    expect(savedRecord()).toMatchObject({
      state: 'FAILED',
      error: 'Input has no video stream',
    });
    expect(mockCreateJob).not.toHaveBeenCalled();
  });

  it('rebuilds a failed job with retryFailed', async () => {
    withVariants([]);
    withRecord('FAILED');

    const outcome = await ensureArticle(
      'a1',
      'hash1',
      { ...opts, retryFailed: true },
      pace
    );

    expect(outcome.result).toBe('created');
    expect(savedRecord().state).toBe('PENDING');
  });

  it('goes by the variants when Transcoder no longer knows the job', async () => {
    withVariants([]);
    withRecord('RUNNING');
    mockGetJob.mockRejectedValue(Object.assign(new Error('gone'), { code: 5 }));

    expect((await ensureArticle('a1', 'hash1', opts, pace)).result).toBe(
      'created'
    );
  });

  it('writes nothing on a dry run', async () => {
    withVariants([DISCARD_FILE]);
    withRecord('RUNNING');
    mockGetJob.mockResolvedValue({ name: JOB, state: 'FAILED' });
    const before = files.get(RECORD);

    const outcome = await ensureArticle(
      'a1',
      'hash1',
      { retryFailed: true, dryRun: true },
      pace
    );

    expect(outcome.result).toBe('would-create');
    expect(files.get(RECORD)).toBe(before);
    expect(mockCreateJob).not.toHaveBeenCalled();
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

    expect((await ensureArticle('a1', 'hash1', opts, pace)).result).toBe(
      'created'
    );
    expect(mockCreateJob).toHaveBeenCalledTimes(2);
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
  let dir: string;

  async function* docsGen(docs: object[]) {
    for (const doc of docs) yield doc;
  }

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ensure-video-variants-'));
    jest.spyOn(console, 'info').mockImplementation(() => undefined);
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const run = (extra = {}) =>
    main({
      concurrency: 2,
      batchSize: 20,
      retryFailed: false,
      jobsPerMinute: 6000,
      maxConsecutiveErrors: 10,
      dryRun: false,
      output: path.join(dir, 'out.jsonl'),
      ...extra,
    });

  it('walks NORMAL VIDEO articles and writes one line per article', async () => {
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

    const lines = fs
      .readFileSync(path.join(dir, 'out.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    expect(lines).toHaveLength(4);
    expect(lines).toContainEqual({
      articleId: 'a1',
      attachmentHash: 'hash1',
      result: 'error',
      error: 'GCS down',
    });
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

    const lines = fs
      .readFileSync(path.join(dir, 'out.jsonl'), 'utf8')
      .trim()
      .split('\n');
    expect(lines).toHaveLength(2);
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

  it('reruns the error articles of an earlier output, and the failed ones with retryFailed', async () => {
    const earlier = path.join(dir, 'earlier.jsonl');
    fs.writeFileSync(
      earlier,
      [
        { articleId: 'a1', result: 'error' },
        { articleId: 'a2', result: 'complete' },
        { articleId: 'a3', result: 'failed' },
      ]
        .map((o) => JSON.stringify(o))
        .join('\n') + '\n'
    );
    mockCount.mockResolvedValue({ count: 0 });
    mockGetAllDocs.mockReturnValue(docsGen([]));

    await run({ rerun: earlier });
    await run({ rerun: earlier, retryFailed: true });

    const idsFilter = (call: number) =>
      (
        mockCount.mock.calls[call][0] as {
          query: { bool: { filter: object[] } };
        }
      ).query.bool.filter.find((f) => 'ids' in f);
    // `failed` ones would only be skipped again without retryFailed
    expect(idsFilter(0)).toEqual({ ids: { values: ['a1'] } });
    expect(idsFilter(1)).toEqual({ ids: { values: ['a1', 'a3'] } });
  });
});
