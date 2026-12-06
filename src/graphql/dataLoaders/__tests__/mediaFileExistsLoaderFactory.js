import mediaManager from 'util/mediaManager';
import DataLoaders from '../index';

jest.mock('util/mediaManager', () => ({
  __esModule: true,
  default: { getFile: jest.fn() },
}));

it('checks each file once per request and returns whether it exists', async () => {
  mediaManager.getFile.mockImplementation((id, variant) => ({
    exists: async () => [id === 'hash1' && variant === 'thumb'],
  }));
  const loader = new DataLoaders().mediaFileExistsLoader;

  expect(
    await loader.loadMany([
      { id: 'hash1', variant: 'thumb' },
      { id: 'hash1', variant: 'preview' },
      { id: 'hash1', variant: 'thumb' },
    ])
  ).toEqual([true, false, true]);
  expect(mediaManager.getFile).toHaveBeenCalledTimes(2);
});
