import { HTTPError } from 'fets';
import { errors } from '@elastic/elasticsearch';
import replaceMediaScript, {
  SameImageMediaIdError,
} from 'scripts/replaceMedia';

type ReplaceMediaParams = {
  articleId: string;
  url: string;
  force?: boolean;
};

async function replaceMediaHandler({
  articleId,
  url,
  force = false,
}: ReplaceMediaParams): Promise<{ attachmentHash: string }> {
  try {
    const attachmentHash = await replaceMediaScript({ articleId, url, force });
    return { attachmentHash };
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    if (
      e instanceof SameImageMediaIdError ||
      (e instanceof errors.ResponseError && e.statusCode === 409)
    ) {
      throw new HTTPError(409, message);
    }
    if (message.includes('not found')) {
      throw new HTTPError(404, message);
    }
    if (message.includes('has no corresponding media entry') && !force) {
      throw new HTTPError(400, message);
    }
    // Re-throw unknown errors after logging
    console.error('[replaceMediaHandler] Unexpected error:', e);
    throw new HTTPError(
      500,
      `Error replacing media for article ${articleId}: ${
        message || 'Unknown error'
      }`
    );
  }
}

export default replaceMediaHandler;
