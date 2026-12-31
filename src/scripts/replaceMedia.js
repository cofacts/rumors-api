/**
 * Given articleId and URL, replace the article's media reference only after
 * the new media is stored and readable. Old objects are deliberately retained:
 * another article may still point at the same media ID.
 *
 * The new file's attachmentMetadata is probed and replaces the old one. A VIDEO
 * article also gets a Transcoder job for missing preview variants.
 */

import 'dotenv/config';
import yargs from 'yargs';
import client from 'util/client';
import mediaManager from 'util/mediaManager';
import { uploadMedia } from 'graphql/util';
import { probeAttachmentMetadataOrReport } from 'util/mediaMetadata';
import { startVideoVariantJob } from 'util/videoVariants';

export const UPLOAD_STOP_TIMEOUT_MS = 10 * 60 * 1000;

export class SameImageMediaIdError extends Error {}

/**
 * Wait for both parts of media-manager's insert contract. The entry can arrive
 * before the files finish uploading; the already-present callback can arrive
 * before the entry. Only the known duplicate error is eligible for reuse.
 */
async function uploadMediaAndWaitForFile({ mediaUrl, articleType }) {
  let onUploadStop;
  const stopped = new Promise((resolve) => {
    onUploadStop = resolve;
  });
  const entry = await uploadMedia({ mediaUrl, articleType, onUploadStop });

  let timeout;
  let uploadError;
  try {
    uploadError = await Promise.race([
      stopped,
      new Promise((_, reject) => {
        timeout = setTimeout(
          () => reject(new Error('Media upload did not finish in time')),
          UPLOAD_STOP_TIMEOUT_MS
        );
      }),
    ]);
  } finally {
    clearTimeout(timeout);
  }

  // media-manager 0.4.0 reports duplicates as an ordinary Error, with no
  // structured code. Do not swallow actual upload errors or trust the message
  // alone: even a duplicate must have every required variant in storage.
  if (
    uploadError &&
    !/^File with type=(image|audio|video) and idHash="[^"]+" already exists$/.test(
      uploadError.message
    )
  ) {
    throw uploadError;
  }

  const storedEntry = await mediaManager.get(entry.id);
  if (!storedEntry || !entry.variants.includes('original')) {
    throw new Error('Replacement media has no stored original');
  }

  // insert() lists synchronous variants it intends to create, not the files
  // that actually exist. An existing original alone is insufficient for IMAGE.
  await Promise.all(
    entry.variants.map(async (variant) => {
      if (!storedEntry.variants.includes(variant)) {
        throw new Error(`Replacement media is missing variant "${variant}"`);
      }
      const [{ size }] = await storedEntry.getFile(variant).getMetadata();
      if (!(Number(size) > 0)) {
        throw new Error(`Replacement media has empty variant "${variant}"`);
      }
    })
  );

  return { entry: storedEntry, reused: Boolean(uploadError) };
}

/**
 * @param {object} args
 */
async function replaceMedia({ articleId, url, force = false } = {}) {
  const {
    _source: article,
    _seq_no: seqNo,
    _primary_term: primaryTerm,
  } = await client.get({
    index: 'articles',
    id: articleId,
  });

  /* istanbul ignore if */
  if (!article) throw new Error(`Article ${articleId} is not found`);

  const oldMediaEntry = await mediaManager.get(article.attachmentHash);

  if (!force && !oldMediaEntry)
    throw new Error(
      `Article ${articleId}'s attachment hash "${article.attachmentHash}" has no corresponding media entry`
    );

  const { entry: newMediaEntry, reused } = await uploadMediaAndWaitForFile({
    mediaUrl: url,
    articleType: article.articleType,
  });

  // Image IDs are perceptual hashes, not byte hashes. The same ID can describe
  // a different encoding or image. Keeping the shared original is safer than
  // reporting a successful overwrite that did not happen. A missing original
  // can still be repaired by a successful (non-duplicate) upload.
  if (
    reused &&
    article.articleType === 'IMAGE' &&
    newMediaEntry.id === article.attachmentHash
  ) {
    throw new SameImageMediaIdError(
      'The image has the same media ID; replacing it in place may affect other articles. The existing media was kept.'
    );
  }

  // A temporary read/probe failure must not change a reference or remove the
  // existing metadata. Permanent parser errors retain the normal metadata form.
  const attachmentMetadata = await probeAttachmentMetadataOrReport(
    newMediaEntry
  );
  if (attachmentMetadata === null)
    throw new Error('Could not read replacement media metadata');

  // Optimistic concurrency prevents a slow replacement from overwriting a
  // newer article edit. Never delete either object on success or failure:
  // a failed response may have committed, and reference counts can race.
  await client.update({
    index: 'articles',
    id: articleId,
    if_seq_no: seqNo,
    if_primary_term: primaryTerm,
    script: {
      source:
        'ctx._source.attachmentHash = params.attachmentHash; ctx._source.attachmentMetadata = params.attachmentMetadata;',
      lang: 'painless',
      params: { attachmentHash: newMediaEntry.id, attachmentMetadata },
    },
  });

  console.info(
    `Article ${articleId} attachment hash: ${article.attachmentHash} --> ${newMediaEntry.id}`
  );

  // Do not schedule work for an upload that never became an article's attachment.
  if (article.articleType === 'VIDEO')
    await startVideoVariantJob(newMediaEntry, attachmentMetadata);

  return newMediaEntry.id;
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

  replaceMedia(argv).catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
