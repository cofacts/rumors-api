import DataLoader from 'dataloader';
import mediaManager from 'util/mediaManager';

/**
 * Given `{ id, variant }` of media files, returns whether each exists on GCS.
 *
 * Variants that are generated after the upload (VIDEO) may not exist yet, or ever for a
 * broken file. Signing a URL for a missing file gives clients a 404, and LINE Flex Messages
 * cannot fall back, so check before signing. Results are cached for one request only, so
 * GCS stays the source of truth.
 *
 * A failed check counts as a missing file, so a transient GCS error drops only that one
 * variant instead of failing every key in the batch.
 */
export default () =>
  new DataLoader(
    (keys) =>
      Promise.all(
        keys.map(async ({ id, variant }) => {
          try {
            const [exists] = await mediaManager.getFile(id, variant).exists();
            return exists;
          } catch (error) {
            console.error(
              `[mediaFileExistsLoader] exists() failed for ${id}/${variant}:`,
              error
            );
            return false;
          }
        })
      ),
    { cacheKeyFn: ({ id, variant }) => `${id}/${variant}` }
  );
