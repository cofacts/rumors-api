export default {
  '/articles/doc/image1': {
    text: '',
    attachmentUrl: 'http://foo/image.jpeg',
    attachmentHash: 'ffff8000',
    replyRequestCount: 1,
    references: [{ type: 'LINE' }],
  },
  '/articles/doc/editedImage': {
    text: 'Corrected by people',
    attachmentHash: 'edited_image_hash',
    replyRequestCount: 1,
    references: [{ type: 'LINE' }],
  },
  '/ydocs/doc/editedImage': {
    ydoc: 'edited',
    versions: [
      { createdAt: '2020-01-01T00:00:00.000Z', snapshot: 'v1' },
      { createdAt: '2020-01-02T00:00:00.000Z', snapshot: 'v2' },
    ],
  },
  // Someone removed all of the text in the editor
  '/articles/doc/clearedImage': {
    text: '',
    attachmentHash: 'cleared_image_hash',
    replyRequestCount: 1,
    references: [{ type: 'LINE' }],
  },
  '/ydocs/doc/clearedImage': {
    ydoc: 'cleared',
    versions: [{ createdAt: '2020-01-01T00:00:00.000Z', snapshot: 'v1' }],
  },
  '/articles/doc/untouchedImage': {
    text: '',
    attachmentHash: 'untouched_image_hash',
    replyRequestCount: 1,
    references: [{ type: 'LINE' }],
  },
  // Someone opened the editor and left without typing
  '/articles/doc/openedImage': {
    text: '',
    attachmentHash: 'opened_image_hash',
    replyRequestCount: 1,
    references: [{ type: 'LINE' }],
  },
  '/ydocs/doc/openedImage': { ydoc: 'opened' },
  ...Object.fromEntries(
    ['edited', 'cleared', 'untouched', 'opened'].map((name) => [
      `/airesponses/doc/${name}`,
      {
        docId: `${name}_image_hash`,
        type: 'TRANSCRIPT',
        text: 'Raw AI transcript',
        status: 'SUCCESS',
        createdAt: '2020-01-01T00:00:00.000Z',
      },
    ])
  ),
  '/airesponses/doc/ocr': {
    docId: 'mock_image_hash',
    type: 'TRANSCRIPT',
    text: 'OCR result of output image',
    status: 'SUCCESS',
    createdAt: '2020-01-01T00:00:00.000Z',
  },
};
