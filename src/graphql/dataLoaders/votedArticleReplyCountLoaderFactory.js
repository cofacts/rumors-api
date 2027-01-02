import DataLoader from 'dataloader';
import client, { getTotalCount } from 'util/client';

export default () =>
  new DataLoader(
    /**
     * @param {string[]} userIds - list of userIds
     * @returns {Promise<number[]>} - number of article replies the specified user has voted
     */
    async (userIds) => {
      const searches = [];
      userIds.forEach((userId) => {
        searches.push({ index: 'articlereplyfeedbacks' });
        searches.push({
          size: 0,
          track_total_hits: true, // Or Elasticsearch stops counting at 10,000
          query: { term: { userId } },
        });
      });

      return (await client.msearch({ searches })).responses.map(
        ({ hits: { total } }) => getTotalCount(total)
      );
    }
  );
