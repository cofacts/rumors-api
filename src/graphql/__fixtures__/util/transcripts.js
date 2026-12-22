// What is said or displayed in the media files in this directory.
// Use with getTranscriptCoverage() in test/util/transcript.

/**
 * The lowest coverage to accept. In 70 integration test runs (Oct - Dec 2026), the
 * transcripts of the files below scored 0.94 or above.
 */
export const MIN_TRANSCRIPT_COVERAGE = 0.9;

/** audio-test.m4a. Gemini writes in either Traditional or Simplified Chinese. */
export const AUDIO_TEST_TRANSCRIPTS = [
  '可以的話，能不能當作支持我一次，幫我捧場一組我兼職網拍賣的葉黃素軟糖，然後一組有三包，含運費是1280，因為我有個小目標，達到就會有額外的獎金，然後我想要用這個獎金來送給家人一個禮物，我現在就是只差三組，所以才希望你能夠幫我一組就好了，可以嗎？',
  '可以的话，能不能当作支持我一次，帮我捧场一组我兼职网拍卖的叶黄素软糖，然后一组有三包，含运费是1280，因为我有个小目标，达到就会有额外的奖金，然后我想要用这个奖金来送给家人一个礼物，我现在就是只差三组，所以才希望你能够帮我一组就好了，可以吗？',
];

/** video-subtitles-only.mp4, without the footnote and the credits */
export const VIDEO_SUBTITLES_ONLY_TRANSCRIPTS = [
  `生薑抗關節炎，防軟骨磨損
薑是體內最佳除濕機
薑辣素促進血液循環，驅寒、暖身
提高代謝，達到瘦身效果
嫩薑切塊
鳳梨切塊
薑、鳳梨放入罐中
加入果醋
加入乾淨過濾水
薑辣素還可抗發炎，減緩關節炎疼痛
冷藏醃漬
1天食用60克生薑，更可防止關節炎導致軟骨磨損
研究發現退化性關節炎患者攝取薑萃取物，6周減緩40%疼痛
鳳梨酵素促進腸道健康，也有助減緩關節發炎
鳳梨香甜，生薑脆口，好口味雙倍照顧關節！`,
];
