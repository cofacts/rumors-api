import gql from 'util/GraphQL';
import { loadFixtures, unloadFixtures, resetFrom } from 'util/fixtures';
import client from 'util/client';
import MockDate from 'mockdate';
import fixtures from '../__fixtures__/UpdateUser';

const testUser2 = fixtures['/users/doc/testUser2'];

const updateUser = (variableString, userId) =>
  gql`
      mutation {
        updatedUser: UpdateUser(${variableString}) {
          id
          name
          slug
          bio
          avatarType
          avatarUrl
          avatarData
          updatedAt
        }
      }
    `({}, { userId });

const getUser = async (userId) => {
  const { _source: user } = await client.get({
    index: 'users',
    id: userId,
  });
  return user;
};

describe('UpdateUser', () => {
  let now = 1577836800000;
  beforeAll(() => loadFixtures(fixtures));
  beforeEach(() => {
    MockDate.set(now);
    now += 10000;
  });

  it('should set user name field correctly', async () => {
    const userId = 'normal';
    const appId = 'test';

    const { data, errors } = await gql`
      mutation {
        updatedUser: UpdateUser(name: "Mark") {
          id
          name
          updatedAt
        }
      }
    `({}, { userId, appId });

    expect(errors).toBe(undefined);
    expect(data).toMatchSnapshot();

    const { _source: normal } = await client.get({
      index: 'users',
      id: userId,
    });
    expect(normal).toMatchSnapshot();

    // Cleanup
    await resetFrom(fixtures, '/users/doc/normal');
  });

  it('should set user slug field correctly', async () => {
    const { data, errors } = await updateUser(
      `slug: "test-user-1"`,
      'testUser1'
    );

    expect(errors).toBe(undefined);
    expect(data).toMatchSnapshot();

    expect(await getUser('testUser1')).toMatchSnapshot();
  });

  it('cannot set duplicated slug', async () => {
    const { errors } = await updateUser(
      `slug: "${testUser2.slug}"`,
      'testUser1'
    );

    expect(errors).toMatchSnapshot();

    expect(await getUser('testUser1')).toMatchSnapshot();
  });

  it('should set all provided fields correctly', async () => {
    const { data, errors } = await updateUser(
      `slug: "test-user-3", name: "new name", avatarType: Gravatar, bio: "blahblahblah"`,
      'testUser1'
    );

    expect(errors).toBe(undefined);
    expect(data).toMatchSnapshot();

    expect(await getUser('testUser1')).toMatchSnapshot();
  });

  it('should not set unsupported fields', async () => {
    const { errors } = await updateUser(
      `email: "newemail@example.com"`,
      'testUser1'
    );

    expect(errors).toMatchSnapshot();

    expect(await getUser('testUser1')).toMatchSnapshot();
  });

  it('should not unset fields', async () => {
    const { errors } = await updateUser(`slug: "", name: null`, 'testUser1');

    expect(errors).toMatchSnapshot();

    expect(await getUser('testUser1')).toMatchSnapshot();
  });

  it('should preserve avatarData field for non openpeeps avatar', async () => {
    let { data, errors } = await updateUser(
      `avatarData:"""{"key":"value"}""", avatarType: OpenPeeps`,
      'testUser1'
    );
    expect(errors).toBe(undefined);
    expect(data).toMatchSnapshot('openpeeps');

    ({ data, errors } = await updateUser(`avatarType: Facebook`, 'testUser1'));
    expect(errors).toBe(undefined);
    expect(data).toMatchSnapshot('facebook');

    ({ data, errors } = await updateUser(
      `avatarType: Github, avatarData:"""{"key":"123"}"""`,
      'testUser1'
    ));
    expect(errors).toBe(undefined);
    expect(data).toMatchSnapshot('github');

    expect(await getUser('testUser1')).toMatchSnapshot();
  });

  describe('bio', () => {
    const userId = 'userWithBio';
    afterEach(() => resetFrom(fixtures, `/users/doc/${userId}`));

    it('is cleared by an empty string, even as the only field', async () => {
      const { data, errors } = await updateUser(`bio: ""`, userId);

      expect(errors).toBe(undefined);
      expect(data.updatedUser).toMatchObject({
        name: 'user with bio',
        bio: '',
      });
      expect((await getUser(userId)).bio).toBe('');

      const result = await gql`
        query ($id: String) {
          GetUser(id: $id) {
            bio
          }
        }
      `({ id: userId });
      expect(result.errors).toBe(undefined);
      expect(result.data.GetUser.bio).toBe('');
    });

    it('is cleared when it only has whitespace', async () => {
      const { errors } = await updateUser(`bio: "  \\n "`, userId);

      expect(errors).toBe(undefined);
      expect((await getUser(userId)).bio).toBe('');
    });

    it('is trimmed, keeping the whitespace inside', async () => {
      const { errors } = await updateUser(`bio: " a b\\n\\nc \\n"`, userId);

      expect(errors).toBe(undefined);
      expect((await getUser(userId)).bio).toBe('a b\n\nc');
    });

    it('is cleared along with other updates', async () => {
      const { errors } = await updateUser(`name: "new", bio: ""`, userId);

      expect(errors).toBe(undefined);
      expect(await getUser(userId)).toMatchObject({ name: 'new', bio: '' });
    });

    it.each(['name: "new"', 'name: "new", bio: null'])(
      'is kept when given { %s }',
      async (variables) => {
        const { errors } = await updateUser(variables, userId);

        expect(errors).toBe(undefined);
        expect(await getUser(userId)).toMatchObject({
          name: 'new',
          bio: 'original bio',
        });
      }
    );

    it('is cleared without clearing an empty name', async () => {
      const { errors } = await updateUser(`name: "", bio: ""`, userId);

      expect(errors).toBe(undefined);
      expect(await getUser(userId)).toMatchObject({
        name: 'user with bio',
        bio: '',
      });
    });
  });

  afterAll(() => {
    MockDate.reset();
    return unloadFixtures(fixtures);
  });
});
