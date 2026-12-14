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

it('treats a failed check as missing without failing the other keys', async () => {
  const consoleError = jest
    .spyOn(console, 'error')
    .mockImplementation(() => {});
  mediaManager.getFile.mockImplementation((id) => ({
    exists: async () => {
      if (id === 'broken') throw new Error('GCS unavailable');
      return [true];
    },
  }));
  const loader = new DataLoaders().mediaFileExistsLoader;

  expect(
    await loader.loadMany([
      { id: 'broken', variant: 'thumb' },
      { id: 'hash1', variant: 'thumb' },
    ])
  ).toEqual([false, true]);
  expect(consoleError).toHaveBeenCalledTimes(1);
  consoleError.mockRestore();
});
