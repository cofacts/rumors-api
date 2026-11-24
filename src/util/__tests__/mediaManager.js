import { MediaManager } from '@cofacts/media-manager';
import { Request } from 'node-fetch';
import mediaManager from '../mediaManager';

describe('SafeMediaManager', () => {
  let querySpy;
  let insertSpy;
  beforeEach(() => {
    querySpy = jest
      .spyOn(MediaManager.prototype, 'query')
      .mockResolvedValue({ queryInfo: {}, hits: [] });
    insertSpy = jest
      .spyOn(MediaManager.prototype, 'insert')
      .mockResolvedValue({});
  });
  afterEach(() => {
    querySpy.mockRestore();
    insertSpy.mockRestore();
  });

  it('passes a safe Request instead of the URL string', async () => {
    await mediaManager.query({ url: 'https://example.com/a.jpg' });
    const [{ url: queryUrl }] = querySpy.mock.calls[0];
    expect(queryUrl).toBeInstanceOf(Request);
    expect(queryUrl.url).toBe('https://example.com/a.jpg');
    expect(typeof queryUrl.agent).toBe('function');

    const onUploadStop = jest.fn();
    await mediaManager.insert({
      url: 'https://example.com/a.jpg',
      onUploadStop,
    });
    const [insertArg] = insertSpy.mock.calls[0];
    expect(insertArg.url).toBeInstanceOf(Request);
    expect(insertArg.onUploadStop).toBe(onUploadStop);
  });

  it('leaves query by id untouched', async () => {
    await mediaManager.query({ id: 'image.abc.def' });
    expect(querySpy).toHaveBeenCalledWith({ id: 'image.abc.def' });
  });

  it('rejects private URLs without fetching', async () => {
    await expect(
      mediaManager.query({ url: 'http://169.254.169.254/latest/meta-data/' })
    ).rejects.toThrow(/non-public address/);
    await expect(
      mediaManager.insert({ url: 'http://metadata.google.internal/' })
    ).rejects.toThrow(/internal host/);
    await expect(
      mediaManager.query({ url: 'file:///etc/passwd' })
    ).rejects.toThrow(/http or https/);
    expect(querySpy).not.toHaveBeenCalled();
    expect(insertSpy).not.toHaveBeenCalled();
  });
});
