import { loadFixtures, unloadFixtures } from 'util/fixtures';
import client from 'util/client';
import { errors } from '@elastic/elasticsearch';
import MockDate from 'mockdate';
import fixtures from '../__fixtures__/user';
import rollbar from 'rollbarInstance';
import { random, sample } from 'lodash';

import {
  generatePseudonym,
  generateOpenPeepsAvatar,
  getUserId,
  createOrUpdateUser,
  assertUser,
  AUTH_ERROR_MSG,
  avatarUrlResolver,
  getAvailableAvatarTypes,
  AvatarTypes,
} from '../user';

jest.mock('lodash', () => {
  const actualLodash = jest.requireActual('lodash');
  return {
    random: jest.spyOn(actualLodash, 'random'),
    sample: jest.spyOn(actualLodash, 'sample'),
  };
});

jest.mock('../user', () => {
  const userUtils = jest.requireActual('../user');

  return {
    ...userUtils,
    generatePseudonym: jest.spyOn(userUtils, 'generatePseudonym'),
    generateOpenPeepsAvatar: jest.spyOn(userUtils, 'generateOpenPeepsAvatar'),
    getUserId: jest.spyOn(userUtils, 'getUserId'),
  };
});

describe('user utils', () => {
  describe('assertUser', () => {
    it('should throw error if userId is not present', () => {
      expect(() => assertUser({})).toThrow(AUTH_ERROR_MSG);
      expect(() => assertUser({ appId: 'appId' })).toThrow(AUTH_ERROR_MSG);
      expect(() => assertUser(null)).toThrow(AUTH_ERROR_MSG);
      expect(() => assertUser()).toThrow(AUTH_ERROR_MSG);
    });

    it('should throw error if appId is not present', () => {
      expect(() => assertUser({ userId: 'userId' })).toThrow(
        'userId is set, but x-app-id or x-app-secret is not set accordingly.'
      );
    });

    it('should not throw error if userId and appId are both present', () => {
      expect(() =>
        assertUser({ appId: 'appId', userId: 'userId' })
      ).not.toThrow();
    });

    it('should not throw error for user doc', async () => {
      const { user } = await createOrUpdateUser({
        userId: 'foo',
        appId: 'bar',
      });
      expect(() => assertUser(user)).not.toThrow();

      // Cleanup
      await client.delete({ index: 'users', id: user.id });
    });
  });

  describe('pseudo name and avatar generators', () => {
    it('should generate pseudo names for user', () => {
      [
        0, // adjectives
        1, // names
        2, // towns
        3, // separators
        4, // decorators
        44, // adjectives
        890, // names
        349, // towns
        17, // separators
        42, // decorators
      ].forEach((index) => sample.mockImplementationOnce((ary) => ary[index]));

      expect(generatePseudonym()).toBe(`忠懇的信義區艾達`);
      expect(generatePseudonym()).toBe('㊣來自金城✖一本正經的✖金城武㊣');
    });

    it('should generate avatars for user', () => {
      [
        5, // face
        12, // hair
        7, // body
        3, // accessory
        2, // facialHair
        9, // face
        0, // hair
        2, // body
      ].forEach((index) => sample.mockImplementationOnce((ary) => ary[index]));
      [
        0, // with accessory or not
        0, // with facialHair or not
        1, // to flip image or not
        0.23, // backgroundColorIndex
        1, // with accessory or not
        1, // with facialHair or not
        0, // to flip image or not
        0.17, // backgroundColorIndex
      ].forEach((r) => random.mockReturnValueOnce(r));

      expect(generateOpenPeepsAvatar()).toMatchObject({
        accessory: 'None',
        body: 'PointingUp',
        face: 'Contempt',
        hair: 'HatHip',
        facialHair: 'None',
        backgroundColorIndex: 0.23,
        flip: true,
      });

      expect(generateOpenPeepsAvatar()).toMatchObject({
        accessory: 'SunglassWayfarer',
        body: 'ButtonShirt',
        face: 'EyesClosed',
        hair: 'Afro',
        facialHair: 'FullMajestic',
        backgroundColorIndex: 0.17,
        flip: false,
      });
    });
  });

  describe('avatarResolvers', () => {
    it('avatarUrlResolver returns avatar url based on avatar type', () => {
      const user = {
        id: '123',
        facebookId: 'facebookId',
        githubId: 'githubId',
      };
      expect(avatarUrlResolver()(user)).toBe(
        'https://www.gravatar.com/avatar/?s=100&d=mp'
      );
      expect(
        avatarUrlResolver()({ ...user, email: ' UserId@Example.com  ' })
      ).toBe(
        'https://www.gravatar.com/avatar/6a5ba97dfa6cd3a497a73a517342c643?s=100&d=identicon&r=g'
      );
      expect(
        avatarUrlResolver()({
          ...user,
          email: 'userid@example.com',
          avatarType: 'Gravatar',
        })
      ).toBe(
        'https://www.gravatar.com/avatar/6a5ba97dfa6cd3a497a73a517342c643?s=100&d=identicon&r=g'
      );
      expect(avatarUrlResolver()({ ...user, avatarType: 'Facebook' })).toBe(
        `https://graph.facebook.com/v9.0/${user.facebookId}/picture?height=100`
      );
      expect(avatarUrlResolver()({ ...user, avatarType: 'Github' })).toBe(
        `https://avatars2.githubusercontent.com/u/${user.githubId}?s=100`
      );
    });

    it('getAvailableAvatarTypes returns a list of avatar types based on available fields', () => {
      expect(getAvailableAvatarTypes()).toStrictEqual([AvatarTypes.OpenPeeps]);
      expect(
        getAvailableAvatarTypes({ facebookId: 'facebookId' })
      ).toStrictEqual([AvatarTypes.OpenPeeps, AvatarTypes.Facebook]);
      expect(
        getAvailableAvatarTypes({ facebookId: 'facebookId', email: 'email' })
      ).toStrictEqual([
        AvatarTypes.OpenPeeps,
        AvatarTypes.Gravatar,
        AvatarTypes.Facebook,
      ]);
      expect(
        getAvailableAvatarTypes({ githubId: 'githubId', email: 'email' })
      ).toStrictEqual([
        AvatarTypes.OpenPeeps,
        AvatarTypes.Gravatar,
        AvatarTypes.Github,
      ]);
      expect(
        getAvailableAvatarTypes({
          facebookId: 'facebookId',
          githubId: 'githubId',
          email: 'email',
        })
      ).toStrictEqual([
        AvatarTypes.OpenPeeps,
        AvatarTypes.Gravatar,
        AvatarTypes.Facebook,
        AvatarTypes.Github,
      ]);
    });
  });

  describe('CreateOrUpdateUser', () => {
    beforeAll(async () => {
      await loadFixtures(fixtures);
      generatePseudonym.mockReturnValue('Friendly Neighborhood Spider Man');
      generateOpenPeepsAvatar.mockReturnValue({ accessory: 'mask' });
    });

    afterAll(() => unloadFixtures(fixtures));

    it('creates backend user if not existed', async () => {
      MockDate.set(1602288000000);
      const userId = 'testUser2';
      const appId = 'TEST_BACKEND';

      const { user, isCreated } = await createOrUpdateUser({
        userId,
        appId,
      });

      expect(isCreated).toBe(true);
      expect(user).toMatchSnapshot();

      const id = getUserId({ userId, appId });

      const { _source: source } = await client.get({
        index: 'users',
        id,
      });
      expect(source).toMatchSnapshot();
      expect(rollbar.error).not.toHaveBeenCalled();
      rollbar.error.mockClear();

      MockDate.reset();
      await client.delete({ index: 'users', id });
    });

    it("updates backend users' last active time if user already existed", async () => {
      MockDate.set(1602291600000);

      const userId = 'testUser1';
      const appId = 'TEST_BACKEND';

      const { user, isCreated } = await createOrUpdateUser({
        userId,
        appId,
      });

      expect(isCreated).toBe(false);
      expect(user).toMatchSnapshot();

      const id = getUserId({ userId, appId });
      const { _source: source } = await client.get({
        index: 'users',
        id,
      });
      expect(source).toMatchSnapshot();
      expect(rollbar.error).not.toHaveBeenCalled();
      rollbar.error.mockClear();
    });

    describe('lastActiveAt throttle', () => {
      const appId = 'TEST_BACKEND';
      const T0 = 1602291600000; // 2020-10-10T01:00:00Z
      const HOUR = 60 * 60 * 1000;
      const createdIds = [];

      const newUserId = (userId) => {
        const id = getUserId({ userId, appId });
        createdIds.push(id);
        return id;
      };

      afterEach(async () => {
        MockDate.reset();
        await Promise.all(
          createdIds
            .splice(0)
            .map((id) =>
              client.delete({ index: 'users', id }, { ignore: [404] })
            )
        );
      });

      it('does not rewrite lastActiveAt within a day, but still returns the user', async () => {
        const userId = 'throttleUser';
        const id = newUserId(userId);

        MockDate.set(T0);
        await createOrUpdateUser({ userId, appId });
        const { _seq_no: seqNo } = await client.get({ index: 'users', id });

        // 23 hours later. A noop update still returns the doc, so no extra GET.
        MockDate.set(T0 + 23 * HOUR);
        const getSpy = jest.spyOn(client, 'get');
        let result;
        try {
          result = await createOrUpdateUser({ userId, appId });
          expect(getSpy).not.toHaveBeenCalled();
        } finally {
          getSpy.mockRestore();
        }

        expect(result.isCreated).toBe(false);
        expect(result.user.id).toBe(id);
        expect(result.user.lastActiveAt).toBe('2020-10-10T01:00:00.000Z');
        const { _seq_no: seqNoAfter } = await client.get({
          index: 'users',
          id,
        });
        expect(seqNoAfter).toBe(seqNo);

        // 25 hours later
        MockDate.set(T0 + 25 * HOUR);
        await createOrUpdateUser({ userId, appId });
        const { _source: source } = await client.get({ index: 'users', id });
        expect(source.lastActiveAt).toBe('2020-10-11T02:00:00.000Z');
      });

      it.each([
        ['epoch millis number', 1602291600000],
        ['ISO string with UTC offset', '2020-10-10T09:00:00+08:00'], // = 01:00Z
      ])('handles stored lastActiveAt as %s', async (_, storedValue) => {
        const userId = `legacyDate-${typeof storedValue}`;
        const id = newUserId(userId);

        await client.index({
          index: 'users',
          id,
          document: {
            name: 'legacy',
            appId,
            appUserId: userId,
            lastActiveAt: storedValue,
          },
        });

        // 2 hours later: still fresh, no write
        MockDate.set(T0 + 2 * HOUR);
        const { _seq_no: seqNo } = await client.get({ index: 'users', id });
        const { user } = await createOrUpdateUser({ userId, appId });
        expect(user.id).toBe(id);
        const { _seq_no: seqNoAfter } = await client.get({
          index: 'users',
          id,
        });
        expect(seqNoAfter).toBe(seqNo);

        // 25 hours later: stale, written as ISO string
        MockDate.set(T0 + 25 * HOUR);
        await createOrUpdateUser({ userId, appId });
        const { _source: source } = await client.get({ index: 'users', id });
        expect(source.lastActiveAt).toBe('2020-10-11T02:00:00.000Z');
      });

      it('does not fail on concurrent calls for the same user', async () => {
        const userId = 'concurrentUser';
        const id = newUserId(userId);

        // Make the existing doc stale so that every call tries to write
        MockDate.set(T0);
        await createOrUpdateUser({ userId, appId });

        // Each call needs a distinct `now`; otherwise all updates carry the
        // same doc and ES turns all but the first into noops (detect_noop),
        // so nothing would conflict even without the fix.
        const base = T0 + 48 * HOUR;
        const calls = Array.from({ length: 10 }, (_, i) => {
          MockDate.set(base + i);
          return createOrUpdateUser({ userId, appId });
        });
        const results = await Promise.all(calls);

        results.forEach(({ user }) => expect(user.id).toBe(id));
      });

      it('falls back to reading the user when update hits a version conflict', async () => {
        const userId = 'conflictUser';
        const id = newUserId(userId);

        MockDate.set(T0);
        await createOrUpdateUser({ userId, appId });

        MockDate.set(T0 + 48 * HOUR);
        const conflict = new errors.ResponseError({
          statusCode: 409,
          body: { error: { type: 'version_conflict_engine_exception' } },
          headers: {},
          warnings: null,
          meta: {},
        });
        const updateSpy = jest
          .spyOn(client, 'update')
          .mockRejectedValueOnce(conflict);
        const getSpy = jest.spyOn(client, 'get');
        const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});

        try {
          const { user, isCreated } = await createOrUpdateUser({
            userId,
            appId,
          });

          expect(updateSpy).toHaveBeenCalledTimes(1);
          expect(getSpy).toHaveBeenCalledTimes(1);
          expect(logSpy).toHaveBeenCalledWith(
            expect.stringContaining('version conflict')
          );
          expect(isCreated).toBe(false);
          expect(user.id).toBe(id);
          // The conflicting write was skipped
          expect(user.lastActiveAt).toBe('2020-10-10T01:00:00.000Z');
        } finally {
          updateSpy.mockRestore();
          getSpy.mockRestore();
          logSpy.mockRestore();
        }
      });

      it('rethrows errors other than version conflict', async () => {
        const updateSpy = jest
          .spyOn(client, 'update')
          .mockRejectedValueOnce(new Error('boom'));
        try {
          await expect(
            createOrUpdateUser({ userId: 'errUser', appId })
          ).rejects.toThrow('boom');
        } finally {
          updateSpy.mockRestore();
        }
      });
    });

    it('logs error if collision occurs', async () => {
      MockDate.set(1602291600000);

      const userId = 'testUser3';
      const appId = 'TEST_BACKEND';
      const id = getUserId({ userId: 'testUser1', appId });

      getUserId.mockReturnValueOnce(id);
      const { user, isCreated } = await createOrUpdateUser({
        userId,
        appId,
      });

      expect(isCreated).toBe(false);
      expect(user).toMatchSnapshot();

      const { _source: source } = await client.get({
        index: 'users',
        id,
      });
      expect(source).toMatchSnapshot();
      expect(rollbar.error.mock.calls).toMatchSnapshot();
      rollbar.error.mockClear();
    });

    it('fills appId for website users', async () => {
      MockDate.set(1602291600000);

      const userId = 'web-user';
      const appId = 'WEBSITE';

      const { user, isCreated } = await createOrUpdateUser({
        userId,
        appId,
      });

      expect(isCreated).toBe(false);
      expect(user).toMatchSnapshot();
    });
  });
});
