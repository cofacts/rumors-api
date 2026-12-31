/**
 * Exercise replaceMedia against real Elasticsearch with a fault-injected,
 * in-memory media store. No GCS credentials or network media requests.
 */
import { loadFixtures, unloadFixtures } from 'util/fixtures';
import client from 'util/client';
import mediaManager from 'util/mediaManager';
import { uploadMedia } from 'graphql/util';
import { probeAttachmentMetadataOrReport } from 'util/mediaMetadata';
import { startVideoVariantJob } from 'util/videoVariants';
import replaceMediaHandler from 'adm/handlers/moderation/replaceMedia';
import replaceMedia, { UPLOAD_STOP_TIMEOUT_MS } from '../replaceMedia';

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

const IMAGE_VARIANTS = ['original', 'jpg240h', 'webp600w'];
const OLD_METADATA = { width: 100, height: 100 };
const NEW_METADATA = { width: 1080, height: 1350 };
const ARTICLE = 'replace-media-1';
const PEER = 'replace-media-peer';
const VIDEO = 'replace-media-video';
const fixtures = {
  [`/articles/doc/${ARTICLE}`]: {
    attachmentHash: 'old-hash',
    articleType: 'IMAGE',
    attachmentMetadata: OLD_METADATA,
  },
  [`/articles/doc/${PEER}`]: {
    attachmentHash: 'old-hash',
    articleType: 'IMAGE',
  },
  [`/articles/doc/${VIDEO}`]: {
    attachmentHash: 'old-video-hash',
    articleType: 'VIDEO',
  },
};

let storage;

function storedMedia(id, variants = IMAGE_VARIANTS, sizes = {}) {
  const files = new Map(
    variants.map((variant) => [
      variant,
      {
        getMetadata: jest.fn(async () => [{ size: sizes[variant] ?? '100' }]),
        delete: jest.fn(async () => files.delete(variant)),
      },
    ])
  );
  return {
    id,
    get variants() {
      return [...files.keys()];
    },
    getFile: (variant = 'original') => files.get(variant),
  };
}

/**
 * The upload entry describes intended files, not the current store. Make the
 * callback and promise settle in either order, as media-manager does.
 */
function mockUpload(
  id,
  {
    expected = IMAGE_VARIANTS,
    stored = storedMedia(id, expected),
    error = null,
    callbackFirst = false,
  } = {}
) {
  uploadMedia.mockImplementation(async ({ onUploadStop }) => {
    const finish = () => {
      if (stored) storage.set(id, stored);
      onUploadStop(error);
    };
    if (callbackFirst) finish();
    else setImmediate(finish);
    return { id, variants: expected };
  });
  return stored;
}

const duplicate = (type = 'image') =>
  new Error(`File with type=${type} and idHash="test/hash" already exists`);

async function readArticle(articleId = ARTICLE) {
  const { _source } = await client.get({ index: 'articles', id: articleId });
  return _source;
}

function replace(args = {}) {
  return replaceMedia({ articleId: ARTICLE, url: 'http://x/new.jpg', ...args });
}

async function expectOldImageIntact() {
  expect(await readArticle()).toMatchObject({
    attachmentHash: 'old-hash',
    attachmentMetadata: OLD_METADATA,
  });
  expect((await readArticle(PEER)).attachmentHash).toBe('old-hash');
  expect(storage.get('old-hash').variants).toEqual(IMAGE_VARIANTS);
}

describe('replaceMedia (unit)', () => {
  beforeEach(async () => {
    await loadFixtures(fixtures);
    storage = new Map([
      ['old-hash', storedMedia('old-hash')],
      ['old-video-hash', storedMedia('old-video-hash', ['original'])],
    ]);
    mediaManager.get
      .mockReset()
      .mockImplementation(async (id) => storage.get(id) ?? null);
    uploadMedia.mockReset();
    probeAttachmentMetadataOrReport.mockReset().mockResolvedValue(NEW_METADATA);
    startVideoVariantJob.mockReset().mockResolvedValue(null);
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await unloadFixtures(fixtures);
  });

  it('commits the new reference only after verifying the stored variants; keeps shared old media', async () => {
    const newEntry = mockUpload('new-hash');
    probeAttachmentMetadataOrReport.mockImplementation(async (entry) => {
      expect(entry).toBe(newEntry);
      await expectOldImageIntact();
      for (const variant of IMAGE_VARIANTS) {
        expect(entry.getFile(variant).getMetadata).toHaveBeenCalledTimes(1);
      }
      return NEW_METADATA;
    });

    expect(await replace()).toBe('new-hash');
    expect(uploadMedia).toHaveBeenCalledWith(
      expect.objectContaining({
        mediaUrl: 'http://x/new.jpg',
        articleType: 'IMAGE',
      })
    );
    expect(await readArticle()).toMatchObject({
      attachmentHash: 'new-hash',
      attachmentMetadata: NEW_METADATA,
    });
    expect((await readArticle(PEER)).attachmentHash).toBe('old-hash');
    expect(storage.get('old-hash').variants).toEqual(IMAGE_VARIANTS);
    expect(startVideoVariantJob).not.toHaveBeenCalled();
  });

  it.each(['URL cannot be read', 'Specified article type is wrong'])(
    'preserves existing media if insert rejects: %s',
    async (message) => {
      uploadMedia.mockRejectedValue(new Error(message));
      await expect(replace()).rejects.toThrow(message);
      await expectOldImageIntact();
    }
  );

  it('does not swallow a genuine upload callback failure', async () => {
    mockUpload('new-hash', { stored: null, error: new Error('upload failed') });
    await expect(replace()).rejects.toThrow('upload failed');
    await expectOldImageIntact();
    expect(probeAttachmentMetadataOrReport).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    'reuses a verified existing destination, callback first=%s',
    async (callbackFirst) => {
      mockUpload('new-hash', { error: duplicate(), callbackFirst });
      expect(await replace()).toBe('new-hash');
      expect((await readArticle()).attachmentHash).toBe('new-hash');
      expect(storage.get('old-hash').variants).toEqual(IMAGE_VARIANTS);
    }
  );

  it.each([
    [null, 'no stored original'],
    [storedMedia('new-hash', ['original']), 'missing variant'],
    [
      storedMedia('new-hash', IMAGE_VARIANTS, { original: '0' }),
      'empty variant',
    ],
  ])(
    'rejects incomplete storage even on a duplicate callback',
    async (stored, message) => {
      mockUpload('new-hash', {
        stored,
        error: duplicate(),
        callbackFirst: true,
      });
      await expect(replace()).rejects.toThrow(message);
      await expectOldImageIntact();
    }
  );

  it('does not replace the hash or discard old metadata if the new original cannot be probed', async () => {
    mockUpload('new-hash');
    probeAttachmentMetadataOrReport.mockResolvedValue(null);
    await expect(replace()).rejects.toThrow(
      'Could not read replacement media metadata'
    );
    await expectOldImageIntact();
  });

  it('times out when insert returns an ID but the completion callback never arrives', async () => {
    uploadMedia.mockResolvedValue({ id: 'new-hash', variants: IMAGE_VARIANTS });
    const realSetTimeout = global.setTimeout;
    jest
      .spyOn(global, 'setTimeout')
      .mockImplementation((fn, delay, ...args) =>
        realSetTimeout(
          fn,
          delay === UPLOAD_STOP_TIMEOUT_MS ? 5 : delay,
          ...args
        )
      );
    await expect(replace()).rejects.toThrow('did not finish in time');
    await expectOldImageIntact();
  });

  it('does not overwrite a same-ID image that may be shared (admin API reports 409)', async () => {
    const old = storage.get('old-hash');
    mockUpload('old-hash', {
      stored: old,
      error: duplicate(),
      callbackFirst: true,
    });
    await expect(
      replaceMediaHandler({ articleId: ARTICLE, url: 'http://x/new.jpg' })
    ).rejects.toMatchObject({ status: 409 });
    await expectOldImageIntact();
    expect(storage.get('old-hash')).toBe(old);
  });

  it('can restore the same ID when the original is missing and upload actually completes', async () => {
    storage.delete('old-hash');
    mockUpload('old-hash');
    await expect(replace({ force: true })).resolves.toBe('old-hash');
    expect((await readArticle()).attachmentMetadata).toEqual(NEW_METADATA);
    expect(storage.get('old-hash').variants).toEqual(IMAGE_VARIANTS);
  });

  it('honors force only for the missing old entry, not failed new uploads', async () => {
    storage.delete('old-hash');
    mockUpload('new-hash');
    await expect(replace()).rejects.toThrow('has no corresponding media entry');
    expect(uploadMedia).not.toHaveBeenCalled();
    uploadMedia.mockRejectedValueOnce(new Error('new URL unavailable'));
    await expect(replace({ force: true })).rejects.toThrow(
      'new URL unavailable'
    );
    expect((await readArticle()).attachmentHash).toBe('old-hash');
    expect(await replace({ force: true })).toBe('new-hash');
    expect((await readArticle()).attachmentHash).toBe('new-hash');
  });

  it('does not replace a newer article revision or delete either object on a conflict', async () => {
    mockUpload('new-hash');
    probeAttachmentMetadataOrReport.mockImplementation(async () => {
      await client.update({
        index: 'articles',
        id: ARTICLE,
        doc: { attachmentHash: 'concurrent-hash' },
      });
      return NEW_METADATA;
    });
    await expect(
      replaceMediaHandler({ articleId: ARTICLE, url: 'http://x/new.jpg' })
    ).rejects.toMatchObject({ status: 409 });
    expect((await readArticle()).attachmentHash).toBe('concurrent-hash');
    expect(storage.get('old-hash').variants).toEqual(IMAGE_VARIANTS);
    expect(storage.get('new-hash').variants).toEqual(IMAGE_VARIANTS);
  });

  it('retains both objects if Elasticsearch commits but its response is lost', async () => {
    mockUpload('new-hash');
    const realUpdate = client.update.bind(client);
    jest.spyOn(client, 'update').mockImplementationOnce(async (...args) => {
      await realUpdate(...args);
      throw new Error('connection lost');
    });
    await expect(replace()).rejects.toThrow('connection lost');
    expect((await readArticle()).attachmentHash).toBe('new-hash');
    expect(storage.get('old-hash').variants).toEqual(IMAGE_VARIANTS);
    expect(storage.get('new-hash').variants).toEqual(IMAGE_VARIANTS);
  });

  it('reuses a same-ID video and retains the already stored original and previews', async () => {
    const variants = [
      'original',
      'jpg240h0000000000.jpeg',
      'sprite0000000000.jpeg',
    ];
    const old = storedMedia('old-video-hash', variants);
    storage.set('old-video-hash', old);
    mockUpload('old-video-hash', {
      stored: old,
      expected: ['original'],
      error: duplicate('video'),
      callbackFirst: true,
    });
    const metadata = { width: 540, height: 960, duration: 55300 };
    probeAttachmentMetadataOrReport.mockResolvedValue(metadata);
    await expect(
      replace({ articleId: VIDEO, url: 'http://x/same.mp4' })
    ).resolves.toBe('old-video-hash');
    expect(storage.get('old-video-hash').variants).toEqual(variants);
    expect(startVideoVariantJob).toHaveBeenCalledWith(old, metadata);
  });
  it('schedules missing video variants only after the reference is committed', async () => {
    const newEntry = mockUpload('new-video-hash', { expected: ['original'] });
    const metadata = { width: 540, height: 960, duration: 55300 };
    probeAttachmentMetadataOrReport.mockResolvedValue(metadata);
    startVideoVariantJob.mockImplementation(async () => {
      expect((await readArticle(VIDEO)).attachmentHash).toBe('new-video-hash');
    });
    await expect(
      replace({ articleId: VIDEO, url: 'http://x/new.mp4' })
    ).resolves.toBe('new-video-hash');
    expect(startVideoVariantJob).toHaveBeenCalledWith(newEntry, metadata);
    expect(storage.get('old-video-hash').variants).toEqual(['original']);
  });
});
