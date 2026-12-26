// Makes sure that the check integration tests use on real Gemini transcripts tolerates
// wording differences, but not a transcript that is cut off, misses a long clause, or is
// about something else.
import {
  AUDIO_TEST_TRANSCRIPTS,
  MIN_TRANSCRIPT_COVERAGE,
} from 'graphql/__fixtures__/util/transcripts';
import { getTranscriptCoverage } from '../transcript';

const [AUDIO_TEXT] = AUDIO_TEST_TRANSCRIPTS;

describe('getTranscriptCoverage', () => {
  it.each([
    [
      'homophones, extra filler words',
      '嗯，就可以的话，能不能当作支持我一次， 帮我捧场一族我兼职网拍卖的叶黄素软糖， 然后一族有三包，含运费是1280， 因为我有一个小目标， 达到就会有额外的奖金， 然后我想要用这个奖金来送给家人一个礼物， 我现在就是只只差三族， 所以才希望你能够帮我一族就好了，可以吗？',
    ],
    [
      'price in Chinese numerals, extra words',
      '嗯，交流可以的话，能不能当作支持我一次，那帮我捧场一组我兼职网拍卖的叶黄素软糖，然后一组有三包，含运费是一二八零，因为我有一个小目标，达到就会有额外的奖金，然后我想要用这个奖金来送给家人一个礼物，我现在就是只只差三组，所以才希望你能够帮我一组就好了，可以吗？',
    ],
  ])('accepts real transcripts with %s', (_, transcript) => {
    expect(
      getTranscriptCoverage(transcript, AUDIO_TEST_TRANSCRIPTS)
    ).toBeGreaterThan(MIN_TRANSCRIPT_COVERAGE);
  });

  it('is 1 when only punctuation differs', () => {
    expect(
      getTranscriptCoverage(
        AUDIO_TEXT.replace(/，/g, '\n'),
        AUDIO_TEST_TRANSCRIPTS
      )
    ).toBe(1);
  });

  it.each([
    ['is empty', ''],
    [
      'is about something else',
      '薑是體內最佳除濕機，薑辣素促進血液循環，驅寒、暖身，提高代謝，達到瘦身效果，一天食用60克生薑，更可防止關節炎導致軟骨磨損，鳳梨酵素促進腸道健康，也有助減緩關節發炎。',
    ],
    ['stops before the end', AUDIO_TEXT.split('，').slice(0, 8).join('，')],
    ['misses the beginning', AUDIO_TEXT.split('，').slice(3).join('，')],
    // Close to the threshold
    [
      'misses a long clause',
      AUDIO_TEXT.replace('所以才希望你能夠幫我一組就好了', ''),
    ],
  ])('rejects a transcript that %s', (_, transcript) => {
    expect(
      getTranscriptCoverage(transcript, AUDIO_TEST_TRANSCRIPTS)
    ).toBeLessThan(MIN_TRANSCRIPT_COVERAGE);
  });
});
