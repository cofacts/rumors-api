/**
 * Worker thread that runs mediainfo.js, started by `util/mediaMetadata`. Parsing is synchronous
 * WebAssembly that some files make loop forever, so it must run where it can be terminated.
 *
 * CommonJS, as worker threads load this file without Babel in development and in tests.
 *
 * Messages to the parent:
 * - `{ type: 'ready' }`: mediainfo.js is loaded, and parsing starts
 * - `{ type: 'read', chunkSize, offset }`: asks for a part of the file. The parent replies with
 *   its bytes
 * - `{ type: 'result', result }`: the mediainfo.js result in `object` format
 * - `{ type: 'parse-error', message }`: mediainfo.js threw while parsing
 *
 * A failure to load mediainfo.js is not caught, so the parent gets an `error` event.
 */
const { parentPort, workerData } = require('worker_threads');
const mediaInfoFactory = require('mediainfo.js').default;

function readChunk(chunkSize, offset) {
  return new Promise((resolve) => {
    parentPort.once('message', resolve);
    parentPort.postMessage({ type: 'read', chunkSize, offset });
  });
}

async function main() {
  const mediaInfo = await mediaInfoFactory({ format: 'object' });
  parentPort.postMessage({ type: 'ready' });
  try {
    const result = await mediaInfo.analyzeData(workerData.fileSize, readChunk);
    parentPort.postMessage({ type: 'result', result });
  } catch (e) {
    const message = String(e instanceof Error ? e.message : e);
    parentPort.postMessage({ type: 'parse-error', message });
  }
}

main();
