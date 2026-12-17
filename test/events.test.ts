import { describe, expect, it } from 'vitest';
import {
  DEFAULT_SENDER_NICKNAME,
  abbreviateUserId,
  deserializeChatMessage,
  deserializeSegments,
  extractPlainText,
  formatSenderDisplayName,
  isChatMessage,
  isReliableDisplayName,
  isSegment,
  normalizeChatMessage,
  serializeChatMessage,
  serializeSegments,
  type ChatMessage,
  type OutgoingMessage,
  type Segment,
} from '../src/core/events.js';

describe('events model and serialization', () => {
  it('constructs and round-trips OneBot 11 segments losslessly with raw payloads', () => {
    const rawOneBotImage = {
      type: 'image',
      data: {
        file: 'abc123.jpg',
        url: 'https://multimedia.nt.qq.com.cn/download?rkey=test',
        sub_type: 0,
        file_size: '12345',
      },
    };

    const rawOneBotSticker = {
      type: 'image',
      data: {
        file: 'meme.gif',
        url: 'https://multimedia.nt.qq.com.cn/download?rkey=meme',
        sub_type: 1,
        summary: '[动画表情]',
      },
    };

    const rawMarketFace = {
      type: 'mface',
      data: {
        emoji_id: 'e12345',
        emoji_package_id: '10086',
        key: 'secret-key',
        summary: '[害羞]',
        url: 'https://gxh.vip.qq.com/club/item/parcel/item/e1/e12345/raw300.gif',
      },
    };

    const rawSuperFace = {
      type: 'face',
      data: { id: '355', is_large: true },
    };

    const rawForward = {
      type: 'forward',
      data: { id: 'fwd-999' },
    };

    const rawUnknown = {
      type: 'record',
      data: { file: 'voice.amr', url: 'https://example.com/voice.amr' },
    };

    const segments: Segment[] = [
      { type: 'reply', messageId: 'msg-100', raw: { type: 'reply', data: { id: 'msg-100' } } },
      { type: 'at', userId: '123456', name: '小明', raw: { type: 'at', data: { qq: '123456' } } },
      { type: 'text', text: '看看这个', raw: { type: 'text', data: { text: '看看这个' } } },
      {
        type: 'image',
        file: 'abc123.jpg',
        url: 'https://multimedia.nt.qq.com.cn/download?rkey=test',
        subType: 0,
        size: 12345,
        raw: rawOneBotImage,
      },
      {
        type: 'sticker',
        file: 'meme.gif',
        url: 'https://multimedia.nt.qq.com.cn/download?rkey=meme',
        subType: 1,
        sourceKind: 'image_sticker',
        summary: '[动画表情]',
        raw: rawOneBotSticker,
      },
      {
        type: 'sticker',
        url: 'https://gxh.vip.qq.com/club/item/parcel/item/e1/e12345/raw300.gif',
        sourceKind: 'market_face',
        emojiId: 'e12345',
        packageId: '10086',
        key: 'secret-key',
        summary: '[害羞]',
        raw: rawMarketFace,
      },
      {
        type: 'face',
        faceId: '355',
        name: '超级表情',
        isLarge: true,
        raw: rawSuperFace,
      },
      {
        type: 'forward',
        forwardId: 'fwd-999',
        nodes: [
          {
            senderId: '10001',
            senderName: '群友A',
            timestamp: 1765000000000,
            segments: [{ type: 'text', text: '转发内容' }],
          },
        ],
        raw: rawForward,
      },
      {
        type: 'unknown',
        originalType: 'record',
        raw: rawUnknown,
      },
    ];

    const message: ChatMessage = {
      platform: 'onebot11',
      groupId: '888888',
      messageId: 'msg-101',
      sender: {
        userId: '123456',
        nickname: '小明',
        card: '群名片-小明',
      },
      timestamp: 1765000123456,
      segments,
      replyToMessageId: 'msg-100',
      isSelf: false,
    };

    const json = serializeChatMessage(message);
    const decoded = deserializeChatMessage(json);
    expect(decoded).toEqual(message);

    const decodedSegments = deserializeSegments(serializeSegments(segments));
    expect(decodedSegments).toEqual(segments);

    const plain = extractPlainText(segments);
    expect(plain).toContain('@小明');
    expect(plain).toContain('看看这个');
    expect(plain).toContain('[图片]');
    expect(plain).toContain('[动画表情]');
    expect(plain).toContain('[害羞]');
    expect(plain).toContain('[表情:超级表情]');
    expect(plain).toContain('[聊天记录]');
    expect(plain).toContain('[record]');
  });

  it('constructs and round-trips Official QQ Bot attachments losslessly', () => {
    const rawAttachment = {
      content_type: 'image/jpeg',
      filename: 'photo.jpg',
      url: 'https://multimedia.nt.qq.com.cn/download?appid=xxx&fileid=xxx&rkey=xxx&spec=0',
      width: 1920,
      height: 1080,
      size: 256000,
    };

    const message: ChatMessage = {
      platform: 'qqbot',
      groupId: 'B2C3D4E5F6A1B2C3D4E5F6A1B2C3D4E5',
      messageId: 'ROBOT1.0_yyyyyyyy',
      sender: {
        userId: 'C3D4E5F6A1B2C3D4E5F6A1B2C3D4E5F6',
        nickname: '小红',
      },
      timestamp: Date.parse('2026-07-21T09:30:00+08:00'),
      segments: [
        { type: 'at', userId: 'all' },
        { type: 'text', text: '分享一张今天的风景照' },
        {
          type: 'image',
          url: rawAttachment.url,
          filename: rawAttachment.filename,
          contentType: rawAttachment.content_type,
          width: rawAttachment.width,
          height: rawAttachment.height,
          size: rawAttachment.size,
          raw: rawAttachment,
        },
      ],
      isSelf: false,
    };

    const decoded = deserializeChatMessage(serializeChatMessage(message));
    expect(decoded).toEqual(message);
    expect(extractPlainText(decoded.segments)).toBe('@全体成员 分享一张今天的风景照 [图片]');

    const outgoing: OutgoingMessage = {
      replyTo: message.messageId,
      segments: [{ type: 'text', text: '真好看' }],
    };
    expect(outgoing.replyTo).toBe('ROBOT1.0_yyyyyyyy');
  });

  it('validates runtime payloads and rejects malformed serialized input', () => {
    expect(isSegment({ type: 'text', text: 'ok' })).toBe(true);
    expect(isSegment({ type: 'unknown', raw: { foo: 1 } })).toBe(true);
    expect(isSegment({ type: 'unknown' })).toBe(false);
    expect(isSegment({ type: 'invalid', text: 'no' })).toBe(false);

    expect(
      isChatMessage({
        platform: 'discord',
        groupId: '1',
        messageId: '2',
        sender: { userId: '3', nickname: 'a' },
        timestamp: 1,
        segments: [],
        isSelf: false,
      }),
    ).toBe(false);

    expect(() => deserializeSegments('{"not":"array"}')).toThrow('Invalid segments JSON payload');
    expect(() => deserializeChatMessage('{"platform":"sim"}')).toThrow(
      'Invalid ChatMessage JSON payload',
    );
  });

  it('accepts official QQ Bot payload with omitted author username and applies consistent default + display fallback', () => {
    const rawWithoutNickname = {
      platform: 'qqbot',
      groupId: 'B2C3D4E5F6A1B2C3D4E5F6A1B2C3D4E5',
      messageId: 'ROBOT1.0_missing_username',
      sender: {
        userId: 'A1B2C3D4E5F6A1B2C3D4E5F6A1B2C3D4',
      },
      timestamp: Date.parse('2026-11-14T09:30:00Z'),
      segments: [{ type: 'text', text: 'hello' }],
      isSelf: false,
    };

    expect(isChatMessage(rawWithoutNickname)).toBe(true);

    const normalized = normalizeChatMessage(rawWithoutNickname as ChatMessage);
    expect(normalized.sender.nickname).toBe(DEFAULT_SENDER_NICKNAME);

    const roundTripped = deserializeChatMessage(
      serializeChatMessage(rawWithoutNickname as ChatMessage),
    );
    expect(roundTripped).toEqual(normalized);
    expect(roundTripped.sender.nickname).toBe('');

    expect(abbreviateUserId('A1B2C3D4E5F6A1B2C3D4E5F6A1B2C3D4')).toBe('A1B2C3...C3D4');
    expect(abbreviateUserId('12345678')).toBe('12345678');
    expect(formatSenderDisplayName(roundTripped.sender)).toBe('A1B2C3...C3D4');
    expect(
      formatSenderDisplayName({ userId: 'A1B2C3D4E5F6A1B2C3D4E5F6A1B2C3D4', nickname: '小明' }),
    ).toBe('小明');
    expect(
      formatSenderDisplayName({
        userId: 'A1B2C3D4E5F6A1B2C3D4E5F6A1B2C3D4',
        nickname: '小明',
        card: '群名片',
      }),
    ).toBe('群名片');
  });

  it('validates and preserves M1-0 lifecycle fields (isHistoryBackfill, revision, recalled tombstone, passiveToken)', () => {
    const recalledMessage: ChatMessage = {
      platform: 'sim',
      groupId: 'g1',
      messageId: 'm-recalled',
      sender: { userId: 'u1', nickname: 'Alice' },
      timestamp: 1765000000000,
      segments: [],
      isSelf: false,
      isHistoryBackfill: true,
      revision: 2,
      recalled: true,
      recalledAt: 1765000005000,
      recalledBy: 'admin-1',
    };

    expect(isChatMessage(recalledMessage)).toBe(true);
    expect(deserializeChatMessage(serializeChatMessage(recalledMessage))).toEqual(recalledMessage);

    expect(
      isChatMessage({
        ...recalledMessage,
        revision: 0,
      }),
    ).toBe(false);

    expect(
      isChatMessage({
        ...recalledMessage,
        revision: Number.MAX_SAFE_INTEGER,
      }),
    ).toBe(true);

    expect(
      isChatMessage({
        ...recalledMessage,
        revision: Number.MAX_SAFE_INTEGER + 1,
      }),
    ).toBe(false);

    expect(abbreviateUserId('12345😀abcdefgh')).toBe('12345😀...efgh');
    expect(abbreviateUserId('12345😀abcdefgh').isWellFormed()).toBe(true);

    expect(
      isChatMessage({
        ...recalledMessage,
        isHistoryBackfill: 'yes',
      }),
    ).toBe(false);

    const outgoing: OutgoingMessage = {
      replyTo: 'ui-quote-1',
      passiveToken: 'passive-token-xyz',
      idempotencyKey: 'idem-abc',
      interaction: true,
      segments: [{ type: 'text', text: 'hello' }],
    };
    expect(outgoing.replyTo).toBe('ui-quote-1');
    expect(outgoing.passiveToken).toBe('passive-token-xyz');
    expect(outgoing.idempotencyKey).toBe('idem-abc');
    expect(outgoing.interaction).toBe(true);

    // Reliable display name rejects nickname===ID, 32-hex openids, control tags, and @all spoofing
    const hexId = '0123456789ABCDEF0123456789ABCDEF';
    expect(isReliableDisplayName(hexId, hexId)).toBeUndefined();
    expect(isReliableDisplayName('FAKE_U1', 'FAKE_U1')).toBeUndefined();
    expect(isReliableDisplayName('@FAKE_U1', 'FAKE_U1')).toBeUndefined();
    expect(isReliableDisplayName(hexId, 'OTHER_UID')).toBeUndefined();
    expect(isReliableDisplayName('<qqbot-at-everyone />', 'FAKE_U1')).toBeUndefined();
    expect(isReliableDisplayName('全体成员', 'FAKE_U1')).toBeUndefined();
    expect(isReliableDisplayName('Alice', 'FAKE_U1')).toBe('Alice');
    expect(formatSenderDisplayName({ userId: hexId, nickname: hexId })).toBe('012345...CDEF');
  });
});
