/**
 * Given articleId and URL, replace the media with the content the URL points to.
 *
 * The new file's attachmentMetadata is probed and replaces the old one. A VIDEO article also
 * gets a Transcoder job for the new file's thumbnail and preview, sized by that probe.
 */

import 'dotenv/config';
import yargs from 'yargs';
import client from 'util/client';
import mediaManager from 'util/mediaManager';
import { uploadMedia } from 'graphql/util';
import { probeAttachmentMetadataOrReport } from 'util/mediaMetadata';
import { startVideoVariantJob } from 'util/videoVariants';

/**
 * uploadMedia, resolving only when the file is at its final path, so that it can be probed.
 * An upload that stops with an error (e.g. the file is stored already) still resolves, as
 * uploadMediaAndWait does.
 */
function uploadMediaAndWaitForFile({ mediaUrl, articleType }) {
  return new Promise((resolve, reject) => {
    let isUploadStopped = false;
    let mediaEntry = undefined;
    uploadMedia({
      mediaUrl,
      articleType,
      onUploadStop: () => {
        isUploadStopped = true;
        if (mediaEntry) resolve(mediaEntry);
      },
    }).then((entry) => {
      mediaEntry = entry;
      if (isUploadStopped) resolve(entry);
    }, reject);
  });
}

/**
 * @param {object} args
 */
async function replaceMedia({ articleId, url, force = false } = {}) {
  const { _source: article } = await client.get({
    index: 'articles',
    id: articleId,
  });

  /* istanbul ignore if */
  if (!article) throw new Error(`Article ${articleId} is not found`);

  const oldMediaEntry = await mediaManager.get(article.attachmentHash);

  /* istanbul ignore if */
  if (!force && !oldMediaEntry)
    throw new Error(
      `Article ${articleId}'s attachment hash "${article.attachmentHash}" has no corresponding media entry`
    );

  // Delete old media first, so that new one can be written without worring overwriting existing files
  //
  if (oldMediaEntry) {
    await Promise.all(
      oldMediaEntry.variants.map((variant) =>
        oldMediaEntry
          .getFile(variant)
          .delete()
          .then(() => {
            console.info(`Old media entry variant=${variant} deleted`);
          })
      )
    );
  }

  const newMediaEntry = await uploadMediaAndWaitForFile({
    mediaUrl: url,
    articleType: article.articleType,
  });

  // null on a temporary failure: the old metadata is removed, and the backfill probes again
  const attachmentMetadata = await probeAttachmentMetadataOrReport(
    newMediaEntry
  );
  if (article.articleType === 'VIDEO')
    await startVideoVariantJob(newMediaEntry, attachmentMetadata);

  console.info(
    `Article ${articleId} attachment hash: ${
      oldMediaEntry?.id ?? article.attachmentHash
    } --> ${newMediaEntry.id}`
  );
  await client.update({
    index: 'articles',
    id: articleId,
    script: {
      source: `
        ctx._source.attachmentHash = params.attachmentHash;
        if (params.attachmentMetadata == null) {
          ctx._source.remove('attachmentMetadata');
        } else {
          ctx._source.attachmentMetadata = params.attachmentMetadata;
        }
      `,
      lang: 'painless',
      params: { attachmentHash: newMediaEntry.id, attachmentMetadata },
    },
  });
}

export default replaceMedia;

/* istanbul ignore if */
if (require.main === module) {
  const argv = yargs
    .options({
      articleId: {
        alias: 'a',
        description: 'The article ID',
        type: 'string',
        demandOption: true,
      },
      url: {
        alias: 'u',
        description: 'The URL to the content to replace',
        type: 'string',
        demandOption: true,
      },
      force: {
        alias: 'f',
        description: 'Skip old media entry check',
        type: 'boolean',
      },
    })
    .help('help').argv;

  replaceMedia(argv).catch(console.error);
}
