const createArticle = (replyId, status, day) => ({
  text: 'An article',
  createdAt: `2020-01-${day}T00:00:00.000Z`,
  articleReplies: [
    { replyId: 'otherReply', userId: 'user', appId: 'app', status: 'NORMAL' },
    { replyId, userId: 'user', appId: 'app', status },
  ],
});

const createReply = (text) => ({
  text,
  userId: 'user',
  appId: 'app',
  type: 'RUMOR',
});

const DAYS = Array.from({ length: 12 }, (_, i) => `${i + 10}`);

export default {
  '/users/doc/user': { name: 'User', appId: 'app' },
  '/replies/doc/popularReply': createReply('Used by 12 articles'),
  '/replies/doc/mostlyRemovedReply': createReply(
    'Removed from 12 articles, still used by one'
  ),
  '/replies/doc/removedReply': createReply('Removed from its only article'),
  ...Object.fromEntries(
    DAYS.flatMap((day) => [
      [
        `/articles/doc/popular${day}`,
        createArticle('popularReply', 'NORMAL', day),
      ],
      [
        `/articles/doc/mostlyRemoved${day}`,
        createArticle('mostlyRemovedReply', 'DELETED', day),
      ],
    ])
  ),
  '/articles/doc/mostlyRemovedLast': createArticle(
    'mostlyRemovedReply',
    'NORMAL',
    '31'
  ),
  '/articles/doc/removed': createArticle('removedReply', 'DELETED', '10'),
};
