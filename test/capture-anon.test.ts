import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  CaptureAnonymizer,
  FAKE_GROUP_ID_BASE,
  FAKE_MESSAGE_ID_BASE,
  FAKE_MFACE_EMOJI_HEX_PREFIX,
  FAKE_URL_HOST,
  FAKE_USER_ID_BASE,
  isCaptureCommentLine,
  isReservedFakeNumericString,
  scanCaptureContentForLeaks,
  type CaptureFrameRecord,
} from '../src/capture/index.js';
import { runCaptureAnonCommand } from '../src/cli/capture-anon.js';
import { runCli, type CliIo } from '../src/cli/index.js';
import { APP_SLUG } from '../src/config/index.js';

function createTempDir(): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(path.join(os.tmpdir(), `${APP_SLUG}-capture-anon-test-`));
  return {
    dir,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

/**
 * Builds a hand-written, structurally faithful synthetic OneBot 11 / LLBot capture
 * covering all segment types and notice/meta_event types using obviously fake test PII.
 */
function buildSyntheticRawCaptureLines(): string[] {
  const baseSec = 1_765_000_000;
  const baseMs = baseSec * 1000;
  const selfId = 100000001;
  const groupId = 666666666;
  const aliceId = 123456789;
  const bobId = 987654321;

  const events: Array<{ offsetSec: number; payload: Record<string, unknown> }> = [
    {
      offsetSec: 0,
      payload: {
        time: baseSec,
        self_id: selfId,
        post_type: 'meta_event',
        meta_event_type: 'lifecycle',
        sub_type: 'connect',
      },
    },
    {
      offsetSec: 2,
      payload: {
        time: baseSec + 2,
        self_id: selfId,
        post_type: 'meta_event',
        meta_event_type: 'heartbeat',
        interval: 5000,
        status: { online: true, good: true },
      },
    },
    {
      offsetSec: 5,
      payload: {
        time: baseSec + 5,
        self_id: selfId,
        post_type: 'message',
        message_type: 'group',
        sub_type: 'normal',
        group_id: groupId,
        user_id: aliceId,
        message_id: 210000001,
        message_seq: 55001,
        font: 0,
        sender: {
          user_id: aliceId,
          nickname: '张三同学',
          card: '研发-张三',
          title: '摸鱼王',
          role: 'admin',
          area: '北京',
        },
        message: [
          {
            type: 'at',
            data: { qq: String(bobId), name: '李四' },
          },
          {
            type: 'at',
            data: { qq: 'all' },
          },
          {
            type: 'text',
            data: {
              text: '李四 联系我 13812345678 或 zhangsan@corp-mail.example.com，文档 https://internal.corp.example.com/doc?token=secretTok999，QQ 123456789 验证码 54321',
            },
          },
          {
            type: 'image',
            data: {
              file: 'abcdef1234567890abcdef1234567890.jpg',
              url: 'https://multimedia.nt.qq.com.cn/download?appid=1407&fileid=EhRxyz&rkey=CAQSKrealRkeySecret123&spec=0',
              subType: 0,
              sub_type: 0,
              file_size: '24680',
              path: 'C:\\Users\\ZhangSan\\Pictures\\secret.jpg',
              file_id: '11111111-2222-3333-4444-555555555555',
            },
          },
          {
            type: 'image',
            data: {
              file: '11223344556677889900aabbccddeeff.gif',
              url: 'https://multimedia.nt.qq.com.cn/download?appid=1407&fileid=Sticker1&rkey=CAQSKstickerRkey&spec=0',
              subType: 1,
              sub_type: 1,
              summary: '[动画表情]',
              file_size: '54321',
            },
          },
        ],
        raw_message:
          '[CQ:at,qq=987654321,name=李四][CQ:at,qq=all]李四 联系我 13812345678[CQ:image,file=abcdef1234567890abcdef1234567890.jpg,url=https://multimedia.nt.qq.com.cn/download?rkey=CAQSKrealRkeySecret123]',
      },
    },
    {
      offsetSec: 12,
      payload: {
        time: baseSec + 12,
        self_id: selfId,
        post_type: 'message',
        message_type: 'group',
        sub_type: 'normal',
        group_id: groupId,
        user_id: bobId,
        message_id: 210000002,
        message_seq: 55002,
        font: 0,
        sender: {
          user_id: bobId,
          nickname: '李四',
          card: '',
          role: 'member',
        },
        message: [
          { type: 'reply', data: { id: '210000001' } },
          { type: 'text', data: { text: '收到 张三同学' } },
          { type: 'face', data: { id: '355', is_large: true, sub_type: 2 } },
          {
            type: 'mface',
            data: {
              emoji_id: 'e1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6',
              emoji_package_id: '10086',
              key: 'mface-struct-key-abc',
              summary: '[害羞]',
              url: 'https://gxh.vip.qq.com/club/item/parcel/item/e1/e12345/raw300.gif?rkey=mfaceSecret',
            },
          },
          {
            type: 'forward',
            data: {
              id: 'fwd-real-889900',
              content: [
                {
                  time: baseSec + 3,
                  user_id: aliceId,
                  message_id: 210000000,
                  sender: { user_id: aliceId, nickname: '张三同学' },
                  message: [{ type: 'text', data: { text: '转发里的张三同学和 987654321' } }],
                  raw_message: '转发里的张三同学和 987654321',
                },
              ],
            },
          },
          {
            type: 'file',
            data: {
              file: '张三工资表.xlsx',
              url: 'https://multimedia.nt.qq.com.cn/file?rkey=fileRkeySecret',
              file_id: 'fid-real-778899',
              file_size: '102400',
            },
          },
        ],
        raw_message: '[CQ:reply,id=210000001]收到 张三同学[CQ:face,id=355,is_large=true]',
      },
    },
    {
      offsetSec: 18,
      payload: {
        time: baseSec + 18,
        self_id: selfId,
        post_type: 'notice',
        notice_type: 'group_recall',
        group_id: groupId,
        user_id: aliceId,
        operator_id: bobId,
        message_id: 210000001,
      },
    },
    {
      offsetSec: 25,
      payload: {
        time: baseSec + 25,
        self_id: selfId,
        post_type: 'notice',
        notice_type: 'notify',
        sub_type: 'poke',
        group_id: groupId,
        user_id: bobId,
        target_id: aliceId,
        sender_id: bobId,
        raw_info: [
          { type: 'qq', uid: String(bobId) },
          { type: 'nor', txt: '戳了戳' },
          { type: 'qq', uid: String(aliceId) },
        ],
      },
    },
    {
      offsetSec: 33,
      payload: {
        time: baseSec + 33,
        self_id: selfId,
        post_type: 'notice',
        notice_type: 'group_increase',
        sub_type: 'approve',
        group_id: groupId,
        user_id: 555666777,
        operator_id: aliceId,
      },
    },
    {
      offsetSec: 40,
      payload: {
        time: baseSec + 40,
        self_id: selfId,
        post_type: 'notice',
        notice_type: 'group_decrease',
        sub_type: 'leave',
        group_id: groupId,
        user_id: 555666777,
        operator_id: 555666777,
      },
    },
  ];

  return events.map((entry, idx) => {
    const record: CaptureFrameRecord = {
      seq: idx + 1,
      receivedAt: baseMs + entry.offsetSec * 1000,
      frameType: 'text',
      raw: JSON.stringify(entry.payload),
    };
    return JSON.stringify(record);
  });
}

function parseAnonEvents(content: string): {
  header: string;
  records: CaptureFrameRecord[];
  events: Array<Record<string, unknown>>;
} {
  const lines = content.split(/\r?\n/).filter((l) => l.trim().length > 0);
  const header = lines[0]!;
  const records = lines.slice(1).map((l) => JSON.parse(l) as CaptureFrameRecord);
  const events = records.map((r) => JSON.parse(r.raw) as Record<string, unknown>);
  return { header, records, events };
}

describe('ir1s capture-anon anonymizer and leak scanner', () => {
  it('anonymizes capture deterministically, preserves structural fields and relative timestamps, keeps mapping off disk by default, and passes leak scan', async () => {
    const temp = createTempDir();
    const inputFile = path.join(temp.dir, 'raw-capture.jsonl');
    const outDir = path.join(temp.dir, 'out');
    writeFileSync(inputFile, `${buildSyntheticRawCaptureLines().join('\n')}\n`, 'utf8');

    try {
      const stdout: string[] = [];
      const stderr: string[] = [];
      const io: CliIo = {
        stdout: (m) => stdout.push(m),
        stderr: (m) => stderr.push(m),
      };

      const code = await runCli(['capture-anon', inputFile, '--out', outDir], io);
      expect(code).toBe(0);
      expect(stderr).toEqual([]);
      expect(stdout.join('\n')).toContain('映射表落盘=否');

      const outFile = path.join(outDir, 'raw-capture.anon.jsonl');
      expect(existsSync(outFile)).toBe(true);
      const outContent = readFileSync(outFile, 'utf8');

      // No mapping file written inside outDir or temp dir
      expect(existsSync(path.join(outDir, 'map.json'))).toBe(false);

      const { header, records, events } = parseAnonEvents(outContent);
      expect(isCaptureCommentLine(header)).toBe(true);
      expect(header).toContain('raw-capture.jsonl');
      expect(header).not.toContain(temp.dir);
      expect(records).toHaveLength(8);

      // 1. Relative timestamps preserved (offsets: 0, 2, 5, 12, 18, 25, 33, 40)
      const t0 = Number(events[0]!['time']);
      expect(events.map((e) => Number(e['time']) - t0)).toEqual([0, 2, 5, 12, 18, 25, 33, 40]);
      const r0 = records[0]!.receivedAt;
      expect(records.map((r) => r.receivedAt - r0)).toEqual([
        0, 2000, 5000, 12000, 18000, 25000, 33000, 40000,
      ]);

      // 2. Stable mapping across messages, @ mentions, reply, forward, recall, poke
      const msg1 = events[2]!;
      const msg2 = events[3]!;
      const recall = events[4]!;
      const poke = events[5]!;

      const aliceFakeId = msg1['user_id'] as number;
      const bobFakeId = msg2['user_id'] as number;
      const groupFakeId = msg1['group_id'] as number;
      expect(typeof aliceFakeId).toBe('number');
      expect(typeof groupFakeId).toBe('number');
      expect(isReservedFakeNumericString(String(aliceFakeId))).toBe(true);
      expect(isReservedFakeNumericString(String(bobFakeId))).toBe(true);
      expect(isReservedFakeNumericString(String(groupFakeId))).toBe(true);
      expect(aliceFakeId).toBeGreaterThan(FAKE_USER_ID_BASE);
      expect(groupFakeId).toBeGreaterThan(FAKE_GROUP_ID_BASE);

      const msg1Segments = msg1['message'] as Array<{
        type: string;
        data: Record<string, unknown>;
      }>;
      const atBob = msg1Segments[0]!;
      expect(atBob.type).toBe('at');
      expect(typeof atBob.data['qq']).toBe('string');
      expect(atBob.data['qq']).toBe(String(bobFakeId));
      expect(atBob.data['name']).toBe((msg2['sender'] as Record<string, unknown>)['nickname']);
      expect(msg1Segments[1]!.data['qq']).toBe('all');

      // Reply maps to exact same fake message_id as msg1.message_id
      const msg1FakeMsgId = msg1['message_id'] as number;
      expect(msg1FakeMsgId).toBeGreaterThan(FAKE_MESSAGE_ID_BASE);
      const msg2Segments = msg2['message'] as Array<{
        type: string;
        data: Record<string, unknown>;
      }>;
      expect(msg2Segments[0]!.type).toBe('reply');
      expect(msg2Segments[0]!.data['id']).toBe(String(msg1FakeMsgId));
      expect(recall['message_id']).toBe(msg1FakeMsgId);
      expect(recall['user_id']).toBe(aliceFakeId);
      expect(recall['operator_id']).toBe(bobFakeId);

      // Poke raw_info preserves structure and maps UIDs consistently
      const rawInfo = poke['raw_info'] as Array<Record<string, unknown>>;
      expect(rawInfo[0]!['uid']).toBe(String(bobFakeId));
      expect(rawInfo[1]!['txt']).toBe('戳了戳');
      expect(rawInfo[2]!['uid']).toBe(String(aliceFakeId));

      // Forward node maps Alice consistently
      const forwardSeg = msg2Segments[4]!;
      const forwardNodes = forwardSeg.data['content'] as Array<Record<string, unknown>>;
      expect(forwardNodes[0]!['user_id']).toBe(aliceFakeId);
      expect((forwardNodes[0]!['sender'] as Record<string, unknown>)['nickname']).toBe(
        (msg1['sender'] as Record<string, unknown>)['nickname'],
      );

      // 3. Structural fields preserved verbatim
      expect(events[0]!['post_type']).toBe('meta_event');
      expect(events[0]!['meta_event_type']).toBe('lifecycle');
      expect(events[1]!['meta_event_type']).toBe('heartbeat');
      expect(events[1]!['interval']).toBe(5000);
      expect(msg1['post_type']).toBe('message');
      expect(msg1['message_type']).toBe('group');
      expect(recall['notice_type']).toBe('group_recall');
      expect(poke['notice_type']).toBe('notify');
      expect(poke['sub_type']).toBe('poke');
      expect(events[6]!['notice_type']).toBe('group_increase');
      expect(events[7]!['notice_type']).toBe('group_decrease');

      const normalImg = msg1Segments[3]!;
      expect(normalImg.data['subType']).toBe(0);
      expect(normalImg.data['sub_type']).toBe(0);
      expect(normalImg.data['file_size']).toBe('24680');
      expect(String(normalImg.data['file'])).toMatch(/^[a-f]{32}\.jpg$/);
      expect(String(normalImg.data['url'])).toMatch(new RegExp(`^https://${FAKE_URL_HOST}/`));
      expect(String(normalImg.data['url'])).not.toContain('rkey');
      expect(String(normalImg.data['path'])).not.toContain('ZhangSan');

      const stickerImg = msg1Segments[4]!;
      expect(stickerImg.data['subType']).toBe(1);
      expect(stickerImg.data['sub_type']).toBe(1);
      expect(stickerImg.data['summary']).toBe('[动画表情]');

      const faceSeg = msg2Segments[2]!;
      expect(faceSeg.data['id']).toBe('355');
      expect(faceSeg.data['is_large']).toBe(true);
      expect(faceSeg.data['sub_type']).toBe(2);

      const mfaceSeg = msg2Segments[3]!;
      expect(String(mfaceSeg.data['emoji_id'])).toMatch(
        new RegExp(`^${FAKE_MFACE_EMOJI_HEX_PREFIX}[a-f]{24}$`),
      );
      expect(isReservedFakeNumericString(String(mfaceSeg.data['emoji_package_id']))).toBe(true);
      expect(mfaceSeg.data['key']).not.toBe('mface-struct-key-abc');
      expect(String(mfaceSeg.data['key'])).toMatch(/^anon-mkey-\d+$/);
      expect(mfaceSeg.data['summary']).toBe('[害羞]');
      expect(String(mfaceSeg.data['url'])).toMatch(new RegExp(`^https://${FAKE_URL_HOST}/`));
      expect(String(mfaceSeg.data['url'])).not.toContain('rkey');

      // 4. Sensitive values removed from raw text and CQ codes
      expect(outContent).not.toContain('123456789');
      expect(outContent).not.toContain('987654321');
      expect(outContent).not.toContain('666666666');
      expect(outContent).not.toContain('张三');
      expect(outContent).not.toContain('李四');
      expect(outContent).not.toContain('13812345678');
      expect(outContent).not.toContain('zhangsan@corp-mail.example.com');
      expect(outContent).not.toContain('secretTok999');
      expect(outContent).not.toContain('CAQSKrealRkeySecret123');
      expect(outContent).not.toContain('北京');

      // Length & type preservation in masked email and phone inside text
      const msg1Text = String(msg1Segments[2]!.data['text']);
      expect(msg1Text).not.toContain('54321');
      expect(msg1Text).toContain('********@*********.*******.***');
      expect(msg1Text).toContain('，QQ 9000000002');
      expect(msg1Text).toContain('*****'); // masked 5-digit 54321

      // Leak scan passes cleanly
      expect(scanCaptureContentForLeaks(outContent, outFile)).toEqual([]);
    } finally {
      temp.cleanup();
    }
  });

  it('supports --keep-map outside repo and rejects --keep-map inside repo', async () => {
    const temp = createTempDir();
    const inputFile = path.join(temp.dir, 'raw.jsonl');
    const outDir = path.join(temp.dir, 'out');
    const outsideMap = path.join(temp.dir, 'external-map.json');
    writeFileSync(inputFile, `${buildSyntheticRawCaptureLines().slice(0, 3).join('\n')}\n`, 'utf8');

    try {
      // 1. Inside repo -> rejected
      const errInside: string[] = [];
      const insideMap = path.join(process.cwd(), 'tmp-forbidden-map.json');
      const rejectCode = await runCaptureAnonCommand({
        inputPath: inputFile,
        outDir,
        keepMapPath: insideMap,
        errorOut: (l) => errInside.push(l),
      });
      expect(rejectCode).toBe(1);
      expect(errInside.join('\n')).toContain('仓库目录');
      expect(existsSync(insideMap)).toBe(false);

      // 2. Outside repo -> succeeds and persists stable map across second capture file
      const okCode = await runCaptureAnonCommand({
        inputPath: inputFile,
        outDir,
        keepMapPath: outsideMap,
        info: () => undefined,
        errorOut: () => undefined,
      });
      expect(okCode).toBe(0);
      expect(existsSync(outsideMap)).toBe(true);

      const secondInput = path.join(temp.dir, 'raw-day2.jsonl');
      const secondOut = path.join(temp.dir, 'out-day2');
      writeFileSync(secondInput, `${buildSyntheticRawCaptureLines()[2]!}\n`, 'utf8');
      const secondCode = await runCaptureAnonCommand({
        inputPath: secondInput,
        outDir: secondOut,
        keepMapPath: outsideMap,
        info: () => undefined,
        errorOut: () => undefined,
      });
      expect(secondCode).toBe(0);

      const day1 = parseAnonEvents(readFileSync(path.join(outDir, 'raw.anon.jsonl'), 'utf8'));
      const day2 = parseAnonEvents(
        readFileSync(path.join(secondOut, 'raw-day2.anon.jsonl'), 'utf8'),
      );
      expect(day2.events[0]!['user_id']).toBe(day1.events[2]!['user_id']);
      expect(day2.events[0]!['group_id']).toBe(day1.events[2]!['group_id']);
    } finally {
      temp.cleanup();
    }
  });

  it('leak scanner catches intentionally planted QQ numbers, nicknames, emails, phones, and rkey/token URLs', () => {
    const baseCleanLine = JSON.stringify({
      seq: 1,
      receivedAt: 1700000000000,
      frameType: 'text',
      raw: JSON.stringify({
        time: 1700000000,
        self_id: 9000000001,
        post_type: 'message',
        message_type: 'group',
        group_id: 9100000001,
        user_id: 9000000002,
        message_id: 9200000001,
        sender: { user_id: 9000000002, nickname: '群友A', card: '群名片-A' },
        message: [{ type: 'text', data: { text: '正常消息' } }],
        raw_message: '正常消息',
      }),
    });

    expect(scanCaptureContentForLeaks(baseCleanLine, 'clean.jsonl')).toEqual([]);

    // 1. Leaked QQ number in message text and user_id
    const leakedQq = baseCleanLine
      .replace('9000000002', '12345678')
      .replace('正常消息', '加我QQ 87654321');
    const qqFindings = scanCaptureContentForLeaks(leakedQq, 'leak-qq.jsonl');
    expect(
      qqFindings.some((f) => f.category === 'un-anonymized-id' && f.sample === '12345678'),
    ).toBe(true);
    expect(
      qqFindings.some((f) => f.category === 'un-anonymized-digits' && f.sample === '87654321'),
    ).toBe(true);

    // 2. Leaked nickname in sender.nickname, CQ code, and text (via forbiddenLiterals)
    const leakedNick = baseCleanLine
      .replace('群友A', '真名小明')
      .replace('正常消息', '欢迎 真名小明 [CQ:at,qq=9000000002,name=真名小红]');
    const nickFindings = scanCaptureContentForLeaks(leakedNick, 'leak-nick.jsonl', {
      forbiddenLiterals: ['真名小明'],
    });
    expect(nickFindings.some((f) => f.category === 'un-anonymized-nickname')).toBe(true);
    expect(
      nickFindings.some((f) => f.category === 'forbidden-literal' && f.sample === '真名小明'),
    ).toBe(true);

    // 3. Leaked email
    const leakedEmail = baseCleanLine.replace('正常消息', '邮箱 alice.real@qq.com');
    const emailFindings = scanCaptureContentForLeaks(leakedEmail, 'leak-email.jsonl');
    expect(emailFindings.some((f) => f.category === 'email')).toBe(true);

    // 4. Leaked mobile phone
    const leakedPhone = baseCleanLine.replace('正常消息', '手机 13987654321');
    const phoneFindings = scanCaptureContentForLeaks(leakedPhone, 'leak-phone.jsonl');
    expect(phoneFindings.some((f) => f.category === 'phone')).toBe(true);

    // 5. Leaked rkey URL and token URL
    const leakedRkeyUrl = baseCleanLine.replace(
      '正常消息',
      'https://multimedia.nt.qq.com.cn/download?appid=1407&rkey=CAQSKleaked',
    );
    expect(
      scanCaptureContentForLeaks(leakedRkeyUrl, 'leak-rkey.jsonl').some(
        (f) => f.category === 'rkey-url',
      ),
    ).toBe(true);

    const leakedTokenUrl = baseCleanLine.replace(
      '正常消息',
      'https://api.internal.example.com/v1/export?access_token=tok_secret_abc',
    );
    expect(
      scanCaptureContentForLeaks(leakedTokenUrl, 'leak-token.jsonl').some(
        (f) => f.category === 'token-url',
      ),
    ).toBe(true);
  });

  it('exits non-zero and deletes tainted output when post-output self-check detects a leak', async () => {
    const temp = createTempDir();
    const inputFile = path.join(temp.dir, 'raw.jsonl');
    const outDir = path.join(temp.dir, 'out');
    writeFileSync(inputFile, `${buildSyntheticRawCaptureLines().slice(0, 2).join('\n')}\n`, 'utf8');

    try {
      const stderr: string[] = [];
      const code = await runCaptureAnonCommand({
        inputPath: inputFile,
        outDir,
        errorOut: (l) => stderr.push(l),
        onBeforeSelfCheck: ([outPath]) => {
          // Simulate an un-anonymized line slipping into output before self-check
          const prev = readFileSync(outPath!, 'utf8');
          writeFileSync(
            outPath!,
            `${prev}${JSON.stringify({ post_type: 'message', user_id: 23456789, text: 'leak@real.com' })}\n`,
            'utf8',
          );
        },
      });

      expect(code).toBe(1);
      expect(stderr.join('\n')).toContain('自检失败');
      expect(existsSync(path.join(outDir, 'raw.anon.jsonl'))).toBe(false);
    } finally {
      temp.cleanup();
    }
  });

  it('preserves CaptureAnonymizer stability directly across repeated calls', () => {
    const anon = new CaptureAnonymizer();
    expect(anon.mapUserId(123456)).toBe(anon.mapUserId(123456));
    expect(anon.mapUserId('123456')).toBe(String(anon.mapUserId(123456)));
    expect(anon.mapGroupId(888888)).toBe(anon.mapGroupId(888888));
    expect(anon.mapNickname('小明')).toBe(anon.mapNickname('小明'));
    expect(anon.mapFileName('deadbeefdeadbeefdeadbeefdeadbeef.png')).toBe(
      anon.mapFileName('deadbeefdeadbeefdeadbeefdeadbeef.png'),
    );
    expect(anon.mapMfaceKey('a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6')).toBe(
      anon.mapMfaceKey('a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6'),
    );
  });

  it('regression (b41.38 #1/#2/#3): handles full-width/split digits, case-folded & single-char nicknames, nested forward/node, and mface tokens', () => {
    const realQq1 = '123456789';
    const realQq2 = '987654321';
    const realGroup = '654321987';
    const realKey = 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6';

    const event = {
      time: 1765000000,
      self_id: 111111111,
      post_type: 'message',
      message_type: 'group',
      sub_type: 'normal',
      group_id: Number(realGroup),
      user_id: Number(realQq1),
      message_id: 555666777,
      sender: {
        user_id: Number(realQq1),
        nickname: 'Alice',
        card: 'Alice老板',
        role: 'admin',
        title: '管理员',
      },
      message: [
        { type: 'at', data: { qq: realQq2, name: '猫' } },
        {
          type: 'text',
          data: {
            text: '我是Alice，小号 alice 和 Ａｌｉｃｅ 在用，猫 在吗，QQ １２３４５６７８９，拆分 123 456 789 和 123-456-789 和 123\u200b456\u200b789',
          },
        },
        {
          type: 'mface',
          data: {
            emoji_id: 'f1e2d3c4b5a6f1e2d3c4b5a6f1e2d3c4',
            emoji_package_id: '10086',
            key: realKey,
            summary: '[害羞]',
            url: 'https://cdn.example.com/mface/abc.gif?rkey=abcdef',
          },
        },
        {
          type: 'node',
          data: {
            user_id: Number(realQq2),
            nickname: '猫',
            content: [{ type: 'text', data: { text: '一层节点提到 Alice老板 和 alice' } }],
          },
        },
        {
          type: 'forward',
          data: {
            id: '778899001122',
            content: [
              {
                user_id: Number(realQq2),
                nickname: 'Bob',
                card: 'BobCard',
                content: [
                  {
                    type: 'forward',
                    data: {
                      id: 'nested-fwd-2',
                      content: [
                        {
                          type: 'node',
                          data: {
                            uin: Number(realQq1),
                            name: 'Bob',
                            content: [{ type: 'text', data: { text: '深层转发 Bob 与 猫' } }],
                          },
                        },
                      ],
                    },
                  },
                ],
                message: [{ type: 'text', data: { text: '内层 BobCard' } }],
              },
            ],
          },
        },
      ],
      raw_message: '[CQ:at,qq=987654321,name=猫]我是Alice，小号 alice 和 猫 在用',
    };

    const anon = new CaptureAnonymizer();
    const outLine = anon.anonymizeCaptureLine(JSON.stringify(event));

    for (const leaked of [
      realQq1,
      realQq2,
      realGroup,
      'Alice',
      'alice',
      'Ａｌｉｃｅ',
      'Alice老板',
      'Bob',
      'BobCard',
      '猫',
      '１２３４５６７８９',
      '123 456 789',
      '123-456-789',
      realKey,
      'f1e2d3c4b5a6f1e2d3c4b5a6f1e2d3c4',
      '10086',
    ]) {
      expect(outLine).not.toContain(leaked);
    }

    const findings = scanCaptureContentForLeaks(outLine, 'anon.jsonl', {
      forbiddenLiterals: [...anon.getForbiddenOriginals()],
    });
    expect(findings).toEqual([]);

    // Verify shared normalizer in leak-scan also catches all leak variants when deliberately planted
    const planted = JSON.stringify({
      post_type: 'message',
      user_id: 9000000001,
      sender: { user_id: 9000000001, nickname: '群友A' },
      message: [
        { type: 'text', data: { text: '漏网 alice １２３４５６７８９ 123-456-789 猫' } },
        {
          type: 'mface',
          data: {
            emoji_id: 'f1e2d3c4b5a6f1e2d3c4b5a6f1e2d3c4',
            emoji_package_id: '10086',
            key: realKey,
            summary: '[害羞]',
            url: 'https://example.invalid/onebot11/mface/item-0001.gif',
          },
        },
        {
          type: 'forward',
          data: {
            id: 'anon-fwd-0001',
            content: [{ user_id: 9000000002, nickname: 'Bob', message: [] }],
          },
        },
      ],
    });
    const plantedFindings = scanCaptureContentForLeaks(planted, 'planted.jsonl', {
      forbiddenLiterals: ['Alice', '猫'],
    });
    expect(
      plantedFindings.some((f) => f.category === 'forbidden-literal' && f.sample === 'alice'),
    ).toBe(true);
    expect(
      plantedFindings.some((f) => f.category === 'forbidden-literal' && f.sample === '猫'),
    ).toBe(true);
    expect(
      plantedFindings.some(
        (f) => f.category === 'un-anonymized-digits' && f.sample.includes('１２３'),
      ),
    ).toBe(true);
    expect(
      plantedFindings.some(
        (f) => f.category === 'un-anonymized-digits' && f.sample === '123-456-789',
      ),
    ).toBe(true);
    expect(plantedFindings.some((f) => f.category === 'un-anonymized-mface')).toBe(true);
    expect(plantedFindings.some((f) => f.category === 'un-anonymized-nickname')).toBe(true);
  });

  it('property test (b41.38 #1): randomized captures with case/full-width/split-digit/single-char/nested-forward variants always pass self-check with 0 leaks', () => {
    let seed = 0x5eed1234;
    const nextRand = (): number => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 0x100000000;
    };
    const pick = <T>(arr: readonly T[]): T => arr[Math.floor(nextRand() * arr.length)]!;

    const toFullWidthDigits = (digits: string): string =>
      digits.replace(/[0-9]/g, (d) => String.fromCharCode(0xff10 + Number(d)));
    const splitDigits = (digits: string, sep: string): string =>
      `${digits.slice(0, 3)}${sep}${digits.slice(3, 6)}${sep}${digits.slice(6)}`;
    const randomCase = (word: string): string =>
      Array.from(word)
        .map((ch) => (nextRand() > 0.5 ? ch.toUpperCase() : ch.toLowerCase()))
        .join('');

    const cjkSingleChars = ['猫', '犬', '鸟', '狐', '鱼', '星'];
    const latinNames = ['Alice', 'Bobby', 'Charlie', 'Delta', 'Echo'];

    for (let trial = 0; trial < 40; trial += 1) {
      const qq1 = String(100_000_000 + Math.floor(nextRand() * 800_000_000));
      const qq2 = String(100_000_000 + Math.floor(nextRand() * 800_000_000));
      const group = String(200_000_000 + Math.floor(nextRand() * 700_000_000));
      const nick1 = pick(latinNames);
      const nick2 = pick(cjkSingleChars);
      const card1 = `${nick1}-组长`;
      const mfaceKey = Array.from({ length: 32 }, () =>
        Math.floor(nextRand() * 16).toString(16),
      ).join('');
      const sep = pick([' ', '-', '.', '\u200b']);
      const qqVariant = nextRand() > 0.5 ? toFullWidthDigits(qq1) : splitDigits(qq1, sep);
      const nickVariant =
        nextRand() > 0.5
          ? randomCase(nick1)
          : Array.from(nick1)
              .map((c) => String.fromCharCode(c.charCodeAt(0) + 0xfee0))
              .join('');

      const event = {
        time: 1765000000 + trial,
        self_id: 111111111,
        post_type: 'message',
        message_type: 'group',
        group_id: Number(group),
        user_id: Number(qq1),
        message_id: 300000000 + trial,
        sender: {
          user_id: Number(qq1),
          nickname: nick1,
          card: card1,
        },
        message: [
          { type: 'at', data: { qq: qq2, name: nick2 } },
          {
            type: 'text',
            data: {
              text: `联系 ${nickVariant} 和 ${nick2}，号 ${qqVariant}，名片 ${card1}`,
            },
          },
          {
            type: 'mface',
            data: {
              emoji_id: mfaceKey.split('').reverse().join(''),
              emoji_package_id: String(10000 + trial),
              key: mfaceKey,
              summary: '[贴纸]',
              url: `https://gxh.vip.qq.com/club/item/${trial}.gif?rkey=${mfaceKey}`,
            },
          },
          {
            type: 'forward',
            data: {
              id: `fwd-${trial}`,
              content: [
                {
                  user_id: Number(qq2),
                  nickname: nick2,
                  content: [
                    {
                      type: 'node',
                      data: {
                        uin: Number(qq1),
                        nickname: nick1,
                        content: [
                          { type: 'text', data: { text: `嵌套 ${nickVariant} ${qqVariant}` } },
                        ],
                      },
                    },
                  ],
                },
              ],
            },
          },
        ],
        raw_message: `[CQ:at,qq=${qq2},name=${nick2}]${nickVariant} ${nick2}`,
      };

      const anon = new CaptureAnonymizer();
      const outLine = anon.anonymizeCaptureLine(JSON.stringify(event));
      const findings = scanCaptureContentForLeaks(outLine, `prop-${trial}.jsonl`, {
        forbiddenLiterals: anon.getForbiddenOriginals(),
      });
      expect(findings).toEqual([]);
      expect(outLine).not.toContain(qq1);
      expect(outLine).not.toContain(qq2);
      expect(outLine).not.toContain(group);
      expect(outLine).not.toContain(card1);
      expect(outLine).not.toContain(mfaceKey);
    }
  });

  it('regression (b41.38 #5/#9): supports --skip-bad-lines on truncated JSONL and --allow-numeric-key for unknown numeric metadata', async () => {
    const temp = createTempDir();
    const halfInput = path.join(temp.dir, 'half-line.jsonl');
    const outDirStrict = path.join(temp.dir, 'out-strict');
    const outDirSkip = path.join(temp.dir, 'out-skip');

    const goodLine = JSON.stringify({
      seq: 1,
      receivedAt: 1765000000000,
      frameType: 'text',
      raw: JSON.stringify({
        time: 1765000000,
        self_id: 123456789,
        post_type: 'meta_event',
        meta_event_type: 'heartbeat',
        interval: 5000,
        custom_metric: 54321,
      }),
    });
    const badHalfLine = '{"seq":2,"receivedAt":1765000001000,"frameType":"te';
    writeFileSync(halfInput, `${goodLine}\n${badHalfLine}`, 'utf8');

    try {
      // 1. Default strict mode fails on half-line
      const strictErrs: string[] = [];
      const strictCode = await runCli(['capture-anon', halfInput, '--out', outDirStrict], {
        stdout: () => undefined,
        stderr: (l) => strictErrs.push(l),
      });
      expect(strictCode).toBe(1);
      expect(strictErrs.join('\n')).toContain('第 2 行');

      // 2. --skip-bad-lines without --allow-numeric-key fails on unknown numeric key `custom_metric` with CLI hint
      const hintErrs: string[] = [];
      const hintCode = await runCli(
        ['capture-anon', halfInput, '--out', outDirSkip, '--skip-bad-lines'],
        {
          stdout: () => undefined,
          stderr: (l) => hintErrs.push(l),
        },
      );
      expect(hintCode).toBe(1);
      expect(hintErrs.join('\n')).toContain('--allow-numeric-key custom_metric');

      // 3. --skip-bad-lines + --allow-numeric-key custom_metric succeeds and excludes bad line content
      const okOut: string[] = [];
      const okErrs: string[] = [];
      const okCode = await runCli(
        [
          'capture-anon',
          halfInput,
          '--out',
          outDirSkip,
          '--skip-bad-lines',
          '--allow-numeric-key',
          'custom_metric',
        ],
        {
          stdout: (l) => okOut.push(l),
          stderr: (l) => okErrs.push(l),
        },
      );
      expect(okCode).toBe(0);
      expect(okErrs).toEqual([]);
      expect(okOut.join('\n')).toContain('跳过坏行=1');
      const anonContent = readFileSync(path.join(outDirSkip, 'half-line.anon.jsonl'), 'utf8');
      expect(anonContent).not.toContain('"seq":2');
      expect(anonContent).not.toContain('123456789');
      const dataLines = anonContent
        .split(/\r?\n/)
        .filter((l) => l.trim().length > 0 && !l.startsWith('#'));
      expect(dataLines).toHaveLength(1);
      const parsedRecord = JSON.parse(dataLines[0]!) as CaptureFrameRecord;
      expect((JSON.parse(parsedRecord.raw) as Record<string, unknown>)['custom_metric']).toBe(
        54321,
      );
    } finally {
      temp.cleanup();
    }
  });
});
