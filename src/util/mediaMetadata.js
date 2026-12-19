import mediaInfoFactory from 'mediainfo.js';
import rollbar from 'rollbarInstance';

/**
 * @typedef {'UNRECOGNIZED_FORMAT' | 'NO_MEDIA_TRACK' | 'MISSING_DIMENSIONS' | 'MISSING_DURATION' | 'PARSE_FAILED'} ProbeErrorCode
 *
 * @typedef {object} AttachmentMetadata - `articles.attachmentMetadata` in rumors-db
 * @property {number} [width] - IMAGE and VIDEO: width in pixels. A video's is after its
 *   rotation; an image's is as stored, as mediainfo.js does not apply EXIF orientation
 * @property {number} [height] - IMAGE and VIDEO: height in pixels, measured like width
 * @property {number} [duration] - VIDEO and AUDIO: in integer milliseconds
 * @property {{ code: ProbeErrorCode, message?: string }} [error] - the probe failed for good;
 *   values read before the failure are kept
 */

/**
 * Probe failures that are a property of the file: probing it again gives the same result, so
 * they are stored in `attachmentMetadata.error` and backfills skip the article. Any other
 * failure (reading GCS, loading mediainfo.js) is temporary: it is thrown, nothing is stored,
 * and the next backfill tries again.
 */
export const PROBE_ERROR = {
  /** mediainfo.js does not recognize the file format */
  UNRECOGNIZED_FORMAT: 'UNRECOGNIZED_FORMAT',
  /** No track of the media type, e.g. a video file without a video track */
  NO_MEDIA_TRACK: 'NO_MEDIA_TRACK',
  /** An image or video without width or height */
  MISSING_DIMENSIONS: 'MISSING_DIMENSIONS',
  /** A video or audio without duration */
  MISSING_DURATION: 'MISSING_DURATION',
  /** mediainfo.js threw while parsing the file */
  PARSE_FAILED: 'PARSE_FAILED',
};

const MAX_ERROR_MESSAGE_LENGTH = 500;

/** mediainfo.js track type for each media-manager media type */
const TRACK_TYPE = { image: 'Image', video: 'Video', audio: 'Audio' };

function positiveInt(value) {
  const n = Math.round(Number(value));
  return n > 0 ? n : undefined;
}

/**
 * Picks the attachment metadata of a media type out of a mediainfo.js result.
 *
 * Width and height are read for images and videos, duration for videos and audio.
 * mediainfo.js reports a video's stored (unrotated) width and height, plus its rotation in
 * degrees, whose sign is the opposite of ffprobe's (ffprobe 90 is mediainfo 270). So only
 * whether the rotation is a quarter turn matters: then width and height are swapped.
 *
 * @param {object} result - mediainfo.js result in `object` format
 * @param {'image' | 'video' | 'audio'} mediaType - media-manager media type
 * @returns {AttachmentMetadata} with `error` when a value is missing
 */
export function toAttachmentMetadata(result, mediaType) {
  const tracks = result?.media?.track ?? [];
  const general = tracks.find((t) => t['@type'] === 'General');
  if (!general?.Format) {
    return { error: { code: PROBE_ERROR.UNRECOGNIZED_FORMAT } };
  }

  const track = tracks.find((t) => t['@type'] === TRACK_TYPE[mediaType]);
  if (!track) return { error: { code: PROBE_ERROR.NO_MEDIA_TRACK } };

  const metadata = {};
  const errors = [];

  if (mediaType === 'image' || mediaType === 'video') {
    const width = positiveInt(track.Width);
    const height = positiveInt(track.Height);
    if (width && height) {
      const rotation = Math.round(Number(track.Rotation) || 0);
      const isQuarterTurn = Math.abs(rotation % 180) === 90;
      metadata.width = isQuarterTurn ? height : width;
      metadata.height = isQuarterTurn ? width : height;
    } else {
      errors.push(PROBE_ERROR.MISSING_DIMENSIONS);
    }
  }

  if (mediaType === 'video' || mediaType === 'audio') {
    const seconds = Number(general.Duration ?? track.Duration);
    if (Number.isFinite(seconds) && seconds >= 0) {
      metadata.duration = Math.round(seconds * 1000);
    } else {
      errors.push(PROBE_ERROR.MISSING_DURATION);
    }
  }

  if (errors.length > 0) metadata.error = { code: errors[0] };
  return metadata;
}

/**
 * Reads the attachment metadata of a media file on GCS. Only the parts of the file that
 * mediainfo.js asks for are downloaded (usually the header and the index), with range reads.
 *
 * @param {import('@cofacts/media-manager').MediaEntry} mediaEntry
 * @returns {Promise<AttachmentMetadata>} with `error` when the file itself cannot be probed
 * @throws on a temporary failure, like a GCS read error; nothing should be stored then
 */
export async function probeAttachmentMetadata(mediaEntry) {
  const file = mediaEntry.getFile();
  const [{ size }] = await file.getMetadata();
  const fileSize = Number(size);

  const mediaInfo = await mediaInfoFactory({ format: 'object' });
  let readError = null;
  try {
    const result = await mediaInfo.analyzeData(
      fileSize,
      async (chunkSize, offset) => {
        if (chunkSize === 0 || offset >= fileSize) return new Uint8Array(0);
        const end = Math.min(offset + chunkSize, fileSize) - 1;
        try {
          const [buffer] = await file.download({ start: offset, end });
          return buffer;
        } catch (e) {
          readError = e;
          throw e;
        }
      }
    );
    if (readError) throw readError;
    return toAttachmentMetadata(result, mediaEntry.type);
  } catch (e) {
    if (readError) throw readError;
    const message = String(e instanceof Error ? e.message : e).slice(
      0,
      MAX_ERROR_MESSAGE_LENGTH
    );
    return { error: { code: PROBE_ERROR.PARSE_FAILED, message } };
  } finally {
    mediaInfo.close();
  }
}

/**
 * How long a probe result is kept for reuse. One upload is probed by the upload trigger and
 * then by CreateMediaArticle or replaceMedia within the same request, so a few minutes cover it.
 */
export const PROBE_CACHE_TTL_MS = 10 * 60 * 1000;

/** @type {Map<string, Promise<AttachmentMetadata | null>>} media entry ID -> probe */
const probeCache = new Map();

/** Forgets every cached probe. For tests. */
export function clearProbeCache() {
  probeCache.clear();
}

/**
 * {@link probeAttachmentMetadata} for a new upload: never rejects, so the upload is not
 * affected. A temporary failure is logged as an error and reported to Rollbar.
 *
 * The file is probed once for all callers within {@link PROBE_CACHE_TTL_MS}: the upload
 * trigger and CreateMediaArticle (or replaceMedia) share one probe of the same upload. A
 * temporary failure is not kept, so the next caller probes again.
 *
 * @param {import('@cofacts/media-manager').MediaEntry} mediaEntry
 * @returns {Promise<AttachmentMetadata | null>} null on a temporary failure
 */
export function probeAttachmentMetadataOrReport(mediaEntry) {
  const cached = probeCache.get(mediaEntry.id);
  if (cached) return cached;

  const probe = probeAttachmentMetadata(mediaEntry).catch((error) => {
    console.error(
      `[probeAttachmentMetadata] probe failed for ${mediaEntry.id}:`,
      error
    );
    rollbar.error('Media metadata probe failed', error, {
      mediaEntryId: mediaEntry.id,
    });
    return null;
  });
  probeCache.set(mediaEntry.id, probe);
  probe.then((metadata) => {
    if (!metadata) {
      probeCache.delete(mediaEntry.id);
      return;
    }
    setTimeout(() => {
      if (probeCache.get(mediaEntry.id) === probe)
        probeCache.delete(mediaEntry.id);
    }, PROBE_CACHE_TTL_MS).unref();
  });
  return probe;
}
