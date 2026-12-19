import rollbar from 'rollbarInstance';
import {
  createVideoVariantJob,
  startVideoVariantJob,
  getPreviewHeight,
  getVideoVariantJobConfig,
  listLatestVideoVariantJobs,
  PROBE_RETRY_DELAY_MS,
} from '../videoVariants';

const mockCreateJob = jest.fn();
const mockListJobsAsync = jest.fn();
jest.mock('@google-cloud/video-transcoder', () => ({
  TranscoderServiceClient: jest.fn().mockImplementation(() => ({
    createJob: mockCreateJob,
    listJobsAsync: mockListJobsAsync,
    getProjectId: jest.fn().mockResolvedValue('key-project'),
    locationPath: (project, location) =>
      `projects/${project}/locations/${location}`,
  })),
}));

jest.mock('util/mediaManager', () => ({
  __esModule: true,
  VIDEO_THUMBNAIL: 'jpg240h0000000000.jpeg',
  VIDEO_PREVIEW: 'sprite0000000000.jpeg',
}));

const mockProbe = jest.fn();
jest.mock('util/mediaMetadata', () => ({
  probeAttachmentMetadataOrReport: (...args) => mockProbe(...args),
}));

const bucket = { name: 'test-bucket' };

/** A media entry as media-manager returns it after uploading a video */
function videoEntry(variants = ['original']) {
  return {
    id: 'video-hash',
    type: 'video',
    variants,
    getFile: () => ({ bucket, name: 'media/video/abc/def/original' }),
  };
}

const ENV_KEYS = [
  'GOOGLE_CLOUD_PROJECT',
  'TRANSCODER_LOCATION',
  'VIDEO_VARIANT_JOBS_ENABLED',
];
const savedEnv = {};

beforeEach(() => {
  ENV_KEYS.forEach((key) => {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  });
  mockCreateJob.mockResolvedValue([
    { name: 'projects/p/locations/asia-east1/jobs/job-1', state: 'PENDING' },
  ]);
  mockProbe.mockResolvedValue({ width: 640, height: 360, duration: 90000 });
});

afterEach(() => {
  ENV_KEYS.forEach((key) => {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  });
  jest.clearAllMocks();
});

describe('createVideoVariantJob', () => {
  it('creates a job that writes the variants next to the original', async () => {
    process.env.GOOGLE_CLOUD_PROJECT = 'test-project';

    const job = await createVideoVariantJob(videoEntry());

    expect(job.name).toBe('projects/p/locations/asia-east1/jobs/job-1');
    expect(mockCreateJob).toHaveBeenCalledWith({
      parent: 'projects/test-project/locations/asia-east1',
      job: {
        inputUri: 'gs://test-bucket/media/video/abc/def/original',
        outputUri: 'gs://test-bucket/media/video/abc/def/',
        config: getVideoVariantJobConfig(null),
      },
    });
  });

  it('queues the job in batch mode when asked', async () => {
    await createVideoVariantJob(videoEntry(), { batch: true });

    expect(mockCreateJob.mock.calls[0][0].job.mode).toBe(
      'PROCESSING_MODE_BATCH'
    );
  });

  it('makes the preview frames 290px high for a portrait video', async () => {
    await createVideoVariantJob(videoEntry(), {
      metadata: { width: 540, height: 960, duration: 55.3 },
    });

    const { spriteSheets } = mockCreateJob.mock.calls[0][0].job.config;
    expect(spriteSheets.map((s) => s.spriteHeightPixels)).toEqual([240, 290]);
  });

  it("uses the credentials' project and TRANSCODER_LOCATION when set", async () => {
    process.env.TRANSCODER_LOCATION = 'us-central1';

    await createVideoVariantJob(videoEntry());

    expect(mockCreateJob.mock.calls[0][0].parent).toBe(
      'projects/key-project/locations/us-central1'
    );
  });

  it('skips a video that already has both variants', async () => {
    const job = await createVideoVariantJob(
      videoEntry([
        'original',
        'jpg240h0000000000.jpeg',
        'sprite0000000000.jpeg',
      ])
    );

    expect(job).toBe(null);
    expect(mockCreateJob).not.toHaveBeenCalled();
  });

  it('produces the sprite sheets named as the VIDEO variants', () => {
    expect(
      getVideoVariantJobConfig(null).spriteSheets.map(
        ({ filePrefix, format }) => `${filePrefix}0000000000.${format}`
      )
    ).toEqual(['jpg240h0000000000.jpeg', 'sprite0000000000.jpeg']);
  });
});

describe('listLatestVideoVariantJobs', () => {
  it('keeps the latest job of each output folder', async () => {
    process.env.GOOGLE_CLOUD_PROJECT = 'test-project';
    const job = (name, outputUri, seconds, state) => ({
      name,
      outputUri,
      createTime: { seconds: String(seconds) },
      state,
    });
    mockListJobsAsync.mockImplementation(async function* () {
      yield job('j1', 'gs://b/video/a/', 100, 'FAILED');
      yield job('j2', 'gs://b/video/a/', 200, 'RUNNING');
      yield job('j3', 'gs://b/video/b/', 300, 'SUCCEEDED');
      yield job('j4', 'gs://b/video/b/', 50, 'FAILED');
    });

    const latest = await listLatestVideoVariantJobs();

    expect(mockListJobsAsync).toHaveBeenCalledWith({
      parent: 'projects/test-project/locations/asia-east1',
      pageSize: 100,
    });
    expect([...latest].map(([uri, j]) => [uri, j.name])).toEqual([
      ['gs://b/video/a/', 'j2'],
      ['gs://b/video/b/', 'j3'],
    ]);
  });
});

describe('getPreviewHeight', () => {
  it.each([
    [{ width: 640, height: 360 }, 180],
    [{ width: 540, height: 960 }, 290],
    [{ width: 480, height: 480 }, 290],
    [null, 180],
  ])('for %j is %i', (metadata, height) => {
    expect(getPreviewHeight(metadata)).toBe(height);
  });
});

describe('startVideoVariantJob', () => {
  const previewHeight = () =>
    mockCreateJob.mock.calls[0][0].job.config.spriteSheets[1]
      .spriteHeightPixels;

  it('does nothing unless VIDEO_VARIANT_JOBS_ENABLED is set', async () => {
    expect(await startVideoVariantJob(videoEntry())).toBe(null);
    expect(mockProbe).not.toHaveBeenCalled();
    expect(mockCreateJob).not.toHaveBeenCalled();
  });

  it('probes the video, then sizes the preview by its orientation', async () => {
    process.env.VIDEO_VARIANT_JOBS_ENABLED = 'true';
    mockProbe.mockResolvedValueOnce({
      width: 540,
      height: 960,
      duration: 55300,
    });
    const entry = videoEntry();

    const job = await startVideoVariantJob(entry);

    expect(mockProbe).toHaveBeenCalledWith(entry);
    expect(job.name).toBe('projects/p/locations/asia-east1/jobs/job-1');
    expect(previewHeight()).toBe(290);
  });

  it('retries a temporary probe failure once, then sizes the preview by its result', async () => {
    process.env.VIDEO_VARIANT_JOBS_ENABLED = 'true';
    jest.useFakeTimers();
    mockProbe
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ width: 540, height: 960, duration: 55300 });

    const promise = startVideoVariantJob(videoEntry());
    await jest.advanceTimersByTimeAsync(PROBE_RETRY_DELAY_MS);
    await promise;

    expect(mockProbe).toHaveBeenCalledTimes(2);
    expect(previewHeight()).toBe(290);
    jest.useRealTimers();
  });

  it('still creates a job with the landscape height when the retry fails too', async () => {
    process.env.VIDEO_VARIANT_JOBS_ENABLED = 'true';
    jest.useFakeTimers();
    mockProbe.mockResolvedValueOnce(null).mockResolvedValueOnce(null);

    const promise = startVideoVariantJob(videoEntry());
    await jest.advanceTimersByTimeAsync(PROBE_RETRY_DELAY_MS);
    const job = await promise;

    expect(mockProbe).toHaveBeenCalledTimes(2);
    expect(job.name).toBe('projects/p/locations/asia-east1/jobs/job-1');
    expect(previewHeight()).toBe(180);
    jest.useRealTimers();
  });

  it('uses the landscape height when the probe found no width or height', async () => {
    process.env.VIDEO_VARIANT_JOBS_ENABLED = 'true';
    mockProbe.mockResolvedValueOnce({
      duration: 55300,
      error: { code: 'MISSING_DIMENSIONS' },
    });

    await startVideoVariantJob(videoEntry());

    expect(previewHeight()).toBe(180);
  });

  it('reports a failure to Rollbar and resolves instead of rejecting', async () => {
    process.env.VIDEO_VARIANT_JOBS_ENABLED = 'true';
    const error = new Error('quota exceeded');
    mockCreateJob.mockRejectedValueOnce(error);
    const consoleError = jest
      .spyOn(console, 'error')
      .mockImplementation(() => {});

    expect(await startVideoVariantJob(videoEntry())).toBe(null);
    expect(rollbar.error).toHaveBeenCalledWith(
      'Video variant job creation failed',
      error,
      { mediaEntryId: 'video-hash' }
    );
    expect(consoleError).toHaveBeenCalled();
    consoleError.mockRestore();
  });
});
