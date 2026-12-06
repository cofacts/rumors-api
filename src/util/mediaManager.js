import { MediaManager } from '@cofacts/media-manager';

export const IMAGE_PREVIEW = 'webp600w';
export const IMAGE_THUMBNAIL = 'jpg240h';

// Transcoder writes sprite sheets as <filePrefix><10-digit index>.jpeg and cannot drop the
// index or the extension, so the output file names are used as the variant names.
// AUDIO has no variants.
export const VIDEO_THUMBNAIL = 'jpg240h0000000000.jpeg';
export const VIDEO_PREVIEW = 'sprite180h0000000000.jpeg';

const mediaManager = new MediaManager({
  bucketName: process.env.GCS_BUCKET_NAME,
  credentialsJSON: process.env.GCS_CREDENTIALS,
  prefix: process.env.GCS_MEDIA_FOLDER,
});

export default mediaManager;
