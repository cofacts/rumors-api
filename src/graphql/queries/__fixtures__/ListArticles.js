import { queryVector, vectorWithSimilarity } from 'util/vectors';

const fixtures = {
  '/articles/doc/listArticleTest1': {
    userId: 'user1',
    appId: 'app1',
    replyRequestCount: 2,
    normalArticleReplyCount: 2,
    normalArticleCategoryCount: 2,
    updatedAt: 1,
    createdAt: '2020-02-03T00:00:00.000Z',
    text: `
      憶昔封書與君夜，金鑾殿後欲明天。今夜封書在何處？廬山庵裏曉燈前。籠鳥檻猿俱未死，人間相見是何年？

      微之，微之！此夕此心，君知之乎！
    `,
    articleReplies: [
      {
        replyType: 'NOT_RUMOR',
        status: 'NORMAL',
        createdAt: '2020-02-08T15:11:04.472Z',
        updatedAt: '2020-02-08T15:11:04.472Z',
        userId: 'user1',
        appId: 'WEBSITE',
        positiveFeedbackCount: 1,
        negativeFeedbackCount: 0,
      },
      {
        replyType: 'NOT_ARTICLE',
        status: 'NORMAL',
        createdAt: '2020-02-05T14:41:19.044Z',
        updatedAt: '2020-02-05T14:41:19.044Z',
        positiveFeedbackCount: 0,
        negativeFeedbackCount: 1,
      },
    ],
    articleCategories: [
      {
        categoryId: 'category1',
        status: 'NORMAL',
        positiveFeedbackCount: 0,
        negativeFeedbackCount: 0,
      },
      {
        categoryId: 'category-author-1',
        status: 'NORMAL',
        positiveFeedbackCount: 1,
        negativeFeedbackCount: 0,
      },
    ],
    contributors: [
      {
        userId: 'user1',
        appId: 'WEBSITE',
        updatedAt: '2020-02-05T14:41:19.044Z',
      },
      {
        userId: 'user2',
        appId: 'WEBSITE',
        updatedAt: '2020-02-09T14:41:19.044Z',
      },
      {
        userId: 'user3',
        appId: 'WEBSITE',
        updatedAt: '2020-02-08T14:41:19.044Z',
      },
      {
        userId: 'user4',
        appId: 'WEBSITE',
        updatedAt: '2020-02-07T14:41:19.044Z',
      },
    ],
    attachmentUrl: '',
    attachmentHash: '',
    articleType: 'TEXT',
    status: 'NORMAL',
  },
  '/articles/doc/listArticleTest2': {
    userId: 'user1',
    appId: 'app1',
    replyRequestCount: 1,
    normalArticleReplyCount: 1,
    normalArticleCategoryCount: 2,
    updatedAt: 2,
    createdAt: '2020-02-05T00:00:00.000Z',
    text: '臣亮言：先帝創業未半，而中道崩殂。今天下三分，益州 疲弊，此誠危急存亡之秋也。',
    articleReplies: [
      {
        replyType: 'RUMOR',
        status: 'NORMAL',
        createdAt: '2020-02-09T15:11:04.472Z',
        updatedAt: '2020-02-09T15:11:04.472Z',
        positiveFeedbackCount: 0,
        negativeFeedbackCount: 0,
      },
      {
        // Deleted article replies are not taken into account for createdAt and feedbacks
        replyType: 'NOT_RUMOR',
        status: 'DELETED',
        createdAt: '2020-02-15T15:11:04.472Z',
        updatedAt: '2020-02-16T15:11:04.472Z',
        userId: 'user1',
        appId: 'WEBSITE',
        positiveFeedbackCount: 3,
        negativeFeedbackCount: 0,
      },
      {
        // Deleted article replies are not taken into account for createdAt and feedbacks
        replyType: 'OPINIONATED',
        status: 'DELETED',
        createdAt: '2020-02-04T15:11:04.472Z',
        updatedAt: '2020-02-04T15:11:04.472Z',
        positiveFeedbackCount: 3,
        negativeFeedbackCount: 0,
      },
    ],
    articleCategories: [
      {
        categoryId: 'category1',
        status: 'NORMAL',
        positiveFeedbackCount: 0,
        negativeFeedbackCount: 0,
      },
      {
        categoryId: 'category-author-2',
        status: 'NORMAL',
        positiveFeedbackCount: 0,
        negativeFeedbackCount: 0,
      },
    ],
    contributors: [
      {
        userId: 'user1',
        appId: 'WEBSITE',
        updatedAt: '2020-02-04T15:11:04.472Z',
      },
    ],
    attachmentUrl: '',
    attachmentHash: '',
    articleType: 'TEXT',
    status: 'NORMAL',
  },
  '/articles/doc/listArticleTest3': {
    userId: 'user2',
    appId: 'app1',
    replyRequestCount: 0,
    normalArticleReplyCount: 0,
    updatedAt: 3,
    createdAt: '2020-02-06T00:00:00.000Z',
    text: '人生幾何，離闊如此！況以膠漆之心，置於胡越之身，進不得相合，退不能相忘，牽攣乖隔，各欲白首。',
    articleReplies: [],
    articleCategories: [
      {
        // Ineffective articleCategory since it's deleted
        categoryId: 'category1',
        status: 'DELETED',
        positiveFeedbackCount: 1,
        negativeFeedbackCount: 0,
      },
    ],
    attachmentUrl: '',
    attachmentHash: '',
    articleType: 'TEXT',
    status: 'NORMAL',
  },
  '/articles/doc/listArticleTest4': {
    userId: 'user2',
    appId: 'app1',
    replyRequestCount: 0,
    normalArticleReplyCount: 3,
    updatedAt: 4,
    createdAt: '2020-02-07T00:00:00.000Z',
    text: '我好餓 http://gohome.com',
    hyperlinks: [
      {
        url: 'http://gohome.com',
        normalizedUrl: 'http://gohome.com/',
        title: '馮諼很餓',
        summary:
          '居有頃，倚柱彈其劍，歌曰：「長鋏歸來乎！食無魚。」左右以告。孟嘗君曰：「食之，比門下之客。」',
      },
      {
        url: 'http://qoo.com',
        normalizedUrl: 'http://qoo.com/',
        title: '出師表',
        summary: '今天下三分，益州 疲弊，此誠危急存亡之秋也。',
      },
      {
        url: 'http://boo.com',
        normalizedUrl: 'http://boo.com/',
        title: 'title should not match.',
        summary: 'summary should not match.',
      },
    ],
    articleReplies: [
      {
        replyType: 'OPINIONATED',
        status: 'NORMAL',
        createdAt: '2020-02-11T15:11:04.472Z',
        updatedAt: '2020-02-11T15:11:04.472Z',
        positiveFeedbackCount: 10,
        negativeFeedbackCount: 11,
      },
      {
        replyType: 'NOT_ARTICLE',
        status: 'NORMAL',
        createdAt: '2020-02-10T15:11:04.472Z',
        updatedAt: '2020-02-10T15:11:04.472Z',
        positiveFeedbackCount: 5,
        negativeFeedbackCount: 7,
      },
      {
        replyType: 'NOT_ARTICLE',
        status: 'NORMAL',
        createdAt: '2020-02-09T15:11:04.472Z',
        updatedAt: '2020-02-09T15:11:04.472Z',
        positiveFeedbackCount: 3,
        negativeFeedbackCount: 4,
      },
    ],
    articleCategories: [
      {
        // Ineffective articleCategory since it has more negative feedback
        categoryId: 'category1',
        status: 'NORMAL',
        positiveFeedbackCount: 0,
        negativeFeedbackCount: 1,
      },
    ],
    attachmentUrl: '',
    attachmentHash: '',
    articleType: 'TEXT',
    status: 'NORMAL',
  },
  '/articles/doc/listArticleTest5': {
    userId: 'user1',
    appId: 'app1',
    replyRequestCount: 2,
    normalArticleReplyCount: 2,
    normalArticleCategoryCount: 2,
    updatedAt: 1,
    createdAt: '2020-02-08T00:00:00.000Z',
    text: '',
    articleReplies: [],
    articleCategories: [],
    attachmentUrl: 'http://foo/image.jpeg',
    attachmentHash: 'ffff8000',
    articleType: 'IMAGE',
    status: 'NORMAL',
  },
  '/articles/doc/listArticleTest6': {
    userId: 'user1',
    appId: 'app1',
    replyRequestCount: 0,
    normalArticleReplyCount: 0,
    normalArticleCategoryCount: 0,
    updatedAt: 1,
    createdAt: '2020-02-09T00:00:00.000Z',
    text: '微之，微之！此夕此心，君知之乎！', // indexed transcript
    articleReplies: [],
    articleCategories: [],
    attachmentUrl: 'http://foo/image2.jpeg',
    attachmentHash: 'ffff8001',
    articleType: 'IMAGE',
    status: 'NORMAL',
  },
  '/articles/doc/listArticleTest7': {
    userId: 'user1',
    appId: 'app1',
    replyRequestCount: 0,
    normalArticleReplyCount: 0,
    normalArticleCategoryCount: 0,
    updatedAt: 1,
    createdAt: '2020-02-10T00:00:00.000Z',
    text: '',
    articleReplies: [],
    articleCategories: [],
    attachmentUrl: 'http://foo/audio.mp3',
    attachmentHash: 'ffff8002',
    articleType: 'AUDIO',
    status: 'NORMAL',
  },
  // Blocked article, does not appear in ListArticles by default
  //
  '/articles/doc/blockedArticle': {
    userId: 'malicious-user',
    appId: 'app1',
    replyRequestCount: 0,
    normalArticleReplyCount: 0,
    normalArticleCategoryCount: 0,
    updatedAt: 1,
    createdAt: '2020-02-10T00:00:00.000Z',
    text: '這是一則二次詐騙訊息，由同一位 LINE 使用者不斷推送',
    articleReplies: [],
    articleCategories: [],
    attachmentUrl: 'http://foo/audio.mp3',
    attachmentHash: 'ffff8002',
    articleType: 'TEXT',
    status: 'BLOCKED',
  },
  '/categories/doc/category1': {
    title: '文言文',
    description: '就是文言文',
  },
  '/categories/doc/category-author-1': {
    title: '白居易',
    description: '白居易，字樂天',
  },
  '/categories/doc/category-author-2': {
    title: '諸葛亮',
    description: '諸葛亮，字孔明',
  },
  '/urls/doc/gohome': {
    url: 'http://gohome.com/',
    title: '馮諼很餓',
    summary:
      '居有頃，倚柱彈其劍，歌曰：「長鋏歸來乎！食無魚。」左右以告。孟嘗君曰：「食之，比門下之客。」',
    topImageUrl: 'http://gohome.com/image.jpg',
  },
  '/urls/doc/biau': {
    url: 'http://出師表.com/',
    title: '出師表',
    summary:
      '臣亮言：先帝創業未半，而中道崩殂。今天下三分，益州 疲弊，此誠危急存亡之秋也。',
    topImageUrl: 'http://出師表.com/image.jpg',
  },
  '/users/doc/user1': {
    name: 'user1',
  },
  '/analytics/doc/article_listArticleTest1_2020-01-02': {
    date: '2020-01-02',
    docId: 'listArticleTest1',
    type: 'article',
    stats: { webVisit: 30, webUser: 19, lineVisit: 7, lineUser: 5 },
  },
  '/analytics/doc/article_listArticleTest1_2020-01-03': {
    date: '2020-01-03',
    docId: 'listArticleTest1',
    type: 'article',
    stats: { webVisit: 26, webUser: 18, lineVisit: 7, lineUser: 1 },
  },
  '/analytics/doc/article_listArticleTest1_2020-01-04': {
    date: '2020-01-04',
    docId: 'listArticleTest1',
    type: 'article',
    stats: { webVisit: 15, webUser: 6 },
  },
  '/analytics/doc/article_listArticleTest1_2020-01-05': {
    date: '2020-01-05',
    docId: 'listArticleTest1',
    type: 'article',
    stats: { webVisit: 44, webUser: 37, lineVisit: 15, lineUser: 9 },
  },
  '/analytics/doc/article_listArticleTest2_2020-01-02': {
    date: '2020-01-02',
    docId: 'listArticleTest2',
    type: 'article',
    stats: { webVisit: 22, webUser: 5, lineVisit: 5, lineUser: 1 },
  },
  '/analytics/doc/article_listArticleTest2_2020-01-03': {
    date: '2020-01-03',
    docId: 'listArticleTest2',
    type: 'article',
    stats: { webVisit: 21, webUser: 6, lineVisit: 2, lineUser: 1 },
  },
  '/analytics/doc/article_listArticleTest2_2020-01-04': {
    date: '2020-01-04',
    docId: 'listArticleTest2',
    type: 'article',
    stats: { webVisit: 15, webUser: 7, lineVisit: 15, lineUser: 9 },
  },
  '/analytics/doc/article_listArticleTest2_2020-01-05': {
    date: '2020-01-05',
    docId: 'listArticleTest2',
    type: 'article',
    stats: { webVisit: 44, webUser: 37 },
  },
  '/cooccurrences/doc/co1': {
    userId: 'test',
    appId: 'test',
    articleIds: ['listArticleTest1', 'listArticleTest2'],
  },
};

export default fixtures;

// Legacy text article that predates the attachmentHash field (the field is absent, not '').
// It shares listArticleTest6's text, so the media search for listArticleTest6 hits it via the transcript.
// Loaded only in the test that needs it, to keep other snapshots unaffected.
//
export const noAttachmentHashFixtures = {
  '/articles/doc/listArticleNoAttachmentHash': {
    userId: 'user1',
    appId: 'app1',
    replyRequestCount: 0,
    normalArticleReplyCount: 0,
    normalArticleCategoryCount: 0,
    updatedAt: 1,
    createdAt: '2020-02-11T00:00:00.000Z',
    text: fixtures['/articles/doc/listArticleTest6'].text,
    articleReplies: [],
    articleCategories: [],
    articleType: 'TEXT',
    status: 'NORMAL',
  },
};

// The fixtures below are loaded only in the kNN tests that need them, to keep
// the snapshots of the default fixtures unaffected.

// Embeddings made before, read by the kNN retriever tests: for media that cannot
// be uploaded, and for a query text when not logged in.
//
export const knnRetrieverFixtures = {
  '/airesponses/doc/knn-media-reuse': {
    type: 'EMBEDDING',
    docId: 'media-hash-reuse@gemini-embedding-2/768/raw-v1',
    status: 'SUCCESS',
    createdAt: '2026-01-01T00:00:00.000Z',
    request: 'gemini-embedding-2/768/raw-v1',
    embeddings: [{ vector: [0.9, 0.8, 0.7] }],
  },
  '/airesponses/doc/knn-query-text-reuse': {
    type: 'EMBEDDING',
    docId:
      'query-text:cached query@gemini-embedding-2/768/query-similarity-prefix-v1',
    status: 'SUCCESS',
    createdAt: '2026-01-01T00:00:00.000Z',
    request: 'gemini-embedding-2/768/query-similarity-prefix-v1',
    embeddings: [{ vector: [0.6, 0.5, 0.4] }],
  },
};

export const knnHighlightFixtures = {
  // Matches the query both by BM25 and by kNN
  '/articles/doc/knnHighlightBoth': {
    status: 'NORMAL',
    text: 'kiwifruit smoothie recipe with banana',
    createdAt: '2020-02-03T00:00:00.000Z',
    hyperlinks: [
      {
        url: 'http://kiwi.example.com',
        normalizedUrl: 'http://kiwi.example.com/',
        title: 'Best kiwifruit smoothie',
        summary: 'A summary',
      },
    ],
    embeddings: [{ vector: vectorWithSimilarity(1) }],
  },
  // Matches the query by kNN only
  '/articles/doc/knnHighlightSemantic': {
    status: 'NORMAL',
    text: 'tropical fruit beverage',
    createdAt: '2020-02-03T00:00:00.000Z',
    embeddings: [{ vector: vectorWithSimilarity(0.95) }],
  },
  // Matches the query by BM25 only
  '/articles/doc/knnHighlightFar': {
    status: 'NORMAL',
    text: 'kiwifruit smoothie recipe',
    createdAt: '2020-02-03T00:00:00.000Z',
    embeddings: [{ vector: vectorWithSimilarity(0) }],
  },
};

export const knnPageFixtures = {
  '/articles/doc/knnPage1': {
    status: 'NORMAL',
    text: 'durian milkshake',
    createdAt: '2020-02-04T00:00:04.000Z',
    embeddings: [{ vector: vectorWithSimilarity(1) }],
  },
  '/articles/doc/knnPage2': {
    status: 'NORMAL',
    text: 'mango lassi',
    createdAt: '2020-02-04T00:00:03.000Z',
    embeddings: [{ vector: vectorWithSimilarity(0.95) }],
  },
  '/articles/doc/knnPage3': {
    status: 'NORMAL',
    text: 'papaya juice',
    createdAt: '2020-02-04T00:00:02.000Z',
    embeddings: [{ vector: vectorWithSimilarity(0.9) }],
  },
  // Not similar enough to the query vector
  '/articles/doc/knnPageFar': {
    status: 'NORMAL',
    text: 'car insurance',
    createdAt: '2020-02-04T00:00:01.000Z',
    embeddings: [{ vector: vectorWithSimilarity(0) }],
  },
};

// Text search "durian mooncake festival" with kNN similarity 0.8. The more
// similar the vector, the less the keywords match, so that the order of the
// results tells whether BM25 or kNN decides it.
//
export const knnRankingFixtures = {
  // Matches all keywords, repeatedly in a short text; least similar of the kNN matches.
  '/articles/doc/knnRankStrongKeyword': {
    status: 'NORMAL',
    articleType: 'TEXT',
    text: 'Durian mooncake festival! Durian mooncake sold out at the festival.',
    createdAt: '2020-02-05T00:00:00.000Z',
    embeddings: [{ vector: vectorWithSimilarity(0.85) }],
  },
  // Matches all keywords once in a long text, thus lower BM25 score.
  '/articles/doc/knnRankWeakKeyword': {
    status: 'NORMAL',
    articleType: 'TEXT',
    text:
      'The night market by the river opens every weekend with food stalls, ' +
      'street music, lanterns and games for children, and this year there ' +
      'is a durian stall, a mooncake stall and a small festival stage too.',
    createdAt: '2020-02-05T00:00:00.000Z',
    embeddings: [{ vector: vectorWithSimilarity(0.95) }],
  },
  // Matches no keywords; most similar.
  '/articles/doc/knnRankNoKeyword': {
    status: 'NORMAL',
    articleType: 'TEXT',
    text: 'Lunar calendar celebration with pastries',
    createdAt: '2020-02-05T00:00:00.000Z',
    embeddings: [{ vector: vectorWithSimilarity(0.99) }],
  },
  // Matches neither.
  '/articles/doc/knnRankFar': {
    status: 'NORMAL',
    articleType: 'TEXT',
    text: 'Car insurance premium',
    createdAt: '2020-02-05T00:00:00.000Z',
    embeddings: [{ vector: vectorWithSimilarity(0.1) }],
  },
  // Matches all keywords, but slightly below the similarity threshold.
  '/articles/doc/knnRankBelowThreshold': {
    status: 'NORMAL',
    articleType: 'TEXT',
    text: 'Durian mooncake festival',
    createdAt: '2020-02-05T00:00:00.000Z',
    embeddings: [{ vector: vectorWithSimilarity(0.75) }],
  },
  // Matches no keywords, and slightly below the similarity threshold.
  // (Above it if the threshold were on kNN _score, (1 + cosine) / 2 = 0.875.)
  '/articles/doc/knnRankNoKeywordBelowThreshold': {
    status: 'NORMAL',
    articleType: 'TEXT',
    text: 'Harvest moon gathering with relatives',
    createdAt: '2020-02-05T00:00:00.000Z',
    embeddings: [{ vector: vectorWithSimilarity(0.75) }],
  },
};

// Media search with kNN similarity 0.8, not logged in. The transcript and
// embedding of the media are made before.
//
export const knnMediaRankingFixtures = {
  '/airesponses/doc/knn-media-rank-transcript': {
    type: 'TRANSCRIPT',
    docId: 'knn-media-rank-hash',
    status: 'SUCCESS',
    text: 'Typhoon evacuation shelter announcement',
    createdAt: '2026-01-01T00:00:00.000Z',
  },
  '/airesponses/doc/knn-media-rank-embedding': {
    type: 'EMBEDDING',
    docId: 'knn-media-rank-hash@gemini-embedding-2/768/raw-v1',
    status: 'SUCCESS',
    request: 'gemini-embedding-2/768/raw-v1',
    embeddings: [{ vector: queryVector }],
    createdAt: '2026-01-01T00:00:00.000Z',
  },
  // Matches the transcript; less similar.
  '/articles/doc/knnMediaRankTranscript': {
    status: 'NORMAL',
    articleType: 'IMAGE',
    attachmentHash: 'knn-media-rank-other-hash-1',
    text: 'Typhoon evacuation shelter announcement from the city government',
    createdAt: '2020-02-05T00:00:00.000Z',
    embeddings: [{ vector: vectorWithSimilarity(0.9) }],
  },
  // Does not match the transcript; more similar.
  '/articles/doc/knnMediaRankNoTranscript': {
    status: 'NORMAL',
    articleType: 'IMAGE',
    attachmentHash: 'knn-media-rank-other-hash-2',
    text: 'A cat sleeping on the sofa',
    createdAt: '2020-02-05T00:00:00.000Z',
    embeddings: [{ vector: vectorWithSimilarity(0.99) }],
  },
  // Matches neither.
  '/articles/doc/knnMediaRankFar': {
    status: 'NORMAL',
    articleType: 'IMAGE',
    attachmentHash: 'knn-media-rank-other-hash-3',
    text: 'Stock market news',
    createdAt: '2020-02-05T00:00:00.000Z',
    embeddings: [{ vector: vectorWithSimilarity(0.1) }],
  },
};

// Text search with kNN per doc type. More text docs than KNN_K (100) are
// closer to the query than the video and the image, so these only come up
// when kNN is taken per doc type. The bulk docs have no `text`, so that they do
// not skew BM25 statistics of other tests (deleted docs count until a merge).
//
export const knnMediaTypeFixtures = {
  ...Object.fromEntries(
    Array.from({ length: 105 }, (_, i) => [
      `/articles/doc/knnMediaTypeText${i}`,
      {
        status: 'NORMAL',
        articleType: 'TEXT',
        createdAt: '2020-02-05T00:00:00.000Z',
        embeddings: [{ vector: vectorWithSimilarity(0.9) }],
      },
    ])
  ),
  ...Object.fromEntries(
    Array.from({ length: 105 }, (_, i) => [
      `/articles/doc/knnMediaTypeBlockedText${i}`,
      {
        status: 'BLOCKED',
        articleType: 'TEXT',
        createdAt: '2020-02-05T00:00:00.000Z',
        embeddings: [{ vector: vectorWithSimilarity(0.95) }],
      },
    ])
  ),
  // Closer than the normal text docs above but further than the blocked ones;
  // only found when blocked docs do not take up the k nearest.
  '/articles/doc/knnMediaTypeNormalText': {
    status: 'NORMAL',
    articleType: 'TEXT',
    text: 'Unrelated sentence, normal',
    createdAt: '2020-02-05T00:00:00.000Z',
    embeddings: [{ vector: vectorWithSimilarity(0.92) }],
  },
  '/articles/doc/knnMediaTypeVideo': {
    status: 'NORMAL',
    articleType: 'VIDEO',
    text: '',
    attachmentHash: 'knn-media-type-video',
    createdAt: '2020-02-05T00:00:00.000Z',
    embeddings: [{ vector: vectorWithSimilarity(0.75) }],
  },
  '/articles/doc/knnMediaTypeImage': {
    status: 'NORMAL',
    articleType: 'IMAGE',
    text: '',
    attachmentHash: 'knn-media-type-image',
    createdAt: '2020-02-05T00:00:00.000Z',
    embeddings: [{ vector: vectorWithSimilarity(0.76) }],
  },
  // Below the threshold.
  '/articles/doc/knnMediaTypeFarVideo': {
    status: 'NORMAL',
    articleType: 'VIDEO',
    text: '',
    attachmentHash: 'knn-media-type-far-video',
    createdAt: '2020-02-05T00:00:00.000Z',
    embeddings: [{ vector: vectorWithSimilarity(0.6) }],
  },
};
