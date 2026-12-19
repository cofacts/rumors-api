import { TranscoderServiceClient } from '@google-cloud/video-transcoder';
import { VIDEO_THUMBNAIL, VIDEO_PREVIEW } from 'util/mediaManager';
import rollbar from 'rollbarInstance';
import { probeAttachmentMetadataOrReport } from 'util/mediaMetadata';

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
  for await (const job of client.listJobsAsync({ parent, pageSize: 100 })) {
    if (!job.outputUri) continue;
    const prev = latest.get(job.outputUri);
    if (!prev || toMillis(job.createTime) > toMillis(prev.createTime))
      latest.set(job.outputUri, job);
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

/** Wait before probing a new upload again after a temporary failure */
export const PROBE_RETRY_DELAY_MS = 1000;

/**
 * Starts generating the variants of a newly uploaded video, when VIDEO_VARIANT_JOBS_ENABLED
 * is set. The video is probed first, so that the PREVIEW height follows its orientation.
 * Never rejects, so the upload is not affected.
 *
 * When the probe fails temporarily (reading GCS, loading mediainfo.js), it is retried once
 * after {@link PROBE_RETRY_DELAY_MS}. If that fails too, the job is still created, with the
 * landscape height: every new video gets a preview, at the cost of a portrait video keeping
 * a landscape-sized one, as the ensure-variants script skips a video that has its variants.
 * Each failed probe is reported to Rollbar.
 *
 * A failure to create the job is the only signal that a video was missed (no scheduled scan
 * picks it up later), so it is logged as an error and reported to Rollbar; rerun the
 * ensure-variants script to fill the gap.
 *
 * @param {import('@cofacts/media-manager').MediaEntry} mediaEntry - a VIDEO media entry
 * @returns {Promise<object | null>} the created job, or null
 */
export async function startVideoVariantJob(mediaEntry) {
  if (!process.env.VIDEO_VARIANT_JOBS_ENABLED) return null;

  let metadata = await probeAttachmentMetadataOrReport(mediaEntry);
  if (!metadata) {
    // A temporary failure is not cached, so this probes the file again
    await new Promise((resolve) => setTimeout(resolve, PROBE_RETRY_DELAY_MS));
    metadata = await probeAttachmentMetadataOrReport(mediaEntry);
  }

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
