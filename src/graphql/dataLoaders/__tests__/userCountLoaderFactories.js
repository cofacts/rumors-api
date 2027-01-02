import { loadFixtures, unloadFixtures } from 'util/fixtures';
import DataLoaders from '../index';

// One more than what Elasticsearch counts without `track_total_hits`
const COUNT = 10001;

const createFixtures = (index, doc) =>
  Object.fromEntries(
    Array.from({ length: COUNT }, (_, i) => [
      `/${index}/doc/userCountLoader${i}`,
      doc,
    ])
  );

describe('user count loaders', () => {
  jest.setTimeout(60000);

  it('repliedArticleCountLoader counts more than 10,000 articles', async () => {
    const fixtures = createFixtures('articles', {
      articleReplies: [{ userId: 'prolific-user', status: 'NORMAL' }],
    });
    await loadFixtures(fixtures);

    try {
      expect(
        await new DataLoaders().repliedArticleCountLoader.loadMany([
          'prolific-user',
          'other-user',
        ])
      ).toEqual([COUNT, 0]);
    } finally {
      await unloadFixtures(fixtures);
    }
  });

  it('votedArticleReplyCountLoader counts more than 10,000 feedbacks', async () => {
    const fixtures = createFixtures('articlereplyfeedbacks', {
      userId: 'prolific-user',
      score: 1,
      status: 'NORMAL',
    });
    await loadFixtures(fixtures);

    try {
      expect(
        await new DataLoaders().votedArticleReplyCountLoader.loadMany([
          'prolific-user',
          'other-user',
        ])
      ).toEqual([COUNT, 0]);
    } finally {
      await unloadFixtures(fixtures);
    }
  });
});
