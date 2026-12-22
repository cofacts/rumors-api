import { Storage } from '@google-cloud/storage';
import MockDate from 'mockdate';
import path from 'path';
import langfuse from 'util/langfuse';
import client from 'util/client';
import { getTranscriptCoverage } from 'util/transcript';

import {
  getAIResponse,
  createTranscript,
  uploadMediaAndWait,
  getRangeFieldParamFromArithmeticExpression,
} from '../util';
import {
  AUDIO_TEST_TRANSCRIPTS,
  MIN_TRANSCRIPT_COVERAGE,
  VIDEO_SUBTITLES_ONLY_TRANSCRIPTS,
} from '../__fixtures__/util/transcripts';

describe('getAIResponse', () => {
  const docId = 'get-ai-response-test';
  const ids = ['success-old', 'loading-new', 'error-new', 'loading-stale'];
  const index = (id, status, createdAt) =>
    client.index({
      index: 'airesponses',
      id,
      document: { docId, type: 'AI_REPLY', status, createdAt },
      refresh: 'true',
    });

  afterEach(async () => {
    await client.deleteByQuery({
      index: 'airesponses',
      query: { ids: { values: ids } },
      refresh: true,
    });
  });

  it('returns SUCCESS even if a newer LOADING response exists', async () => {
    await index('success-old', 'SUCCESS', new Date(Date.now() - 30_000));
    await index('loading-new', 'LOADING', new Date());

    expect(await getAIResponse({ type: 'AI_REPLY', docId })).toMatchObject({
      id: 'success-old',
      status: 'SUCCESS',
    });
  });

  it('ignores ERROR and stale LOADING responses', async () => {
    await index('error-new', 'ERROR', new Date());
    await index('loading-stale', 'LOADING', new Date(Date.now() - 120_000));

    expect(await getAIResponse({ type: 'AI_REPLY', docId })).toBe(null);
  });
});

describe('getRangeFieldParamFromArithmeticExpression', () => {
  it('processes complex range queries', () => {
    expect(
      getRangeFieldParamFromArithmeticExpression({
        GT: 3,
        LT: 4,
        LTE: 5,
        GTE: 6,
      })
    ).toMatchInlineSnapshot(`
      Object {
        "gt": 3,
        "gte": 6,
        "lt": 4,
        "lte": 5,
      }
    `);
  });
  it('processes dates', () => {
    expect(
      getRangeFieldParamFromArithmeticExpression({
        GTE: 'now-1d/d',
        LT: 'now/d',
      })
    ).toMatchInlineSnapshot(`
      Object {
        "gte": "now-1d/d",
        "lt": "now/d",
      }
    `);
  });
  it('EQ overrides all', () => {
    expect(
      getRangeFieldParamFromArithmeticExpression({
        EQ: 0, // This should override others
        GT: 3,
        LTE: 4,
      })
    ).toMatchInlineSnapshot(`
      Object {
        "gte": 0,
        "lte": 0,
      }
    `);
  });
});

if (process.env.GCS_BUCKET_NAME) {
  describe('createTranscript', () => {
    const storage = new Storage();
    const bucket = storage.bucket(process.env.GCS_BUCKET_NAME);
    const FIXTURES = [
      'ocr-test.jpg',
      'audio-test.m4a',
      'video-subtitles-only.mp4',
      'video-complex.mp4',
    ];
    let FIXTURES_URLS = {};

    // Upload file to public GCS bucket so that APIs can access them
    beforeAll(async () => {
      FIXTURES_URLS = (
        await Promise.all(
          FIXTURES.map(async (filename) =>
            bucket
              .upload(path.join(__dirname, '../__fixtures__/util/', filename), {
                destination: `transcript-test/${filename}`,
              })
              .then(([file]) => file.publicUrl())
          )
        )
      ).reduce((map, publicUrl, i) => {
        map[FIXTURES[i]] = publicUrl;
        return map;
      }, {});
    }, 40 * 1000);

    afterAll(async () => {
      try {
        // Tests delete their airesponses inline, but a failed assertion skips
        // that. Sweep what these tests may leave so it can't leak into suites
        // that run later (e.g. ListAIResponses).
        await client.indices.refresh({ index: 'airesponses' });
        await client.deleteByQuery({
          index: 'airesponses',
          refresh: true,
          conflicts: 'proceed',
          query: {
            bool: {
              filter: [{ terms: { type: ['TRANSCRIPT', 'EMBEDDING'] } }],
              should: [
                {
                  bool: {
                    filter: [
                      { term: { userId: 'foo' } },
                      { term: { appId: 'WEBSITE' } },
                    ],
                  },
                },
                {
                  bool: {
                    filter: [
                      { term: { userId: 'user-id' } },
                      { term: { appId: 'app-id' } },
                    ],
                  },
                },
              ],
              minimum_should_match: 1,
            },
          },
        });
      } finally {
        await langfuse.shutdownAsync();
      }
    });

    it('creates error when file format is not supported', async () => {
      MockDate.set(1602288000000);
      const { id: aiResponseId, ...aiResponse } = await createTranscript(
        {
          id: 'foo',
          type: 'file',
        },
        null,
        { id: 'foo', appId: 'WEBSITE' }
      );
      MockDate.reset();

      expect(aiResponse).toMatchInlineSnapshot(`
        Object {
          "appId": "WEBSITE",
          "createdAt": "2020-10-10T00:00:00.000Z",
          "docId": "foo",
          "status": "ERROR",
          "text": "Error: Type file not supported",
          "type": "TRANSCRIPT",
          "updatedAt": "2020-10-10T00:00:00.000Z",
          "userId": "foo",
        }
      `);

      // Cleanup
      await client.delete({
        index: 'airesponses',
        id: aiResponseId,
      });
    });

    it('does OCR', async () => {
      const {
        id: aiResponseId,
        // eslint-disable-next-line no-unused-vars
        createdAt,
        // eslint-disable-next-line no-unused-vars
        updatedAt,
        text,
        ...aiResponse
      } = await createTranscript(
        {
          id: 'foo',
          type: 'image',
        },
        await uploadMediaAndWait({
          mediaUrl: FIXTURES_URLS['ocr-test.jpg'],
          articleType: 'IMAGE',
          user: { id: 'user-id', appId: 'app-id' },
        }),
        { id: 'user-id', appId: 'app-id' }
      );

      // Expect some keywords are identified.
      // The whole text are not always 100% identical, but these keywords should be always included.
      expect(text).toMatch(/^排/);
      expect(text).toMatch(/德國醫學博士艾倫斯特發現/);
      expect(text).toMatch(/汗也具有調節體溫的重要作用/);
      expect(aiResponse).toMatchInlineSnapshot(`
        Object {
          "appId": "app-id",
          "docId": "foo",
          "status": "SUCCESS",
          "type": "TRANSCRIPT",
          "userId": "user-id",
        }
      `);

      // Cleanup
      await client.delete({
        index: 'airesponses',
        id: aiResponseId,
      });
    }, 60000);

    it('does transcript for audio', async () => {
      const {
        id: aiResponseId,
        // eslint-disable-next-line no-unused-vars
        createdAt,
        // eslint-disable-next-line no-unused-vars
        updatedAt,
        text,
        usage,
        ...aiResponse
      } = await createTranscript(
        {
          id: 'direct-sales',
          type: 'audio',
        },
        await uploadMediaAndWait({
          mediaUrl: FIXTURES_URLS['audio-test.m4a'],
          articleType: 'AUDIO',
          user: { id: 'user-id', appId: 'app-id' },
        }),
        { id: 'user-id', appId: 'app-id' }
      );

      expect(aiResponse).toMatchInlineSnapshot(`
        Object {
          "appId": "app-id",
          "docId": "direct-sales",
          "status": "SUCCESS",
          "type": "TRANSCRIPT",
          "userId": "user-id",
        }
      `);

      expect(usage).not.toBe(undefined);

      // The text differs a bit every time, but most of what is said should be there
      expect(
        getTranscriptCoverage(text, AUDIO_TEST_TRANSCRIPTS)
      ).toBeGreaterThan(MIN_TRANSCRIPT_COVERAGE);

      // Key facts that should be always included.
      // Gemini sometimes puts a space between every character.
      const textWithoutSpaces = text.replace(/\s/g, '');
      expect(textWithoutSpaces).toMatch(
        /賣的葉黃[素樹]軟糖|卖的叶黄[素树]软糖/
      );
      // Gemini may write the price in Arabic or Chinese numerals.
      expect(textWithoutSpaces).toMatch(
        /含[運运][費费]是(1,?280|一二八[零〇]|一千二百八十)/
      );
      expect(textWithoutSpaces).toMatch(
        /達到就會有額外的獎金|达到就会有额外的奖金/
      );

      // Cleanup
      await client.delete({
        index: 'airesponses',
        id: aiResponseId,
      });
    }, 60000);

    it('does transcript for text-only video', async () => {
      const {
        id: aiResponseId,
        // eslint-disable-next-line no-unused-vars
        createdAt,
        // eslint-disable-next-line no-unused-vars
        updatedAt,
        // eslint-disable-next-line no-unused-vars
        usage,
        text,
        ...aiResponse
      } = await createTranscript(
        {
          id: 'ginger',
          type: 'video',
        },
        await uploadMediaAndWait({
          mediaUrl: FIXTURES_URLS['video-subtitles-only.mp4'],
          articleType: 'VIDEO',
          user: { id: 'user-id', appId: 'app-id' },
        }),
        { id: 'user-id', appId: 'app-id' }
      );

      expect(aiResponse).toMatchInlineSnapshot(`
        Object {
          "appId": "app-id",
          "docId": "ginger",
          "status": "SUCCESS",
          "type": "TRANSCRIPT",
          "userId": "user-id",
        }
      `);

      // Gemini may skip one of the short captions, but most of the subtitles should be there
      expect(
        getTranscriptCoverage(text, VIDEO_SUBTITLES_ONLY_TRANSCRIPTS)
      ).toBeGreaterThan(MIN_TRANSCRIPT_COVERAGE);

      // Key subtitles that should be always included.
      expect(text).toMatch(/薑是體內最佳除濕機/);
      expect(text).toMatch(/6(?:周|週)減緩40%疼痛/);
      expect(text).toMatch(/好口味雙倍照顧關節/);

      // Cleanup
      await client.delete({
        index: 'airesponses',
        id: aiResponseId,
      });
    }, 120000);

    it('does transcript for complex video', async () => {
      const {
        id: aiResponseId,
        // eslint-disable-next-line no-unused-vars
        createdAt,
        // eslint-disable-next-line no-unused-vars
        updatedAt,
        // eslint-disable-next-line no-unused-vars
        usage,
        text,
        ...aiResponse
      } = await createTranscript(
        {
          id: 'tiktok',
          type: 'video',
        },
        await uploadMediaAndWait({
          mediaUrl: FIXTURES_URLS['video-complex.mp4'],
          articleType: 'VIDEO',
          user: { id: 'user-id', appId: 'app-id' },
        }),
        { id: 'user-id', appId: 'app-id' }
      );

      expect(aiResponse).toMatchInlineSnapshot(`
        Object {
          "appId": "app-id",
          "docId": "tiktok",
          "status": "SUCCESS",
          "type": "TRANSCRIPT",
          "userId": "user-id",
        }
      `);

      // Traditional / Simplified Chinese is not stable
      try {
        expect(text).toMatch(/教你秒变|教你秒變/);
        expect(text).toMatch(/失踪人口|失蹤人口/);
        expect(text).toMatch(/就会变成空号|就會變成空號/);
        expect(text).toMatch(/你学会了吗|你學會了嗎/);
      } finally {
        // Cleanup
        await client.delete({
          index: 'airesponses',
          id: aiResponseId,
        });
      }
    }, 120000);
  });
}
