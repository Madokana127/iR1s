import { describe, expect, it } from 'vitest';
import { APP_NAME } from '../../src/config/index.js';
import {
  detectAddressing,
  detectAddressingSync,
  matchAliasWithBoundary,
  mergeBotAliases,
} from '../../src/core/addressing.js';
import type { ChatMessage } from '../../src/core/events.js';
import { SqliteStore } from '../../src/store/index.js';

function makeMessage(overrides: Partial<ChatMessage> & { messageId: string }): ChatMessage {
  return {
    platform: 'onebot11',
    groupId: 'g-100',
    sender: {
      userId: 'u-alice',
      nickname: 'Alice',
    },
    timestamp: 1_765_000_000_000,
    segments: [{ type: 'text', text: 'hello' }],
    isSelf: false,
    ...overrides,
  };
}

describe('addressing detection', () => {
  it('detects strong signals for structured @self and reply to bot message via Store lookup', async () => {
    const store = await SqliteStore.open({ path: ':memory:' });
    try {
      const botMessage = makeMessage({
        messageId: 'msg-bot-1',
        sender: { userId: 'bot-1', nickname: APP_NAME },
        isSelf: true,
        segments: [{ type: 'text', text: '我是之前的回复' }],
      });
      await store.insertMessage(botMessage);

      const userMessage = makeMessage({
        messageId: 'msg-user-1',
        sender: { userId: 'u-bob', nickname: 'Bob' },
        segments: [{ type: 'text', text: '有人在吗' }],
      });
      await store.insertMessage(userMessage);

      // 1) Structured @self
      const atSelf = await detectAddressing({
        message: makeMessage({
          messageId: 'm-at-self',
          segments: [
            { type: 'at', userId: 'bot-1', name: '随便啥昵称' },
            { type: 'text', text: '帮我看一下' },
          ],
        }),
        selfUserId: 'bot-1',
        store,
      });
      expect(atSelf.strength).toBe('strong');
      expect(atSelf.isDirectMention).toBe(true);
      expect(atSelf.signals.map((s) => s.kind)).toEqual(['at_self']);

      // 2) Reply to bot's own message (resolved from Store via isSelf)
      const replySelf = await detectAddressing({
        message: makeMessage({
          messageId: 'm-reply-self',
          replyToMessageId: 'msg-bot-1',
          segments: [{ type: 'text', text: '我也觉得' }],
        }),
        selfUserId: 'bot-1',
        store,
      });
      expect(replySelf.strength).toBe('strong');
      expect(replySelf.isDirectMention).toBe(true);
      expect(replySelf.replyTargetIsSelf).toBe(true);
      expect(replySelf.signals.map((s) => s.kind)).toEqual(['reply_to_self']);

      // 3) Reply via reply segment when replyToMessageId is omitted
      const replySegmentSelf = await detectAddressing({
        message: makeMessage({
          messageId: 'm-reply-seg',
          segments: [
            { type: 'reply', messageId: 'msg-bot-1' },
            { type: 'text', text: '同意' },
          ],
        }),
        selfUserId: 'bot-1',
        store,
      });
      expect(replySegmentSelf.isDirectMention).toBe(true);

      // 4) Reply to non-bot message or unknown message must NOT trigger strong mention
      const replyOther = await detectAddressing({
        message: makeMessage({
          messageId: 'm-reply-other',
          replyToMessageId: 'msg-user-1',
        }),
        selfUserId: 'bot-1',
        store,
      });
      expect(replyOther.strength).toBe('none');
      expect(replyOther.isDirectMention).toBe(false);
      expect(replyOther.replyTargetIsSelf).toBe(false);

      const replyMissing = await detectAddressing({
        message: makeMessage({
          messageId: 'm-reply-missing',
          replyToMessageId: 'does-not-exist',
        }),
        selfUserId: 'bot-1',
        store,
      });
      expect(replyMissing.isDirectMention).toBe(false);
      expect(replyMissing.replyTargetIsSelf).toBe(false);
    } finally {
      await store.close();
    }
  });

  it('never treats @all, impersonating nicknames/cards, or @other display names as addressing signals', () => {
    const atAll = detectAddressingSync({
      message: makeMessage({
        messageId: 'm-at-all',
        segments: [
          { type: 'at', userId: 'all', name: '全体成员' },
          { type: 'text', text: '通知一下' },
        ],
      }),
      selfUserId: 'bot-1',
      aliases: [APP_NAME, '小橘'],
    });
    expect(atAll.strength).toBe('none');
    expect(atAll.isDirectMention).toBe(false);

    // Sender whose nickname/card impersonates bot alias or @other whose name is bot alias
    const spoofed = detectAddressingSync({
      message: makeMessage({
        messageId: 'm-spoof',
        sender: {
          userId: 'u-spoof',
          nickname: APP_NAME,
          card: '小橘',
        },
        segments: [
          { type: 'at', userId: 'u-someone-else', name: APP_NAME },
          { type: 'text', text: '今天天气不错' },
        ],
      }),
      selfUserId: 'bot-1',
      aliases: [APP_NAME, '小橘'],
    });
    expect(spoofed.strength).toBe('none');
    expect(spoofed.isDirectMention).toBe(false);
    expect(spoofed.hasWeakSignal).toBe(false);
  });

  it('matches explicit aliases only with script-aware word boundaries as weak signals', () => {
    expect(matchAliasWithBoundary(`@${APP_NAME} 在吗`, APP_NAME)).toBe(true);
    expect(matchAliasWithBoundary(`hello ${APP_NAME.toLowerCase()}!`, APP_NAME)).toBe(true);
    expect(matchAliasWithBoundary(`${APP_NAME}在不在`, APP_NAME)).toBe(true);
    expect(matchAliasWithBoundary(`os${APP_NAME.toLowerCase()}`, APP_NAME)).toBe(false);
    expect(matchAliasWithBoundary(`${APP_NAME}2`, APP_NAME)).toBe(false);

    expect(matchAliasWithBoundary('小橘，帮个忙', '小橘')).toBe(true);
    expect(matchAliasWithBoundary('@小橘 你好', '小橘')).toBe(true);
    expect(matchAliasWithBoundary('小橘子真好吃', '小橘')).toBe(false);
    expect(matchAliasWithBoundary('c++好难', 'c++')).toBe(true);

    const weakResult = detectAddressingSync({
      message: makeMessage({
        messageId: 'm-weak',
        segments: [{ type: 'text', text: `问一下 ${APP_NAME} 怎么看` }],
      }),
      selfUserId: 'bot-1',
      aliases: [APP_NAME, '小橘'],
    });
    expect(weakResult.strength).toBe('weak');
    expect(weakResult.isDirectMention).toBe(false);
    expect(weakResult.hasWeakSignal).toBe(true);
    expect(weakResult.signals).toEqual([{ kind: 'alias', strength: 'weak', detail: APP_NAME }]);
  });

  it('ignores self messages and knownBotIds by default', () => {
    const selfMsg = detectAddressingSync({
      message: makeMessage({
        messageId: 'm-self',
        sender: { userId: 'bot-1', nickname: APP_NAME },
        isSelf: false,
        segments: [{ type: 'at', userId: 'bot-1' }],
      }),
      selfUserId: 'bot-1',
    });
    expect(selfMsg.ignoredAsSelf).toBe(true);
    expect(selfMsg.isDirectMention).toBe(false);

    const botMsg = detectAddressingSync({
      message: makeMessage({
        messageId: 'm-known-bot',
        sender: { userId: 'other-bot-99', nickname: '其他机器人' },
        segments: [
          { type: 'at', userId: 'bot-1' },
          { type: 'text', text: `${APP_NAME} hello` },
        ],
      }),
      selfUserId: 'bot-1',
      aliases: [APP_NAME],
      knownBotIds: ['other-bot-99'],
    });
    expect(botMsg.ignoredAsKnownBot).toBe(true);
    expect(botMsg.strength).toBe('none');
    expect(botMsg.isDirectMention).toBe(false);

    const allowedBotMsg = detectAddressingSync({
      message: makeMessage({
        messageId: 'm-known-bot-allowed',
        sender: { userId: 'other-bot-99', nickname: '其他机器人' },
        segments: [{ type: 'at', userId: 'bot-1' }],
      }),
      selfUserId: 'bot-1',
      knownBotIds: ['other-bot-99'],
      allowKnownBots: true,
    });
    expect(allowedBotMsg.ignoredAsKnownBot).toBe(false);
    expect(allowedBotMsg.isDirectMention).toBe(true);
  });

  it('b41.28 regressions: verifies pre-resolved replyTargetMessage id/platform/groupId match and uses Unicode Han script boundaries', () => {
    // 1) Mismatched pre-supplied replyTargetMessage (different messageId, groupId, or platform) must NOT trigger reply_to_self
    const wrongId = detectAddressingSync({
      message: makeMessage({
        messageId: 'm-reply-mismatch-id',
        platform: 'sim',
        groupId: 'g-1',
        segments: [{ type: 'reply', messageId: 'human-msg' }],
      }),
      selfUserId: 'bot-1',
      replyTargetMessage: makeMessage({
        messageId: 'other-msg',
        platform: 'sim',
        groupId: 'g-1',
        sender: { userId: 'bot-1', nickname: APP_NAME },
        isSelf: true,
      }),
    });
    expect(wrongId.strength).toBe('none');
    expect(wrongId.isDirectMention).toBe(false);
    expect(wrongId.replyTargetIsSelf).toBe(false);

    const wrongGroup = detectAddressingSync({
      message: makeMessage({
        messageId: 'm-reply-mismatch-group',
        platform: 'sim',
        groupId: 'g-1',
        segments: [{ type: 'reply', messageId: 'bot-msg-shared' }],
      }),
      selfUserId: 'bot-1',
      replyTargetMessage: makeMessage({
        messageId: 'bot-msg-shared',
        platform: 'sim',
        groupId: 'other-group',
        sender: { userId: 'bot-1', nickname: APP_NAME },
        isSelf: true,
      }),
    });
    expect(wrongGroup.strength).toBe('none');
    expect(wrongGroup.isDirectMention).toBe(false);

    const wrongPlatform = detectAddressingSync({
      message: makeMessage({
        messageId: 'm-reply-mismatch-platform',
        platform: 'qqbot',
        groupId: 'g-1',
        segments: [{ type: 'reply', messageId: 'bot-msg-shared' }],
      }),
      selfUserId: 'bot-1',
      replyTargetMessage: makeMessage({
        messageId: 'bot-msg-shared',
        platform: 'onebot11',
        groupId: 'g-1',
        sender: { userId: 'bot-1', nickname: APP_NAME },
        isSelf: true,
      }),
    });
    expect(wrongPlatform.strength).toBe('none');
    expect(wrongPlatform.isDirectMention).toBe(false);

    // 2) Unicode Han script boundary covers CJK Extension B characters like 𠮷 (U+20BB7)
    expect(matchAliasWithBoundary('王𠮷刚进群', '王')).toBe(false);
    expect(matchAliasWithBoundary('王，刚进群', '王')).toBe(true);
    expect(matchAliasWithBoundary('𠮷，在吗', '𠮷')).toBe(true);
    expect(matchAliasWithBoundary('小𠮷子', '𠮷')).toBe(false);
  });

  it('b41.103: filters generic placeholders only on personaAliases while preserving verified QQ display names like AI/助手 and ignoring URL substrings', () => {
    const merged = mergeBotAliases({
      manualAliases: ['Bot', 'kiri'],
      personaAliases: ['XiaoYuan', 'KIRI', 'persona', 'AI', '助手'],
      selfDisplayName: 'AI',
      verifiedDisplayNames: ['助手', '小鸢', 'XIAOYUAN'],
    });
    // Preserves manual alias even if generic ('Bot'), drops generic personaAliases ('persona', 'AI', '助手'),
    // and keeps verified QQ display names/cards ('AI', '助手', '小鸢') while deduplicating case-insensitively.
    expect(merged).toEqual(['Bot', 'kiri', 'XiaoYuan', 'AI', '助手', '小鸢']);

    // Verified QQ name 'AI' matches case-insensitively on word boundary without matching inside 'openai'
    const aiBoundaryMiss = detectAddressingSync({
      message: makeMessage({
        messageId: 'm-alias-openai',
        segments: [{ type: 'text', text: 'openai 新模型效果如何' }],
      }),
      selfUserId: 'bot-1',
      aliases: merged,
    });
    expect(aiBoundaryMiss.strength).toBe('none');
    expect(aiBoundaryMiss.hasWeakSignal).toBe(false);

    const aiBoundaryHit = detectAddressingSync({
      message: makeMessage({
        messageId: 'm-alias-ai-hit',
        segments: [{ type: 'text', text: 'ai 过来帮忙看一下' }],
      }),
      selfUserId: 'bot-1',
      aliases: merged,
    });
    expect(aiBoundaryHit.strength).toBe('weak');
    expect(aiBoundaryHit.hasWeakSignal).toBe(true);
    expect(aiBoundaryHit.signals.map((s) => s.detail)).toEqual(['AI']);

    // Persona-only generic names without verified display names stay excluded
    const personaOnly = mergeBotAliases({
      personaAliases: ['AI', '助手', 'persona', '小鸢'],
    });
    expect(personaOnly).toEqual(['小鸢']);

    // Case-insensitive match with boundary safety
    const caseHit = detectAddressingSync({
      message: makeMessage({
        messageId: 'm-alias-case',
        segments: [{ type: 'text', text: 'hey XIAOYUAN, can you check this?' }],
      }),
      selfUserId: 'bot-1',
      aliases: merged,
    });
    expect(caseHit.strength).toBe('weak');
    expect(caseHit.hasWeakSignal).toBe(true);
    expect(caseHit.signals.map((s) => s.detail)).toEqual(['XiaoYuan']);

    // Word-boundary protection: substring inside word or Han compound does not trigger
    const substringMiss = detectAddressingSync({
      message: makeMessage({
        messageId: 'm-alias-sub',
        segments: [{ type: 'text', text: 'myxiaoyuanapp / kirigamine / 小鸢妹' }],
      }),
      selfUserId: 'bot-1',
      aliases: merged,
    });
    expect(substringMiss.strength).toBe('none');
    expect(substringMiss.hasWeakSignal).toBe(false);
    expect(substringMiss.signals).toEqual([]);

    // URL containing alias must NOT count as calling the bot
    const urlMiss = detectAddressingSync({
      message: makeMessage({
        messageId: 'm-alias-url',
        segments: [{ type: 'text', text: '文档在这里 https://example.com/xiaoyuan/docs?k=kiri' }],
      }),
      selfUserId: 'bot-1',
      aliases: merged,
    });
    expect(urlMiss.strength).toBe('none');
    expect(urlMiss.hasWeakSignal).toBe(false);
    expect(urlMiss.signals).toEqual([]);
  });
});
