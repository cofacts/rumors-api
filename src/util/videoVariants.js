import { TranscoderServiceClient } from '@google-cloud/video-transcoder';
import { VIDEO_THUMBNAIL, VIDEO_PREVIEW } from 'util/mediaManager';
import rollbar from 'rollbarInstance';

/** The VIDEO variants that a Transcoder job produces. */
export const VIDEO_VARIANTS = [VIDEO_THUMBNAIL, VIDEO_PREVIEW];

const DEFAULT_TRANSCODER_LOCATION = 'asia-east1';

/** @typedef {import('@google-cloud/video-transcoder').protos.google.cloud.video.transcoder.v1.IJob} TranscoderJob */

/**
 * Height of each PREVIEW frame. Portrait frames are narrow, so they get more pixels to stay
 * sharp on phones; landscape frames stay small to keep the sprite sheet light. A video whose
 * orientation is unknown (the probe failed, or found no width or height) is treated as landscape.
 */
export const PREVIEW_HEIGHT_LANDSCAPE = 180;
export const PREVIEW_HEIGHT_PORTRAIT = 290;

/**
 * @param {import('util/mediaMetadata').AttachmentMetadata | null} [metadata] - display size of
 *   the video
 * @returns {number} the PREVIEW frame height for the video's orientation. Square videos count
 *   as portrait.
 */
export function getPreviewHeight(metadata) {
  if (!metadata?.width || !metadata?.height) return PREVIEW_HEIGHT_LANDSCAPE;
  return metadata.width > metadata.height
    ? PREVIEW_HEIGHT_LANDSCAPE
    : PREVIEW_HEIGHT_PORTRAIT;
}

/**
 * Job config: a small H.264 stream to satisfy Transcoder, and two sprite sheets that become
 * the variants. A job must output at least one video stream, so each job also writes
 * `discard.mp4` next to the variants; it is not a variant. Only heights are given, so
 * Transcoder keeps the aspect ratio. No audio stream is declared, so videos without sound
 * work too.
 *
 * @param {import('util/mediaMetadata').AttachmentMetadata | null} [metadata] - display size of
 *   the video, which decides the PREVIEW frame height
 */
export const getVideoVariantJobConfig = (metadata) => ({
  elementaryStreams: [
    {
      key: 'v',
      videoStream: {
        h264: {
          heightPixels: 360,
          bitrateBps: 400000,
          frameRate: 24,
          profile: 'main',
        },
      },
    },
  ],
  muxStreams: [{ key: 'discard', container: 'mp4', elementaryStreams: ['v'] }],
  spriteSheets: [
    // THUMBNAIL: one frame at 1s, or the first frame when the video is shorter
    {
      filePrefix: 'jpg240h',
      format: 'jpeg',
      spriteHeightPixels: 240,
      quality: 80,
      totalCount: 1,
      startTimeOffset: { seconds: 1 },
      endTimeOffset: { seconds: 2 },
    },
    // PREVIEW: 12 frames spread over the whole video, in a 4 x 3 grid. The file name has no
    // height, as the height depends on the orientation.
    {
      filePrefix: 'sprite',
      format: 'jpeg',
      spriteHeightPixels: getPreviewHeight(metadata),
      quality: 80,
      columnCount: 4,
      rowCount: 3,
      totalCount: 12,
    },
  ],
});

let transcoderClient;
function getTranscoderClient() {
  if (!transcoderClient) transcoderClient = new TranscoderServiceClient();
  return transcoderClient;
}

/** @param {import('@google-cloud/storage').File} file */
function toGsUri(file) {
  return `gs://${file.bucket.name}/${file.name}`;
}

/**
 * @param {import('@cofacts/media-manager').MediaEntry} mediaEntry - a VIDEO media entry
 * @returns {string} the folder a variant job writes to, next to the original
 */
export function getVideoVariantOutputUri(mediaEntry) {
  return toGsUri(mediaEntry.getFile()).replace(/original$/, '');
}

async function getLocationPath(client) {
  const projectId =
    process.env.GOOGLE_CLOUD_PROJECT || (await client.getProjectId());
  const location =
    process.env.TRANSCODER_LOCATION || DEFAULT_TRANSCODER_LOCATION;
  return client.locationPath(projectId, location);
}

const GRPC_RESOURCE_EXHAUSTED = 8;
const GRPC_UNAVAILABLE = 14;

/**
 * Retries each page of the job list. Transcoder allows 100 list requests a minute, and a full
 * backfill leaves over 200 pages of jobs, so the wait must outlast the one-minute quota window.
 */
const LIST_JOBS_CALL_OPTIONS = {
  retry: {
    retryCodes: [GRPC_RESOURCE_EXHAUSTED, GRPC_UNAVAILABLE],
    backoffSettings: {
      initialRetryDelayMillis: 1000,
      retryDelayMultiplier: 2,
      maxRetryDelayMillis: 30000,
      initialRpcTimeoutMillis: 60000,
      rpcTimeoutMultiplier: 1,
      maxRpcTimeoutMillis: 60000,
      totalTimeoutMillis: 300000,
    },
  },
};

/**
 * Lists the Transcoder jobs that Transcoder still keeps (by default for 30 days after they
 * end), and picks the latest one for each output folder. The ensure-variants script reads it
 * once a run, to skip videos whose job is still queued or running, or has failed.
 *
 * @returns {Promise<Map<string, TranscoderJob>>} output URI -> the latest job writing there
 */
export async function listLatestVideoVariantJobs() {
  const client = getTranscoderClient();
  const parent = await getLocationPath(client);

  /** @type {Map<string, TranscoderJob>} */
  const latest = new Map();
  let listed = 0;
  for await (const job of client.listJobsAsync(
    { parent, pageSize: 100 },
    LIST_JOBS_CALL_OPTIONS
  )) {
    listed++;
    // `job.outputUri` is input only and always empty here; Transcoder copies it to the config
    const outputUri = job.config?.output?.uri;
    if (!outputUri) continue;
    const prev = latest.get(outputUri);
    if (!prev || toMillis(job.createTime) > toMillis(prev.createTime))
      latest.set(outputUri, job);
  }
  if (listed > 0 && latest.size === 0) {
    console.warn(
      `[listLatestVideoVariantJobs] none of the ${listed} listed job(s) has config.output.uri; videos that already have a job may get another one`
    );
  }
  return latest;
}

/** @param {{ seconds?: number | string | { toString(): string } } | null | undefined} timestamp */
function toMillis(timestamp) {
  return Number(timestamp?.seconds?.toString() ?? 0) * 1000;
}

/**
 * Creates a Transcoder job that writes the missing VIDEO variants next to the original.
 * Does nothing when no variant is missing.
 *
 * @param {import('@cofacts/media-manager').MediaEntry} mediaEntry - a VIDEO media entry
 * @param {{ batch?: boolean, metadata?: import('util/mediaMetadata').AttachmentMetadata | null }} [options] -
 *   `batch` queues the job in batch mode, which accepts many more queued jobs than interactive
 *   mode and is meant for backfills. `metadata` is the display size of the video; null when
 *   it could not be probed
 * @returns {Promise<TranscoderJob | null>} the created job, or null when nothing was missing
 */
export async function createVideoVariantJob(
  mediaEntry,
  { batch = false, metadata = null } = {}
) {
  if (VIDEO_VARIANTS.every((v) => mediaEntry.variants.includes(v))) return null;

  const client = getTranscoderClient();
  const [job] = await client.createJob({
    parent: await getLocationPath(client),
    job: {
      inputUri: toGsUri(mediaEntry.getFile()),
      outputUri: getVideoVariantOutputUri(mediaEntry),
      config: getVideoVariantJobConfig(metadata),
      ...(batch ? { mode: 'PROCESSING_MODE_BATCH' } : {}),
    },
  });

  return job;
}

/**
 * Starts generating the variants of a new VIDEO article's attachment, when
 * VIDEO_VARIANT_JOBS_ENABLED is set. Called once the article is created (CreateMediaArticle)
 * or its attachment is replaced (replaceMedia), with the metadata probed there, so that the
 * PREVIEW height follows the orientation. Without width and height (the probe failed), the
 * landscape height is used, so every new video still gets a preview. Never rejects, so the
 * caller is not affected.
 *
 * Uploads that never become articles (e.g. a video only searched for) get no job. A failure to
 * create the job is logged as an error and reported to Rollbar; rerun the ensure-variants
 * script to fill the gap.
 *
 * @param {import('@cofacts/media-manager').MediaEntry} mediaEntry - a VIDEO media entry,
 *   with its original at the final path
 * @param {import('util/mediaMetadata').AttachmentMetadata | null} metadata
 * @returns {Promise<object | null>} the created job, or null
 */
export async function startVideoVariantJob(mediaEntry, metadata) {
  if (!process.env.VIDEO_VARIANT_JOBS_ENABLED) return null;

  try {
    return await createVideoVariantJob(mediaEntry, { metadata });
  } catch (error) {
    console.error(
      `[startVideoVariantJob] createJob failed for ${mediaEntry.id}:`,
      error
    );
    rollbar.error('Video variant job creation failed', error, {
      mediaEntryId: mediaEntry.id,
    });
    return null;
  }
}
