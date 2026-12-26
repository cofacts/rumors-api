import path from 'path';
import { Worker } from 'worker_threads';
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
 * failure (reading GCS, loading mediainfo.js, exceeding {@link PROBE_TIME_LIMIT_MS}) is
 * temporary: it is thrown, nothing is stored, and the next backfill tries again.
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
  /** mediainfo.js threw while parsing the file, or did not finish within the time limit */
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
 * Time mediainfo.js may spend parsing one file. Files normally take well under 100ms. Waiting
 * for GCS does not count, so a slow read is not stored as a failure of the file.
 */
export const PARSE_TIME_LIMIT_MS = 5000;

/**
 * Time one probe may hold its worker, reads included. Without it, a read that never finishes
 * would keep the worker from other probes forever.
 */
export const PROBE_TIME_LIMIT_MS = 30000;

/**
 * Workers that may run at once in this process; other probes wait for their turn. Bounds the
 * CPU used by files that run into the time limit.
 */
export const MAX_PARSE_WORKERS = 2;

let activeWorkers = 0;
/** @type {Array<() => void>} */
const waitingForWorker = [];

/**
 * Runs `fn` once fewer than {@link MAX_PARSE_WORKERS} others are running.
 *
 * @template T
 * @param {() => Promise<T>} fn
 * @returns {Promise<T>}
 */
async function withWorkerSlot(fn) {
  if (activeWorkers >= MAX_PARSE_WORKERS) {
    // The finished probe hands over its slot, so `activeWorkers` stays the same
    await new Promise((resolve) => waitingForWorker.push(() => resolve(null)));
  } else {
    activeWorkers++;
  }
  try {
    return await fn();
  } finally {
    const next = waitingForWorker.shift();
    if (next) next();
    else activeWorkers--;
  }
}

/** The file itself cannot be parsed, so parsing it again gives the same result */
class ParseError extends Error {}

/**
 * Parses a file with mediainfo.js in a worker thread, and terminates the worker when parsing
 * exceeds {@link PARSE_TIME_LIMIT_MS}, or parsing and reading together exceed
 * {@link PROBE_TIME_LIMIT_MS}. A timer in the same thread would not work: a parser that loops
 * forever never returns to the event loop.
 *
 * @param {number} fileSize
 * @param {(chunkSize: number, offset: number) => Promise<Uint8Array>} readChunk
 * @returns {Promise<object>} mediainfo.js result in `object` format
 * @throws {ParseError} when the file cannot be parsed
 * @throws other errors when reading the file or running the worker fails
 */
async function parseInWorker(fileSize, readChunk) {
  const worker = new Worker(path.join(__dirname, 'mediaInfoWorker.js'), {
    workerData: { fileSize },
  });
  let timer;
  let deadline;
  let done = false;
  try {
    return await new Promise((resolve, reject) => {
      let remainingMs = PARSE_TIME_LIMIT_MS;
      let resumedAt = 0;
      const resumeTimer = () => {
        resumedAt = performance.now();
        timer = setTimeout(
          () =>
            reject(
              new ParseError(`Parsing exceeded ${PARSE_TIME_LIMIT_MS} ms`)
            ),
          Math.max(remainingMs, 0)
        );
      };
      const pauseTimer = () => {
        clearTimeout(timer);
        remainingMs -= performance.now() - resumedAt;
      };

      deadline = setTimeout(
        () => reject(new Error(`Probing exceeded ${PROBE_TIME_LIMIT_MS} ms`)),
        PROBE_TIME_LIMIT_MS
      );

      worker.on('message', async (message) => {
        switch (message.type) {
          case 'ready':
            resumeTimer();
            break;
          case 'read':
            pauseTimer();
            try {
              const chunk = await readChunk(message.chunkSize, message.offset);
              // The read finished after the probe gave up
              if (done) return;
              worker.postMessage(chunk);
              resumeTimer();
            } catch (e) {
              reject(e);
            }
            break;
          case 'result':
            resolve(message.result);
            break;
          case 'parse-error':
            reject(new ParseError(message.message));
            break;
        }
      });
      worker.on('error', reject);
      worker.on('exit', (code) =>
        reject(new Error(`mediainfo.js worker exited with code ${code}`))
      );
    });
  } finally {
    done = true;
    clearTimeout(timer);
    clearTimeout(deadline);
    await worker.terminate();
  }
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

  const readChunk = async (chunkSize, offset) => {
    if (chunkSize === 0 || offset >= fileSize) return new Uint8Array(0);
    const end = Math.min(offset + chunkSize, fileSize) - 1;
    const [buffer] = await file.download({ start: offset, end });
    return buffer;
  };

  try {
    const result = await withWorkerSlot(() =>
      parseInWorker(fileSize, readChunk)
    );
    return toAttachmentMetadata(result, mediaEntry.type);
  } catch (e) {
    if (!(e instanceof ParseError)) throw e;
    const message = e.message.slice(0, MAX_ERROR_MESSAGE_LENGTH);
    return { error: { code: PROBE_ERROR.PARSE_FAILED, message } };
  }
}

/** Wait before probing again after a temporary failure */
export const PROBE_RETRY_DELAY_MS = 1000;

/**
 * {@link probeAttachmentMetadata} for a new article: never rejects, so the article is not
 * affected. A temporary failure is retried once after {@link PROBE_RETRY_DELAY_MS}; if that
 * fails too, it is logged as an error and reported to Rollbar.
 *
 * @param {import('@cofacts/media-manager').MediaEntry} mediaEntry
 * @returns {Promise<AttachmentMetadata | null>} null on a temporary failure
 */
export async function probeAttachmentMetadataOrReport(mediaEntry) {
  try {
    return await probeAttachmentMetadata(mediaEntry);
  } catch {
    await new Promise((resolve) => setTimeout(resolve, PROBE_RETRY_DELAY_MS));
  }
  try {
    return await probeAttachmentMetadata(mediaEntry);
  } catch (error) {
    console.error(
      `[probeAttachmentMetadata] probe failed for ${mediaEntry.id}:`,
      error
    );
    rollbar.error('Media metadata probe failed', error, {
      mediaEntryId: mediaEntry.id,
    });
    return null;
  }
}
