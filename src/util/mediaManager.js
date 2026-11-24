import { MediaManager } from '@cofacts/media-manager';
import { createSafeMediaRequest } from './safeMediaUrl';

export const IMAGE_PREVIEW = 'webp600w';
export const IMAGE_THUMBNAIL = 'jpg240h';

/**
 * Replaces a user-provided `url` string with a node-fetch Request that can only
 * reach public addresses. See util/safeMediaUrl.
 */
function withSafeUrl(options) {
  if (!options || !('url' in options)) return options;
  return { ...options, url: createSafeMediaRequest(options.url) };
}

/**
 * MediaManager that only fetches `url` from public addresses.
 */
export class SafeMediaManager extends MediaManager {
  async query(options) {
    return super.query(withSafeUrl(options));
  }

  async insert(options) {
    return super.insert(withSafeUrl(options));
  }
}

const mediaManager = new SafeMediaManager({
  bucketName: process.env.GCS_BUCKET_NAME,
  credentialsJSON: process.env.GCS_CREDENTIALS,
  prefix: process.env.GCS_MEDIA_FOLDER,
});

export default mediaManager;
