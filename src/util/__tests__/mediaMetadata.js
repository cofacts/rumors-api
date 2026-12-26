import fs from 'fs';
import path from 'path';
import rollbar from 'rollbarInstance';
import {
  toAttachmentMetadata,
  probeAttachmentMetadata,
  probeAttachmentMetadataOrReport,
  MAX_PARSE_WORKERS,
  PARSE_TIME_LIMIT_MS,
  PROBE_ERROR,
  PROBE_RETRY_DELAY_MS,
  PROBE_TIME_LIMIT_MS,
} from '../mediaMetadata';

function videoResult({ general = {}, video } = {}) {
  const track = [
    { '@type': 'General', Format: 'MPEG-4', Duration: 55.3, ...general },
  ];
  if (video !== null)
    track.push({ '@type': 'Video', Width: 540, Height: 960, ...video });
  return { media: { track } };
}

describe('toAttachmentMetadata', () => {
  it('returns width, height and duration in milliseconds of a video', () => {
    expect(toAttachmentMetadata(videoResult(), 'video')).toEqual({
      width: 540,
      height: 960,
      duration: 55300,
    });
  });

  it.each(['90.000', '270.000', '-90.000', '-270'])(
    'swaps width and height when the rotation is %s',
    (Rotation) => {
      expect(
        toAttachmentMetadata(videoResult({ video: { Rotation } }), 'video')
      ).toEqual({ width: 960, height: 540, duration: 55300 });
    }
  );

  it.each(['0.000', '180.000', '-180'])(
    'keeps width and height when the rotation is %s',
    (Rotation) => {
      expect(
        toAttachmentMetadata(videoResult({ video: { Rotation } }), 'video')
      ).toEqual({ width: 540, height: 960, duration: 55300 });
    }
  );

  it('returns only width and height of an image', () => {
    const result = {
      media: {
        track: [
          { '@type': 'General', Format: 'JPEG' },
          { '@type': 'Image', Width: 1080, Height: 1350 },
        ],
      },
    };
    expect(toAttachmentMetadata(result, 'image')).toEqual({
      width: 1080,
      height: 1350,
    });
  });

  it('returns only duration of an audio', () => {
    const result = {
      media: {
        track: [
          { '@type': 'General', Format: 'MPEG-4', Duration: 1.5 },
          { '@type': 'Audio', Duration: 1.5 },
        ],
      },
    };
    expect(toAttachmentMetadata(result, 'audio')).toEqual({ duration: 1500 });
  });

  it('reports a file it does not recognize', () => {
    expect(
      toAttachmentMetadata(
        { media: { track: [{ '@type': 'General' }] } },
        'video'
      )
    ).toEqual({ error: { code: PROBE_ERROR.UNRECOGNIZED_FORMAT } });
    expect(toAttachmentMetadata({}, 'video')).toEqual({
      error: { code: PROBE_ERROR.UNRECOGNIZED_FORMAT },
    });
  });

  it('reports a file without a track of its type', () => {
    expect(toAttachmentMetadata(videoResult({ video: null }), 'video')).toEqual(
      { error: { code: PROBE_ERROR.NO_MEDIA_TRACK } }
    );
  });

  it('keeps the values it read, and reports the one that is missing', () => {
    expect(
      toAttachmentMetadata(
        videoResult({ general: { Duration: undefined } }),
        'video'
      )
    ).toEqual({
      width: 540,
      height: 960,
      error: { code: PROBE_ERROR.MISSING_DURATION },
    });
    expect(
      toAttachmentMetadata(
        videoResult({ video: { Width: undefined } }),
        'video'
      )
    ).toEqual({
      duration: 55300,
      error: { code: PROBE_ERROR.MISSING_DIMENSIONS },
    });
  });
});

describe('probeAttachmentMetadata', () => {
  /** A fake media entry whose GCS file is a local fixture */
  function fakeMediaEntry(fileName, type) {
    const content = fs.readFileSync(
      path.join(__dirname, '../__fixtures__', fileName)
    );
    const download = jest.fn(async ({ start, end }) => [
      content.subarray(start, end + 1),
    ]);
    return {
      id: 'hash',
      type,
      download,
      getFile: () => ({
        getMetadata: async () => [{ size: String(content.length) }],
        download,
      }),
    };
  }

  // 64 x 48, 2.5 seconds, rotated by 90 degrees (ffprobe reports rotation 90)
  it('reads a rotated video with range reads', async () => {
    const entry = fakeMediaEntry('video-rotated.mp4', 'video');
    expect(await probeAttachmentMetadata(entry)).toEqual({
      width: 48,
      height: 64,
      duration: 2500,
    });
    for (const [{ start, end }] of entry.download.mock.calls) {
      expect(start).toBeLessThanOrEqual(end);
    }
  });

  it('reads an image and an audio', async () => {
    expect(
      await probeAttachmentMetadata(fakeMediaEntry('image.jpg', 'image'))
    ).toEqual({ width: 40, height: 30 });
    expect(
      await probeAttachmentMetadata(fakeMediaEntry('audio.m4a', 'audio'))
    ).toEqual({ duration: 1500 });
  });

  it('reports a file that is not media', async () => {
    expect(
      await probeAttachmentMetadata(fakeMediaEntry('getAllDocs.js', 'video'))
    ).toEqual({ error: { code: PROBE_ERROR.UNRECOGNIZED_FORMAT } });
  });

  it('throws when reading GCS fails, so that nothing is stored', async () => {
    const entry = fakeMediaEntry('video-rotated.mp4', 'video');
    entry.download.mockRejectedValueOnce(new Error('503 Service Unavailable'));
    await expect(probeAttachmentMetadata(entry)).rejects.toThrow('503');
  });

  // The EXIF Model of this image, "X series", makes mediainfo.js loop forever
  it(
    'gives up on files that never finish parsing, without blocking other work',
    async () => {
      let ticks = 0;
      const interval = setInterval(() => ticks++, 100);
      try {
        const hanging = Array.from({ length: MAX_PARSE_WORKERS }, () =>
          probeAttachmentMetadata(
            fakeMediaEntry('exif-model-series-hang.jpg', 'image')
          )
        );
        // Waits for a worker, then gets its result
        const waiting = probeAttachmentMetadata(
          fakeMediaEntry('image.jpg', 'image')
        );

        for (const metadata of await Promise.all(hanging)) {
          expect(metadata).toEqual({
            error: {
              code: PROBE_ERROR.PARSE_FAILED,
              message: `Parsing exceeded ${PARSE_TIME_LIMIT_MS} ms`,
            },
          });
        }
        expect(await waiting).toEqual({ width: 40, height: 30 });
        // About one tick per 100ms; none would run if parsing blocked this thread
        expect(ticks).toBeGreaterThan(PARSE_TIME_LIMIT_MS / 100 / 2);
      } finally {
        clearInterval(interval);
      }
    },
    PARSE_TIME_LIMIT_MS * 4
  );

  it('frees the worker of a probe whose read never finishes', async () => {
    jest.useFakeTimers();
    try {
      const finishReads = [];
      const stalled = Array.from({ length: MAX_PARSE_WORKERS }, () => {
        const entry = fakeMediaEntry('image.jpg', 'image');
        let probe;
        const reading = new Promise((started) => {
          entry.download.mockImplementationOnce(
            () =>
              new Promise((resolve) => {
                finishReads.push(() => resolve([Buffer.alloc(0)]));
                started();
              })
          );
          probe = expect(probeAttachmentMetadata(entry)).rejects.toThrow(
            `Probing exceeded ${PROBE_TIME_LIMIT_MS} ms`
          );
        });
        return { reading, probe };
      });
      await Promise.all(stalled.map(({ reading }) => reading));
      const waiting = probeAttachmentMetadata(
        fakeMediaEntry('image.jpg', 'image')
      );

      await jest.advanceTimersByTimeAsync(PROBE_TIME_LIMIT_MS);
      await Promise.all(stalled.map(({ probe }) => probe));
      expect(await waiting).toEqual({ width: 40, height: 30 });

      // A read that finishes late starts no timer
      finishReads.forEach((finish) => finish());
      await jest.advanceTimersByTimeAsync(0);
      expect(jest.getTimerCount()).toBe(0);
    } finally {
      jest.useRealTimers();
    }
  });

  it(
    'does not count a slow read toward the time limit',
    async () => {
      const entry = fakeMediaEntry('image.jpg', 'image');
      const download = entry.download.getMockImplementation();
      entry.download.mockImplementationOnce(async (range) => {
        await new Promise((resolve) =>
          setTimeout(resolve, PARSE_TIME_LIMIT_MS + 500)
        );
        return download(range);
      });
      expect(await probeAttachmentMetadata(entry)).toEqual({
        width: 40,
        height: 30,
      });
    },
    PARSE_TIME_LIMIT_MS * 4
  );
});

describe('probeAttachmentMetadataOrReport', () => {
  /** A media entry whose probe gives `{ width: 40, height: 30 }` */
  function imageEntry(id = 'image-hash') {
    const content = fs.readFileSync(
      path.join(__dirname, '../__fixtures__', 'image.jpg')
    );
    const getMetadata = jest.fn(async () => [{ size: String(content.length) }]);
    return {
      id,
      type: 'image',
      getMetadata,
      getFile: () => ({
        getMetadata,
        download: async ({ start, end }) => [content.subarray(start, end + 1)],
      }),
    };
  }

  afterEach(() => jest.useRealTimers());

  it('resolves to the probed metadata', async () => {
    expect(await probeAttachmentMetadataOrReport(imageEntry())).toEqual({
      width: 40,
      height: 30,
    });
  });

  it('retries a temporary failure once', async () => {
    jest.useFakeTimers();
    const entry = imageEntry();
    entry.getMetadata.mockRejectedValueOnce(new Error('503'));

    const promise = probeAttachmentMetadataOrReport(entry);
    await jest.advanceTimersByTimeAsync(PROBE_RETRY_DELAY_MS);

    expect(await promise).toEqual({ width: 40, height: 30 });
    expect(entry.getMetadata).toHaveBeenCalledTimes(2);
    expect(rollbar.error).not.toHaveBeenCalled();
  });

  it('reports to Rollbar and resolves to null when the retry fails too', async () => {
    jest.useFakeTimers();
    const consoleError = jest
      .spyOn(console, 'error')
      .mockImplementation(() => {});
    const error = new Error('range read failed');
    const getMetadata = jest.fn().mockRejectedValue(error);
    const entry = {
      id: 'video-hash',
      type: 'video',
      getFile: () => ({ getMetadata }),
    };

    const promise = probeAttachmentMetadataOrReport(entry);
    await jest.advanceTimersByTimeAsync(PROBE_RETRY_DELAY_MS);

    expect(await promise).toBeNull();
    expect(getMetadata).toHaveBeenCalledTimes(2);
    expect(rollbar.error).toHaveBeenCalledWith(
      'Media metadata probe failed',
      error,
      { mediaEntryId: 'video-hash' }
    );
    consoleError.mockRestore();
  });
});
