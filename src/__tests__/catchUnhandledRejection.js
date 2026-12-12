/**
 * @cofacts/media-manager's insert() re-fetches the URL inside `new Promise(async ...)`,
 * so a failed re-fetch is an unhandled rejection that nothing awaits. A logged-in user can
 * trigger it with one request, and Node's default (`--unhandled-rejections=throw`) would
 * then exit the server process. The server entry point must keep handling it.
 */
jest.mock('koa', () => {
  const Koa = jest.requireActual('koa');
  Koa.prototype.listen = () => null;
  return {
    default: Koa,
    __esModule: true,
  };
});

describe('server entry point', () => {
  it('handles unhandled rejections instead of exiting', () => {
    const before = process.listeners('unhandledRejection');
    jest.isolateModules(() => {
      require('../index');
    });
    const added = process
      .listeners('unhandledRejection')
      .filter((l) => !before.includes(l));
    expect(added).toHaveLength(1);

    const log = jest.spyOn(console, 'log').mockImplementation(() => {});
    const promise = Promise.resolve();
    expect(() => added[0](new Error('re-fetch failed'), promise)).not.toThrow();
    expect(log).toHaveBeenCalled();
    log.mockRestore();
    process.removeListener('unhandledRejection', added[0]);
  });
});
