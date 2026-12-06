import DataLoader from 'dataloader';
import mediaManager from 'util/mediaManager';

/**
 * Given `{ id, variant }` of media files, returns whether each exists on GCS.
 *
 * Variants that are generated after the upload (VIDEO) may not exist yet, or ever for a
 * broken file. Signing a URL for a missing file gives clients a 404, and LINE Flex Messages
 * cannot fall back, so check before signing. Results are cached for one request only, so
 * GCS stays the source of truth.
 */
export default () =>
  new DataLoader(
    (keys) =>
      Promise.all(
        keys.map(async ({ id, variant }) => {
          const [exists] = await mediaManager.getFile(id, variant).exists();
          return exists;
        })
      ),
    { cacheKeyFn: ({ id, variant }) => `${id}/${variant}` }
  );
