/**
 * Mocked unit test for replaceMedia. The media layer (GCS via mediaManager and
 * uploadMedia) is mocked so the article-rewrite flow is covered with no API
 * cost; Elasticsearch is real.
 */
import { loadFixtures, unloadFixtures } from 'util/fixtures';
import client from 'util/client';
import mediaManager from 'util/mediaManager';
import { uploadMedia } from 'graphql/util';
import { probeAttachmentMetadataOrReport } from 'util/mediaMetadata';
import { startVideoVariantJob } from 'util/videoVariants';
import replaceMedia from '../replaceMedia';

jest.mock('util/mediaManager', () => ({
  __esModule: true,
  default: { get: jest.fn() },
}));
jest.mock('graphql/util', () => ({ uploadMedia: jest.fn() }));
jest.mock('util/mediaMetadata', () => ({
  probeAttachmentMetadataOrReport: jest.fn(),
}));
jest.mock('util/videoVariants', () => ({
  startVideoVariantJob: jest.fn(),
}));

/** uploadMedia resolves to the entry, and reports later that the upload stopped */
function mockUpload(id) {
  const entry = { id };
  uploadMedia.mockImplementation(async ({ onUploadStop }) => {
    setImmediate(() => onUploadStop(null));
    return entry;
  });
  return entry;
}

const fixtures = {
  '/articles/doc/replace-media-1': {
    attachmentHash: 'old-hash',
    articleType: 'IMAGE',
    attachmentMetadata: { width: 100, height: 100 },
  },
  '/articles/doc/replace-media-video': {
    attachmentHash: 'old-video-hash',
    articleType: 'VIDEO',
  },
};

describe('replaceMedia (unit)', () => {
  beforeEach(async () => {
    await loadFixtures(fixtures);
    mediaManager.get.mockReset();
    uploadMedia.mockReset();
    probeAttachmentMetadataOrReport.mockReset();
    startVideoVariantJob.mockReset();
  });
  afterEach(() => unloadFixtures(fixtures));

  it('deletes old variants, uploads new media, and updates the article hash', async () => {
    const del = jest.fn().mockResolvedValue(undefined);
    mediaManager.get.mockResolvedValue({
      id: 'old-hash',
      variants: ['original', 'thumbnail'],
      getFile: () => ({ delete: del }),
    });
    const newEntry = mockUpload('new-hash');
    probeAttachmentMetadataOrReport.mockResolvedValue({
      width: 1080,
      height: 1350,
    });

    await replaceMedia({
      articleId: 'replace-media-1',
      url: 'http://x/new.jpg',
    });

    // Old variants deleted
    expect(del).toHaveBeenCalledTimes(2);
    // New media uploaded with the article's type
    expect(uploadMedia).toHaveBeenCalledWith(
      expect.objectContaining({
        mediaUrl: 'http://x/new.jpg',
        articleType: 'IMAGE',
      })
    );
    // The new file is probed after its upload stops
    expect(probeAttachmentMetadataOrReport).toHaveBeenCalledWith(newEntry);
    // Only a VIDEO article gets a Transcoder job
    expect(startVideoVariantJob).not.toHaveBeenCalled();

    await client.indices.refresh({ index: 'articles' });
    const { _source } = await client.get({
      index: 'articles',
      id: 'replace-media-1',
    });
    expect(_source.attachmentHash).toBe('new-hash');
    expect(_source.attachmentMetadata).toEqual({ width: 1080, height: 1350 });
  });

  it('still uploads when force is set and there is no old media entry', async () => {
    mediaManager.get.mockResolvedValue(null);
    mockUpload('forced-hash');
    // A temporary probe failure
    probeAttachmentMetadataOrReport.mockResolvedValue(null);

    await replaceMedia({
      articleId: 'replace-media-1',
      url: 'http://x/new.jpg',
      force: true,
    });

    expect(uploadMedia).toHaveBeenCalled();
    await client.indices.refresh({ index: 'articles' });
    const { _source } = await client.get({
      index: 'articles',
      id: 'replace-media-1',
    });
    expect(_source.attachmentHash).toBe('forced-hash');
    // The old file's metadata is removed, for the backfill to probe again
    expect(_source.attachmentMetadata).toBeUndefined();
  });

  it('starts a Transcoder job for the new file of a VIDEO article', async () => {
    mediaManager.get.mockResolvedValue(null);
    const newEntry = mockUpload('new-video-hash');
    const metadata = { width: 540, height: 960, duration: 55300 };
    probeAttachmentMetadataOrReport.mockResolvedValue(metadata);

    await replaceMedia({
      articleId: 'replace-media-video',
      url: 'http://x/new.mp4',
      force: true,
    });

    expect(startVideoVariantJob).toHaveBeenCalledWith(newEntry, metadata);
  });
});
