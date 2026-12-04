import { describe, expect, it } from 'vitest';
import {
  classifyKind, kindDir, planMediaDir, planOutputPath, sanitizeJob,
} from '../src/implementations/tools/support/output-layout.js';

describe('classifyKind', () => {
  it('按扩展名分类', () => {
    expect(classifyKind('song.mp3')).toBe('audio');
    expect(classifyKind('clip.MP4')).toBe('video');
    expect(classifyKind('poster.jpg')).toBe('images');
    expect(classifyKind('spec.pdf')).toBe('docs');
    expect(classifyKind('dump.jsonl')).toBe('data');
    expect(classifyKind('pack.tar.gz')).toBe('archives');
    expect(classifyKind('main.ts')).toBe('code');
    expect(classifyKind('notes.md')).toBe('text');
    expect(classifyKind('mystery.xyz')).toBe('other');
  });

  it('MIME 优先于扩展名；octet-stream 不抢判', () => {
    expect(classifyKind('weird.mp3', 'video/mp4')).toBe('video');
    expect(classifyKind('photo.jpg', 'application/octet-stream')).toBe('images'); // 退回扩展名
    expect(classifyKind('blob', 'image/webp')).toBe('images');
    expect(classifyKind('blob', 'application/json; charset=utf-8')).toBe('data');
  });
});

describe('sanitizeJob', () => {
  it('清洗非法字符、折叠分隔、去两端、限长', () => {
    expect(sanitizeJob('DeepSeek 调研')).toBe('deepseek');       // 中文被剔，尾部分隔符去掉
    expect(sanitizeJob('  a///b  ')).toBe('a-b');
    expect(sanitizeJob('../../etc')).toBe('etc');
    expect(sanitizeJob('x'.repeat(80))).toHaveLength(40);
    expect(sanitizeJob('!!!')).toMatch(/^job-\d+$/);              // 全非法 → 时间戳兜底
    expect(sanitizeJob('ep-01_v2')).toBe('ep-01_v2');             // 合法字符原样保留
  });
});

describe('planOutputPath', () => {
  it('零散产物落 output/<kind>/<file>', () => {
    expect(planOutputPath({ filename: 'a.png' })).toBe('output/images/a.png');
    expect(planOutputPath({ filename: 'a.png', contentType: 'audio/mpeg' })).toBe('output/audio/a.png');
  });

  it('批量任务落 output/jobs/<job>/<kind>/<file>', () => {
    expect(planOutputPath({ filename: 'ep01.mp3', job: 'Podcast' })).toBe('output/jobs/podcast/audio/ep01.mp3');
    expect(planOutputPath({ filename: 'e.png', job: 'B 站素材' })).toBe('output/jobs/b/images/e.png');
  });

  it('文件名里的路径分隔被剥除（防借文件名越界）', () => {
    const planned = planOutputPath({ filename: '../../etc/passwd' });
    expect(planned).toBe('output/other/etcpasswd');
    expect(planned).not.toContain('..');
    expect(planned.split('/').length).toBe(3); // 目录/类型/文件名，无额外段
    expect(planOutputPath({ filename: '.hidden' })).toBe('output/other/hidden');
    expect(planOutputPath({ filename: '' })).toMatch(/^output\/other\/file-\d+$/);
  });
});

describe('kindDir / planMediaDir（供 yt-dlp 模板用）', () => {
  it('无 job 走 output/<kind>，有 job 走作业目录', () => {
    expect(kindDir('video')).toBe('output/video');
    expect(planMediaDir('video')).toBe('output/video');
    expect(planMediaDir('audio')).toBe('output/audio');
    expect(planMediaDir('audio', '我的播客')).toMatch(/^output\/jobs\/job-\d+\/audio$/); // 纯中文→时间戳兜底名
    expect(planMediaDir('video', 'S01')).toBe('output/jobs/s01/video');
  });
});
