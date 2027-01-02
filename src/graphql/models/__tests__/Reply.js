import gql from 'util/GraphQL';
import { loadFixtures, unloadFixtures } from 'util/fixtures';
import fixtures from '../__fixtures__/Reply';

describe('Reply', () => {
  beforeAll(() => loadFixtures(fixtures));
  afterAll(() => unloadFixtures(fixtures));

  const getReply = async (id) => {
    const { data, errors } = await gql`
      query ($id: String!) {
        GetReply(id: $id) {
          status
          articleReplies(statuses: [NORMAL]) {
            articleId
            replyId
          }
        }
      }
    `({ id });
    expect(errors).toBeUndefined();
    return data.GetReply;
  };

  it('lists the article replies of all articles, not only the first 10', async () => {
    const { status, articleReplies } = await getReply('popularReply');
    expect(status).toBe('NORMAL');
    expect(new Set(articleReplies.map((ar) => ar.articleId)).size).toBe(12);
    expect(articleReplies.every((ar) => ar.replyId === 'popularReply')).toBe(
      true
    );
  });

  it('is not deleted while one of many articles still uses it', async () => {
    const { status, articleReplies } = await getReply('mostlyRemovedReply');
    expect(status).toBe('NORMAL');
    expect(articleReplies).toEqual([
      { articleId: 'mostlyRemovedLast', replyId: 'mostlyRemovedReply' },
    ]);
  });

  it('is deleted when no article uses it', async () => {
    const { status, articleReplies } = await getReply('removedReply');
    expect(status).toBe('DELETED');
    expect(articleReplies).toEqual([]);
  });
});
