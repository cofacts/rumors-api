import {
  GraphQLObjectType,
  GraphQLEnumType,
  GraphQLInt,
  GraphQLNonNull,
} from 'graphql';

const AttachmentMetadataErrorCodeEnum = new GraphQLEnumType({
  name: 'AttachmentMetadataErrorCodeEnum',
  description:
    'Why the attachment could not be probed. Probing again gives the same result.',
  values: {
    UNRECOGNIZED_FORMAT: {
      value: 'UNRECOGNIZED_FORMAT',
      description: 'The file format is not recognized.',
    },
    NO_MEDIA_TRACK: {
      value: 'NO_MEDIA_TRACK',
      description:
        'The file has no track of the article type, e.g. a video file without a video track.',
    },
    MISSING_DIMENSIONS: {
      value: 'MISSING_DIMENSIONS',
      description: 'An image or video without width or height.',
    },
    MISSING_DURATION: {
      value: 'MISSING_DURATION',
      description: 'A video or audio without duration.',
    },
    PARSE_FAILED: {
      value: 'PARSE_FAILED',
      description: 'The file could not be parsed.',
    },
  },
});

const AttachmentMetadataError = new GraphQLObjectType({
  name: 'AttachmentMetadataError',
  fields: () => ({
    code: { type: new GraphQLNonNull(AttachmentMetadataErrorCodeEnum) },
  }),
});

export default new GraphQLObjectType({
  name: 'AttachmentMetadata',
  description:
    'Properties of the attachment, read from its file header. Values read before a failure are kept.',
  fields: () => ({
    width: {
      type: GraphQLInt,
      description:
        'IMAGE and VIDEO: width in pixels. A video is measured as displayed, after its rotation; an image as stored, as its EXIF orientation is not read.',
    },
    height: {
      type: GraphQLInt,
      description:
        'IMAGE and VIDEO: height in pixels. A video is measured as displayed, after its rotation; an image as stored, as its EXIF orientation is not read.',
    },
    duration: {
      type: GraphQLInt,
      description: 'VIDEO and AUDIO: length in milliseconds.',
    },
    error: {
      type: AttachmentMetadataError,
      description: 'Set when the attachment could not be fully probed.',
    },
  }),
});
