import mediaManager from 'util/mediaManager';
import Article from '../Article';

jest.mock('util/mediaManager', () => ({
  __esModule: true,
  IMAGE_PREVIEW: 'webp600w',
  IMAGE_THUMBNAIL: 'jpg240h',
  VIDEO_PREVIEW: 'sprite180h0000000000.jpeg',
  VIDEO_THUMBNAIL: 'jpg240h0000000000.jpeg',
  default: { getFile: jest.fn() },
}));

const { resolve } = Article.getFields().attachmentUrl;

const WEBSITE_USER = { id: 'u1', appId: 'WEBSITE' };
const LINE_USER = { id: 'u2', appId: 'LINE' };

let variantExists;
function attachmentUrl(articleType, variant, user) {
  return resolve(
    { attachmentHash: 'hash', articleType },
    { variant },
    {
      user,
      loaders: {
        mediaFileExistsLoader: {
          load: jest.fn(async () => variantExists),
        },
      },
    }
  );
}

beforeEach(() => {
  variantExists = true;
  mediaManager.getFile.mockImplementation((id, variant) => ({
    getSignedUrl: async () => [`signed:${id}/${variant}`],
  }));
});

afterEach(() => {
  delete process.env.VIDEO_VARIANTS_ENABLED;
  jest.clearAllMocks();
});

it('returns the IMAGE variants to everyone and the original to website users only', async () => {
  expect(await attachmentUrl('IMAGE', 'THUMBNAIL', LINE_USER)).toBe(
    'signed:hash/jpg240h'
  );
  expect(await attachmentUrl('IMAGE', 'PREVIEW')).toBe('signed:hash/webp600w');
  expect(await attachmentUrl('IMAGE', 'ORIGINAL', LINE_USER)).toBe(null);
  expect(await attachmentUrl('IMAGE', 'ORIGINAL', WEBSITE_USER)).toBe(
    'signed:hash/original'
  );
});

describe('without VIDEO_VARIANTS_ENABLED', () => {
  it('keeps the old behavior: VIDEO and AUDIO variants fall back to the original', async () => {
    expect(await attachmentUrl('VIDEO', 'THUMBNAIL', WEBSITE_USER)).toBe(
      'signed:hash/original'
    );
    expect(await attachmentUrl('VIDEO', 'PREVIEW', LINE_USER)).toBe(null);
    expect(await attachmentUrl('AUDIO', 'PREVIEW', WEBSITE_USER)).toBe(
      'signed:hash/original'
    );
    expect(await attachmentUrl('AUDIO', 'THUMBNAIL')).toBe(null);
  });
});

describe('with VIDEO_VARIANTS_ENABLED', () => {
  beforeEach(() => {
    process.env.VIDEO_VARIANTS_ENABLED = 'true';
  });

  it('returns the generated VIDEO variants to everyone', async () => {
    expect(await attachmentUrl('VIDEO', 'THUMBNAIL', LINE_USER)).toBe(
      'signed:hash/jpg240h0000000000.jpeg'
    );
    expect(await attachmentUrl('VIDEO', 'PREVIEW')).toBe(
      'signed:hash/sprite180h0000000000.jpeg'
    );
  });

  it('returns null for a VIDEO variant that is not generated yet', async () => {
    variantExists = false;
    expect(await attachmentUrl('VIDEO', 'THUMBNAIL', WEBSITE_USER)).toBe(null);
    expect(mediaManager.getFile).not.toHaveBeenCalled();
  });

  it('still gives the VIDEO original to website users only', async () => {
    expect(await attachmentUrl('VIDEO', 'ORIGINAL', LINE_USER)).toBe(null);
    expect(await attachmentUrl('VIDEO', undefined, WEBSITE_USER)).toBe(
      'signed:hash/original'
    );
  });

  it('returns null for AUDIO variants, which do not exist', async () => {
    expect(await attachmentUrl('AUDIO', 'THUMBNAIL', WEBSITE_USER)).toBe(null);
    expect(await attachmentUrl('AUDIO', 'PREVIEW', WEBSITE_USER)).toBe(null);
    expect(await attachmentUrl('AUDIO', 'ORIGINAL', WEBSITE_USER)).toBe(
      'signed:hash/original'
    );
  });
});
