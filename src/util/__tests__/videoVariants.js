import mediaManager from 'util/mediaManager';
import rollbar from 'rollbarInstance';
import {
  createVideoVariantJob,
  startVideoVariantJob,
  getVideoVariantJobRecordFile,
  VIDEO_VARIANT_JOB_CONFIG,
} from '../videoVariants';

const mockCreateJob = jest.fn();
jest.mock('@google-cloud/video-transcoder', () => ({
  TranscoderServiceClient: jest.fn().mockImplementation(() => ({
    createJob: mockCreateJob,
    getProjectId: jest.fn().mockResolvedValue('key-project'),
    locationPath: (project, location) =>
      `projects/${project}/locations/${location}`,
  })),
}));

jest.mock('util/mediaManager', () => ({
  __esModule: true,
  VIDEO_THUMBNAIL: 'jpg240h0000000000.jpeg',
  VIDEO_PREVIEW: 'sprite180h0000000000.jpeg',
  default: { getFile: jest.fn() },
}));

const mockSave = jest.fn();
const bucket = {
  name: 'test-bucket',
  file: jest.fn(() => ({ save: mockSave })),
};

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
  mediaManager.getFile.mockReturnValue({
    bucket,
    name: 'media/video/abc/def/original',
  });
  mockCreateJob.mockResolvedValue([
    { name: 'projects/p/locations/asia-east1/jobs/job-1', state: 'PENDING' },
  ]);
});

afterEach(() => {
  ENV_KEYS.forEach((key) => {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  });
  jest.clearAllMocks();
});

describe('getVideoVariantJobRecordFile', () => {
  it('keeps the record next to the media folders, not inside the entry', () => {
    getVideoVariantJobRecordFile('video-hash');
    expect(bucket.file).toHaveBeenCalledWith(
      'media/variant-jobs/video/abc/def.json'
    );
  });

  it('refuses a media entry that is not a video', () => {
    mediaManager.getFile.mockReturnValueOnce({
      bucket,
      name: 'media/image/abc/original',
    });
    expect(() => getVideoVariantJobRecordFile('image-hash')).toThrow(
      'not a video'
    );
  });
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
        config: VIDEO_VARIANT_JOB_CONFIG,
      },
    });
    expect(bucket.file).toHaveBeenCalledWith(
      'media/variant-jobs/video/abc/def.json'
    );
    expect(JSON.parse(mockSave.mock.calls[0][0])).toMatchObject({
      name: 'projects/p/locations/asia-east1/jobs/job-1',
      state: 'PENDING',
    });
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
        'sprite180h0000000000.jpeg',
      ])
    );

    expect(job).toBe(null);
    expect(mockCreateJob).not.toHaveBeenCalled();
    expect(mockSave).not.toHaveBeenCalled();
  });

  it('produces the sprite sheets named as the VIDEO variants', () => {
    expect(
      VIDEO_VARIANT_JOB_CONFIG.spriteSheets.map(
        ({ filePrefix, format }) => `${filePrefix}0000000000.${format}`
      )
    ).toEqual(['jpg240h0000000000.jpeg', 'sprite180h0000000000.jpeg']);
  });
});

describe('startVideoVariantJob', () => {
  it('does nothing unless VIDEO_VARIANT_JOBS_ENABLED is set', async () => {
    expect(await startVideoVariantJob(videoEntry())).toBe(null);
    expect(mockCreateJob).not.toHaveBeenCalled();
  });

  it('creates the job when enabled', async () => {
    process.env.VIDEO_VARIANT_JOBS_ENABLED = 'true';

    const job = await startVideoVariantJob(videoEntry());

    expect(job.name).toBe('projects/p/locations/asia-east1/jobs/job-1');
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
