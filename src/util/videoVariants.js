import { TranscoderServiceClient } from '@google-cloud/video-transcoder';
import { VIDEO_THUMBNAIL, VIDEO_PREVIEW } from 'util/mediaManager';
import rollbar from 'rollbarInstance';

/** The VIDEO variants that a Transcoder job produces. */
export const VIDEO_VARIANTS = [VIDEO_THUMBNAIL, VIDEO_PREVIEW];

const DEFAULT_TRANSCODER_LOCATION = 'asia-east1';

/** @typedef {import('@google-cloud/video-transcoder').protos.google.cloud.video.transcoder.v1.IJob} TranscoderJob */

/**
 * Job config: a small H.264 stream to satisfy Transcoder, and two sprite sheets that become
 * the variants. A job must output at least one video stream, so each job also writes
 * `discard.mp4` next to the variants; it is not a variant. Only heights are given, so
 * Transcoder keeps the aspect ratio, and nothing needs to be probed before the job is
 * created. No audio stream is declared, so videos without sound work too.
 */
export const VIDEO_VARIANT_JOB_CONFIG = {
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
    // PREVIEW: 12 frames spread over the whole video, in a 4 x 3 grid
    {
      filePrefix: 'sprite240h',
      format: 'jpeg',
      spriteHeightPixels: 240,
      quality: 80,
      columnCount: 4,
      rowCount: 3,
      totalCount: 12,
    },
  ],
};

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
 * Creates a Transcoder job that writes the missing VIDEO variants next to the original.
 * Does nothing when no variant is missing.
 *
 * @param {import('@cofacts/media-manager').MediaEntry} mediaEntry - a VIDEO media entry
 * @param {{ batch?: boolean }} [options] - `batch` queues the job in batch mode, which
 *   accepts many more queued jobs than interactive mode and is meant for backfills
 * @returns {Promise<TranscoderJob | null>} the created job, or null when nothing was missing
 */
export async function createVideoVariantJob(
  mediaEntry,
  { batch = false } = {}
) {
  if (VIDEO_VARIANTS.every((v) => mediaEntry.variants.includes(v))) return null;

  const client = getTranscoderClient();
  const projectId =
    process.env.GOOGLE_CLOUD_PROJECT || (await client.getProjectId());
  const location =
    process.env.TRANSCODER_LOCATION || DEFAULT_TRANSCODER_LOCATION;

  const inputUri = toGsUri(mediaEntry.getFile());
  const [job] = await client.createJob({
    parent: client.locationPath(projectId, location),
    job: {
      inputUri,
      outputUri: inputUri.replace(/original$/, ''),
      config: VIDEO_VARIANT_JOB_CONFIG,
      ...(batch ? { mode: 'PROCESSING_MODE_BATCH' } : {}),
    },
  });

  return job;
}

/**
 * @param {string} name - the job's resource name, as createVideoVariantJob returned it
 * @returns {Promise<TranscoderJob>} the job, with its current `state` and `error`
 */
export async function getVideoVariantJob(name) {
  const [job] = await getTranscoderClient().getJob({ name });
  return job;
}

/**
 * Starts generating the variants of a newly uploaded video, when VIDEO_VARIANT_JOBS_ENABLED
 * is set. Never rejects, so the upload is not affected. A failure is the only signal that a
 * video was missed (no scheduled scan picks it up later), so it is logged as an error and
 * reported to Rollbar; rerun the ensure-variants script to fill the gap.
 *
 * @param {import('@cofacts/media-manager').MediaEntry} mediaEntry - a VIDEO media entry
 * @returns {Promise<object | null>} the created job, or null
 */
export async function startVideoVariantJob(mediaEntry) {
  if (!process.env.VIDEO_VARIANT_JOBS_ENABLED) return null;

  try {
    return await createVideoVariantJob(mediaEntry);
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
