import { MediaManager } from '@cofacts/media-manager';
import { createSafeMediaRequest } from './safeMediaUrl';

export const IMAGE_PREVIEW = 'webp600w';
export const IMAGE_THUMBNAIL = 'jpg240h';

// Transcoder writes sprite sheets as <filePrefix><10-digit index>.jpeg and cannot drop the
// index or the extension, so the output file names are used as the variant names.
// AUDIO has no variants.
export const VIDEO_THUMBNAIL = 'jpg240h0000000000.jpeg';
export const VIDEO_PREVIEW = 'sprite240h0000000000.jpeg';

/**
 * Replaces a user-provided `url` string with a node-fetch Request that can only
 * reach public addresses. See util/safeMediaUrl.
 */
async function withSafeUrl(options) {
  if (!options || !('url' in options)) return options;
  return { ...options, url: await createSafeMediaRequest(options.url) };
}

/**
 * MediaManager that only fetches `url` from public addresses.
 *
 * If @cofacts/media-manager is merged back into rumors-api
 * (https://github.com/cofacts/rumors-api/issues/421), fetch with
 * createSafeMediaRequest() directly and remove this subclass.
 */
export class SafeMediaManager extends MediaManager {
  async query(options) {
    return super.query(await withSafeUrl(options));
  }

  async insert(options) {
    return super.insert(await withSafeUrl(options));
  }
}

const mediaManager = new SafeMediaManager({
  bucketName: process.env.GCS_BUCKET_NAME,
  credentialsJSON: process.env.GCS_CREDENTIALS,
  prefix: process.env.GCS_MEDIA_FOLDER,
});

export default mediaManager;
