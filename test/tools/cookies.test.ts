import { describe, expect, it } from 'vitest';
import { parseNetscapeCookies } from '../../src/utils/cookies.js';

describe('parseNetscapeCookies', () => {
  const text = [
    '# Netscape HTTP Cookie File',
    '# https://curl.se/docs/http-cookies.html',
    '.example.com\tTRUE\t/\tFALSE\t1893456000\tsess\tabc123',
    '#HttpOnly_.example.com\tTRUE\t/admin\tTRUE\t0\ttoken\tzzz',
    'bad line without tabs',
    '',
  ].join('\n');

  it('解析常规行并跳过注释/残缺行', () => {
    const cookies = parseNetscapeCookies(text);
    expect(cookies).toHaveLength(2);
    expect(cookies[0]).toMatchObject({
      name: 'sess', value: 'abc123', domain: '.example.com', path: '/',
      secure: false, httpOnly: false, expires: 1893456000,
    });
  });

  it('#HttpOnly_ 前缀：识别为数据行、剥前缀、置 httpOnly', () => {
    const token = parseNetscapeCookies(text)[1];
    expect(token).toMatchObject({ name: 'token', value: 'zzz', httpOnly: true, secure: true });
    expect(token?.domain).not.toContain('#');
  });

  it('expiry 为 0/非数字归一为 -1（会话 cookie）', () => {
    expect(parseNetscapeCookies(text)[1]?.expires).toBe(-1);
  });
});
