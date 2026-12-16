import { describe, it, expect } from '@jest/globals';
import isUrlOnlyText from '../isUrlOnlyText';

describe('isUrlOnlyText', () => {
  it('is true for bare links', () => {
    expect(
      isUrlOnlyText('https://youtu.be/QoJeDjBfVFE?si=0waZA-_y1Ew2po-e')
    ).toBe(true);
    expect(
      isUrlOnlyText(
        'https://www.facebook.com/share/r/1ZmxzxF11i/?mibextid=wwXIfr\nhttps://youtu.be/abc'
      )
    ).toBe(true);
    expect(isUrlOnlyText('👉 https://youtu.be/abc ！！')).toBe(true);
  });

  it('is true when one link is a prefix of another', () => {
    expect(isUrlOnlyText('https://a.com https://a.com/bcdefghijklmn')).toBe(
      true
    );
    expect(
      isUrlOnlyText(
        'https://youtu.be/abcdefghijk https://youtu.be/abcdefghijk?si=zzzzzzzzzz'
      )
    ).toBe(true);
  });

  it('counts a whole match as URL, as scrapUrls does', () => {
    expect(isUrlOnlyText('https://zh.wikipedia.org/wiki/臺灣')).toBe(true);
    expect(
      isUrlOnlyText('https://zh.wikipedia.org/wiki/%E8%87%BA%E7%81%A3')
    ).toBe(true);
    expect(isUrlOnlyText('https://youtu.be/abc看完記得分享')).toBe(true);
  });

  it('is false for text without links, or with any words besides them', () => {
    expect(isUrlOnlyText('')).toBe(false);
    expect(isUrlOnlyText(null)).toBe(false);
    expect(isUrlOnlyText('開票')).toBe(false);
    expect(isUrlOnlyText('轉傳 https://youtu.be/abc')).toBe(false);
    expect(isUrlOnlyText('疫苗會導致不孕症嗎 https://youtu.be/abc')).toBe(
      false
    );
    expect(
      isUrlOnlyText(
        '切記！6月1號開始取締行人違規！只要不走斑馬線，一律開罰 https://example.com/a'
      )
    ).toBe(false);
  });
});
