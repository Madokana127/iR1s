import { describe, expect, it } from 'vitest';
import { createDefaultHumanizeConfig } from '../../src/config/index.js';
import type { ChatMessage } from '../../src/core/events.js';
import {
  applyReplyAndAtPolicy,
  collectRecentBotTexts,
  computeTextSimilarity,
  computeTypingDelayMs,
  countGraphemes,
  findSimilarMessage,
  humanizeReplies,
  segmentReplyText,
} from '../../src/core/humanize.js';

const NOW = 1_765_000_000_000;

function makeMessage(overrides: Partial<ChatMessage> & { messageId: string }): ChatMessage {
  return {
    platform: 'onebot11',
    groupId: 'g-100',
    sender: {
      userId: 'u-alice',
      nickname: 'Alice',
    },
    timestamp: NOW - 30_000,
    segments: [{ type: 'text', text: '聊点啥' }],
    isSelf: false,
    ...overrides,
  };
}

function makeSequenceRng(values: readonly number[]): () => number {
  let idx = 0;
  return () => {
    const val = values[idx] ?? values[values.length - 1] ?? 0.5;
    idx += 1;
    return val;
  };
}

describe('humanize (M1-4)', () => {
  describe('segmentReplyText', () => {
    it('returns empty array for empty/whitespace input and keeps short sentences intact', () => {
      expect(segmentReplyText('')).toEqual([]);
      expect(segmentReplyText('   \n\t  ')).toEqual([]);
      expect(segmentReplyText('行，没问题！好的。')).toEqual(['行，没问题！好的。']);
      expect(segmentReplyText('笑死，这谁顶得住啊～')).toEqual(['笑死，这谁顶得住啊～']);
    });

    it('splits at sentence-end punctuation while preserving Chinese punctuation style verbatim', () => {
      const input =
        '笑死，这也太离谱了吧！不过说真的，你确定要这么干吗？！我觉得还是先看看情况比较好……真的。';
      const parts = segmentReplyText(input);
      expect(parts).toEqual([
        '笑死，这也太离谱了吧！',
        '不过说真的，你确定要这么干吗？！',
        '我觉得还是先看看情况比较好……真的。',
      ]);
      // Ensure original fullwidth/Chinese punctuation was never rewritten to ASCII
      expect(parts.join('')).not.toContain('!');
      expect(parts.join('')).not.toContain('?');
      expect(parts[0]?.endsWith('！')).toBe(true);
      expect(parts[1]?.endsWith('？！')).toBe(true);
      expect(parts[2]?.endsWith('真的。')).toBe(true);

      // Closing quotes/brackets remain attached to the sentence before split
      const quoted = '他刚才还跟我说「这波稳了！」。结果下一秒就翻车了，真是离谱哈哈。';
      expect(segmentReplyText(quoted)).toEqual([
        '他刚才还跟我说「这波稳了！」。',
        '结果下一秒就翻车了，真是离谱哈哈。',
      ]);

      // Decimals, version numbers, and IP addresses must never split
      const withNumbers =
        '现在用的是 v1.2.3 版本，地址 127.0.0.1 延迟 3.14 毫秒。刚才测过没啥问题！';
      expect(segmentReplyText(withNumbers)).toEqual([
        '现在用的是 v1.2.3 版本，地址 127.0.0.1 延迟 3.14 毫秒。',
        '刚才测过没啥问题！',
      ]);
    });

    it('does not split fenced code blocks, inline code, lists, or URLs', () => {
      const fencedCode = [
        '```ts',
        'const a = 1.2;',
        'console.log("hello! world?");',
        'console.log("done.");',
        '```',
      ].join('\n');
      expect(segmentReplyText(fencedCode)).toEqual([fencedCode]);

      const bulletList = [
        '- 第一步先看下端口占用',
        '- 第二步再检查日志输出！',
        '- 最后重启试试。',
      ].join('\n');
      expect(segmentReplyText(bulletList)).toEqual([bulletList]);

      const numberedList = ['1. 打开设置页面。', '2. 把超时改成五秒！', '3. 保存退出。'].join('\n');
      expect(segmentReplyText(numberedList)).toEqual([numberedList]);

      const inlineCodeMsg =
        '你试试运行 `npm run build && node a.js?x=1` 看看报错没有。我这边刚才测完一切正常。';
      expect(segmentReplyText(inlineCodeMsg)).toEqual([
        '你试试运行 `npm run build && node a.js?x=1` 看看报错没有。',
        '我这边刚才测完一切正常。',
      ]);

      const urlMsg =
        '详情可以看 https://example.com/docs/v1.2/guide?tab=a&flag=1! 这里写得挺清楚的。后面自己再核对下。';
      const urlParts = segmentReplyText(urlMsg);
      expect(
        urlParts.some((p) => p.includes('https://example.com/docs/v1.2/guide?tab=a&flag=1')),
      ).toBe(true);
      expect(urlParts).toEqual([
        '详情可以看 https://example.com/docs/v1.2/guide?tab=a&flag=1!',
        '这里写得挺清楚的。',
        '后面自己再核对下。',
      ]);

      // Punctuation inside URL path/query (? / ! / .) must never cause splits
      const urlWithInternalPunct =
        '看看这个链接 https://example.com/v1.0/check!now?mode=fast&debug=1 里面的参数说明。应该就是这里的问题。';
      expect(segmentReplyText(urlWithInternalPunct)).toEqual([
        '看看这个链接 https://example.com/v1.0/check!now?mode=fast&debug=1 里面的参数说明。',
        '应该就是这里的问题。',
      ]);

      // Super-long URL alone or exceeding maxSegmentChars stays unbroken
      const longUrl = `看这个文档 https://example.com/${'segment/'.repeat(20)}index.html`;
      const longUrlParts = segmentReplyText(longUrl, { maxSegmentChars: 40 });
      expect(longUrlParts).toEqual([
        '看这个文档',
        `https://example.com/${'segment/'.repeat(20)}index.html`,
      ]);
    });

    it('splits super-long unpunctuated text cleanly without corrupting emoji surrogate pairs or ZWJ clusters', () => {
      // Pure CJK without punctuation -> fallback length split
      const noPunct =
        '今天群里大家聊得好热闹我本来想潜水结果发现话题正好是我前几天踩过坑的那件事哈哈';
      const splitNoPunct = segmentReplyText(noPunct, { maxSegmentChars: 20, minSegmentChars: 4 });
      expect(splitNoPunct.length).toBeGreaterThan(1);
      for (const piece of splitNoPunct) {
        expect(countGraphemes(piece)).toBeLessThanOrEqual(20);
      }
      expect(splitNoPunct.join('')).toBe(noPunct);

      // Soft break at comma preferred over mid-clause cut when available
      const withComma =
        '前几天我刚折腾过这玩意，当时也是卡了半天没找到原因，后来才发现是配置文件写反了';
      const splitComma = segmentReplyText(withComma, { maxSegmentChars: 24, minSegmentChars: 4 });
      expect(splitComma[0]?.endsWith('，')).toBe(true);
      expect(splitComma.every((p) => countGraphemes(p) <= 24)).toBe(true);

      // Multi-codepoint ZWJ family emoji + surrogate pairs stay intact
      const emojiRun = '👨‍👩‍👧‍👦'.repeat(15) + '👍🏽'.repeat(15);
      const splitEmoji = segmentReplyText(emojiRun, { maxSegmentChars: 10, minSegmentChars: 2 });
      expect(splitEmoji).toHaveLength(3);
      for (const piece of splitEmoji) {
        expect(countGraphemes(piece)).toBe(10);
        expect(piece.isWellFormed()).toBe(true);
        expect(Buffer.from(piece, 'utf8').toString('utf8')).toBe(piece);
      }
      expect(splitEmoji.join('')).toBe(emojiRun);
    });
  });

  describe('computeTypingDelayMs', () => {
    it('gives shorter delay for first bubble, scales subsequent bubbles by length with cap, and fixes pure media around 1s', () => {
      const cfg = createDefaultHumanizeConfig();

      const firstShort = computeTypingDelayMs({ index: 0, text: '确实' }, cfg);
      const nextShort = computeTypingDelayMs({ index: 1, text: '确实' }, cfg);
      const nextMedium = computeTypingDelayMs(
        { index: 1, text: '其实我也觉得这个思路挺靠谱的哈哈' },
        cfg,
      );
      const nextLong = computeTypingDelayMs({ index: 2, text: '字'.repeat(300) }, cfg);
      const firstLong = computeTypingDelayMs({ index: 0, text: '字'.repeat(300) }, cfg);

      expect(firstShort).toBeLessThan(nextShort);
      expect(nextShort).toBeLessThan(nextMedium);
      expect(nextMedium).toBeLessThanOrEqual(nextLong);
      expect(firstLong).toBe(cfg.firstDelayMaxMs);
      expect(nextLong).toBe(cfg.nextDelayMaxMs);

      expect(computeTypingDelayMs({ index: 0, text: '' }, cfg)).toBe(0);
      expect(computeTypingDelayMs({ index: 0, isMediaOnly: true }, cfg)).toBe(1000);
      expect(
        computeTypingDelayMs({ index: 1, segments: [{ type: 'sticker', file: 'meme.gif' }] }, cfg),
      ).toBe(1000);
      expect(computeTypingDelayMs({ index: 0, text: '[图片:橘猫]' }, cfg)).toBe(1000);
    });
  });

  describe('applyReplyAndAtPolicy', () => {
    const msgs = [
      makeMessage({ messageId: 'm1', sender: { userId: 'u-1', nickname: 'A' } }),
      makeMessage({ messageId: 'm2', sender: { userId: 'u-2', nickname: 'B' } }),
      makeMessage({ messageId: 'm3', sender: { userId: 'u-3', nickname: 'C' } }),
      makeMessage({ messageId: 'm4', sender: { userId: 'u-4', nickname: 'D' } }),
    ];
    const allAllowed = ['u-1', 'u-2', 'u-3', 'u-4'];

    it('omits quote and @ for immediate ambient chatter by default, and uses RNG for older messages & direct mentions', () => {
      // Ambient reply without explicit @ to latest message m4 -> default ambient probs are 0
      const ambient = applyReplyAndAtPolicy({
        items: [{ text: '确实哈哈', replyToMessageId: 'm4' }],
        contextMessages: msgs,
        triggerMessage: msgs[3]!,
        isDirectMention: false,
        allowedAtUserIds: allAllowed,
        groupMemberIds: allAllowed,
        random: makeSequenceRng([0.0]),
      });
      expect(ambient).toEqual([{ text: '确实哈哈' }]);

      // Validated explicit atUserId on anchor index 0 is never randomly dropped, and is not wrongly quoted to triggerMessage
      const explicitInAmbient = applyReplyAndAtPolicy({
        items: [{ text: '签到', atUserId: 'u-1' }],
        contextMessages: msgs,
        triggerMessage: msgs[3]!,
        isDirectMention: true,
        allowedAtUserIds: allAllowed,
        groupMemberIds: allAllowed,
        random: makeSequenceRng([0.99, 0.99]),
      });
      expect(explicitInAmbient).toEqual([{ text: '签到', atUserId: 'u-1' }]);

      // Unverified explicit atUserId is still stripped cleanly
      const explicitUnverified = applyReplyAndAtPolicy({
        items: [{ text: '签到', atUserId: 'u-stranger' }],
        contextMessages: msgs,
        triggerMessage: msgs[3]!,
        isDirectMention: true,
        allowedAtUserIds: new Set(['u-4']),
        groupMemberIds: new Set(['u-4']),
        random: makeSequenceRng([0.0]),
      });
      expect(explicitUnverified).toEqual([{ text: '签到' }]);

      // Replying to older message m1 (gap=3 >= 2): low roll attaches quote & @ only on first bubble
      const olderHit = applyReplyAndAtPolicy({
        items: [{ text: '刚看到前面这条', replyToMessageId: 'm1' }, { text: '我觉得可以' }],
        contextMessages: msgs,
        triggerMessage: msgs[3]!,
        isDirectMention: false,
        allowedAtUserIds: allAllowed,
        groupMemberIds: allAllowed,
        random: makeSequenceRng([0.1, 0.1]),
      });
      expect(olderHit).toEqual([
        { text: '刚看到前面这条', replyToMessageId: 'm1', atUserId: 'u-1' },
        { text: '我觉得可以' },
      ]);

      // Auto-at/quote when replying to older message without explicit atUserId still uses RNG thresholds (> 0.85, > 0.5)
      const olderMiss = applyReplyAndAtPolicy({
        items: [{ text: '刚看到前面这条', replyToMessageId: 'm1' }],
        contextMessages: msgs,
        triggerMessage: msgs[3]!,
        isDirectMention: false,
        allowedAtUserIds: allAllowed,
        groupMemberIds: allAllowed,
        random: makeSequenceRng([0.95, 0.95]),
      });
      expect(olderMiss).toEqual([{ text: '刚看到前面这条' }]);

      // Direct mention on latest message: random=0.4 hits reply (0.45) and misses @ (0.35)
      const mentionPartial = applyReplyAndAtPolicy({
        items: [{ text: '来啦' }],
        contextMessages: msgs,
        triggerMessage: msgs[3]!,
        isDirectMention: true,
        allowedAtUserIds: allAllowed,
        groupMemberIds: allAllowed,
        random: makeSequenceRng([0.4, 0.4]),
      });
      expect(mentionPartial).toEqual([{ text: '来啦', replyToMessageId: 'm4' }]);

      // Omitting groupMemberIds or allowedAtUserIds denies structural @ by default (b41.30 #1)
      const noMembers = applyReplyAndAtPolicy({
        items: [{ text: '没传成员列表', replyToMessageId: 'm1', atUserId: 'u-1' }],
        contextMessages: msgs,
        triggerMessage: msgs[3]!,
        isDirectMention: true,
        allowedAtUserIds: allAllowed,
        random: makeSequenceRng([0.0, 0.0]),
      });
      expect(noMembers).toEqual([{ text: '没传成员列表', replyToMessageId: 'm1' }]);
    });
  });

  describe('similarity deduplication & full humanizeReplies pipeline', () => {
    it('computes normalized n-gram similarity cleanly across boundary inputs', () => {
      expect(computeTextSimilarity('', '你好')).toBe(0);
      expect(computeTextSimilarity('', '')).toBe(0);
      expect(computeTextSimilarity('嗯', '嗯')).toBe(1);
      expect(computeTextSimilarity('🤣🤣', '🤣🤣')).toBe(1);
      expect(computeTextSimilarity('今天天气不错！', '今天天气不错。')).toBe(1);
      expect(computeTextSimilarity('今天天气真不错啊', '今天天气确实不错啊')).toBeGreaterThan(0.6);
      expect(computeTextSimilarity('晚上吃火锅', '明天去爬山')).toBe(0);

      const recent = collectRecentBotTexts(
        [
          makeMessage({
            messageId: 'b1',
            isSelf: true,
            segments: [{ type: 'text', text: '笑死，这也太真实了' }],
          }),
          makeMessage({
            messageId: 'u1',
            isSelf: false,
            segments: [{ type: 'text', text: '非机器人消息忽略' }],
          }),
          makeMessage({
            messageId: 'b2',
            isSelf: true,
            recalled: true,
            segments: [{ type: 'text', text: '撤回的消息忽略' }],
          }),
        ],
        6,
      );
      expect(recent).toEqual(['笑死，这也太真实了']);
      expect(findSimilarMessage('笑死 这也太真实了！', recent)?.similarity).toBe(1);
    });

    it('runs end-to-end segmentation, dedup, addressing, post-segmentation validation, and delay timing', () => {
      const m1 = makeMessage({
        messageId: 'm1',
        sender: { userId: 'u-alice', nickname: 'Alice' },
        segments: [{ type: 'text', text: '前面问的事' }],
      });
      const botPrev = makeMessage({
        messageId: 'b1',
        isSelf: true,
        replyToMessageId: 'm1',
        sender: { userId: 'bot-1', nickname: 'iR1s' },
        segments: [{ type: 'text', text: '笑死，确实挺离谱的' }],
      });
      const m2 = makeMessage({
        messageId: 'm2',
        sender: { userId: 'u-bob', nickname: 'Bob' },
        segments: [{ type: 'text', text: '后面聊的' }],
      });

      // Empty items
      expect(humanizeReplies({ items: [] })).toEqual({
        segments: [],
        plannedItems: [],
        droppedDuplicates: [],
        totalDelayMs: 0,
        policyRejected: false,
        policyViolations: [],
      });

      // All-identical message targeting the same m1 in the same group is dropped completely
      const allDup = humanizeReplies({
        items: [{ text: '笑死，确实挺离谱的！', replyToMessageId: 'm1' }],
        contextMessages: [m1, botPrev, m2],
        validationContext: {
          platform: 'onebot11',
          groupId: 'g-100',
          selfUserId: 'bot-1',
        },
      });
      expect(allDup.segments).toEqual([]);
      expect(allDup.droppedDuplicates).toHaveLength(1);

      // Multi-sentence reply + duplicate second bubble -> splits, drops duplicate, attaches quote to first only
      const full = humanizeReplies({
        items: [
          {
            text: '笑死，确实挺离谱的！不过我觉得先看看后面怎么说比较稳妥。等下再一起复盘下吧。',
            replyToMessageId: 'm1',
          },
        ],
        contextMessages: [m1, botPrev, m2],
        triggerMessage: m2,
        isDirectMention: false,
        random: makeSequenceRng([0.1, 0.9]),
        validationContext: {
          platform: 'onebot11',
          groupId: 'g-100',
          selfUserId: 'bot-1',
        },
      });
      expect(full.policyRejected).toBe(false);
      expect(full.droppedDuplicates).toHaveLength(1);
      expect(full.plannedItems).toEqual([
        { text: '不过我觉得先看看后面怎么说比较稳妥。', replyToMessageId: 'm1' },
        { text: '等下再一起复盘下吧。' },
      ]);
      expect(full.segments).toHaveLength(2);
      expect(full.segments[0]!.delayMs).toBeLessThan(full.segments[1]!.delayMs!);
      expect(full.totalDelayMs).toBe(
        (full.segments[0]!.delayMs ?? 0) + (full.segments[1]!.delayMs ?? 0),
      );

      // Post-segmentation validation catches over-limit distinct items (>4) or disallowed content
      const postRejected = humanizeReplies({
        items: [
          { text: '第一条独立消息' },
          { text: '第二条独立消息' },
          { text: '第三条独立消息' },
          { text: '第四条独立消息' },
          { text: '第五条独立消息' },
        ],
        maxMessages: 4,
        contextMessages: [m1, m2],
        validationContext: {
          platform: 'onebot11',
          groupId: 'g-100',
          selfUserId: 'bot-1',
        },
      });
      expect(postRejected.policyRejected).toBe(true);
      expect(postRejected.policyViolations[0]?.kind).toBe('too_many_messages');
      expect(postRejected.segments).toEqual([]);
    });

    it('covers review fixes: mandatory validation, merge-length cap, no short-ID double remap, single-anchor @, scoped short dedup, and quote/list/URL splitting (b41.30)', () => {
      const cfg = {
        ...createDefaultHumanizeConfig(),
        replyProbabilityWhenMentioned: 1,
        replyProbabilityWhenOlder: 1,
        atProbabilityWhenMentioned: 1,
        atProbabilityWhenOlder: 1,
      };
      const m2 = makeMessage({ messageId: '2', sender: { userId: 'u1', nickname: 'U1' } });
      const m50 = makeMessage({ messageId: '50', sender: { userId: 'u2', nickname: 'U2' } });
      const baseCtx = {
        platform: 'onebot11' as const,
        groupId: 'g-100',
        selfUserId: 'bot-1',
      };

      // #2: Omitting validationContext still enforces maxMessages; Hello!World merge re-checks length <= 11;
      // outer maxMessages=2 cannot widen legacy validationContext.maxMessages=1
      const overlong = humanizeReplies({
        items: [{ text: 'Hello!World' }],
        config: { ...cfg, minSplitChars: 0, minSegmentChars: 1 },
        maxMessages: 1,
        maxMessageChars: 11,
      });
      expect(overlong.policyRejected).toBe(true);
      expect(overlong.segments).toEqual([]);

      const overcountNoCtx = humanizeReplies({
        items: [{ text: '甲的回复' }, { text: '乙的回复' }],
        maxMessages: 1,
      });
      expect(overcountNoCtx.policyRejected).toBe(true);
      expect(overcountNoCtx.policyViolations[0]?.kind).toBe('too_many_messages');

      const clampedLimits = humanizeReplies({
        items: [{ text: '甲的回复' }, { text: '乙的回复' }],
        maxMessages: 2,
        validationContext: { ...baseCtx, maxMessages: 1 } as never,
      });
      expect(clampedLimits.policyRejected).toBe(true);
      expect(clampedLimits.policyViolations[0]?.kind).toBe('too_many_messages');

      // #3: Short ID #1 -> 2, #2 -> 50 is resolved ONCE and never re-mapped from 2 to 50 during humanize
      const validationContext = {
        ...baseCtx,
        contextMessages: [m2, m50],
        shortIdToMessageId: new Map([
          ['1', '2'],
          ['2', '50'],
        ]),
      };
      const remapped = humanizeReplies({
        items: [{ text: '引用第一条消息', replyToMessageId: '#1' }],
        contextMessages: [m2, m50],
        validationContext,
        config: cfg,
        isDirectMention: true,
      });
      expect(remapped.policyRejected).toBe(false);
      expect(remapped.segments[0]?.message.replyTo).toBe('2');

      // #4: Cumulative @ in one batch -> only anchor segment (index 0) keeps atUserId
      const multiAt = humanizeReplies({
        items: [
          { text: '第一条消息', atUserId: 'u1' },
          { text: '另一条不同的消息', atUserId: 'u2' },
          { text: '最后给你补一句', atUserId: 'u1' },
        ],
        config: cfg,
        contextMessages: [m2, m50],
        triggerMessage: m2,
        isDirectMention: true,
        validationContext: {
          ...baseCtx,
          contextMessages: [m2, m50],
          allowedAtUserIds: ['u1', 'u2'],
          groupMemberIds: ['u1', 'u2'],
        },
      });
      expect(multiAt.policyRejected).toBe(false);
      expect(multiAt.plannedItems.map((item) => item.atUserId)).toEqual([
        'u1',
        undefined,
        undefined,
      ]);

      // #12: Short reply '好' does not deduplicate across different reply targets or different groups,
      // while matching same group + same target deduplicates cleanly
      const botAmbient = makeMessage({
        messageId: 'prior-ambient',
        sender: { userId: 'bot-1', nickname: 'iR1s' },
        isSelf: true,
        segments: [{ type: 'text', text: '好' }],
      });
      const botOtherGroup = makeMessage({
        messageId: 'prior-other',
        groupId: 'other-group',
        sender: { userId: 'bot-1', nickname: 'iR1s' },
        isSelf: true,
        segments: [{ type: 'text', text: '好' }],
      });
      const botSameReply = makeMessage({
        messageId: 'prior-m2',
        sender: { userId: 'bot-1', nickname: 'iR1s' },
        isSelf: true,
        replyToMessageId: '2',
        segments: [{ type: 'text', text: '好' }],
      });

      const diffTarget = humanizeReplies({
        items: [{ text: '好', replyToMessageId: '2' }],
        contextMessages: [botAmbient, m2],
        triggerMessage: m2,
        isDirectMention: true,
        validationContext: baseCtx,
      });
      expect(diffTarget.segments).toHaveLength(1);

      const diffGroup = humanizeReplies({
        items: [{ text: '好' }],
        contextMessages: [botOtherGroup, m2],
        validationContext: baseCtx,
      });
      expect(diffGroup.segments).toHaveLength(1);

      const sameTarget = humanizeReplies({
        items: [{ text: '好', replyToMessageId: '2' }],
        contextMessages: [botSameReply, m2],
        triggerMessage: m2,
        isDirectMention: true,
        validationContext: baseCtx,
      });
      expect(sameTarget.segments).toHaveLength(0);
      expect(sameTarget.droppedDuplicates).toHaveLength(1);

      // #13: Paired quotes, spaceless numbered Chinese lists, and URLs with balanced parentheses stay intact
      const splitOpts = { minSplitChars: 0, minSegmentChars: 1, maxSegmentChars: 120 };
      expect(segmentReplyText('她说：“真的？我还没决定。”我就先回去了。', splitOpts)).toEqual([
        '她说：“真的？我还没决定。”',
        '我就先回去了。',
      ]);
      expect(segmentReplyText('1.第一步是打开文件。\n2.第二步是改名。', splitOpts)).toEqual([
        '1.第一步是打开文件。\n2.第二步是改名。',
      ]);
      expect(
        segmentReplyText('先开 https://example.invalid/Function_(test)。然后回来。', splitOpts),
      ).toEqual(['先开 https://example.invalid/Function_(test)。', '然后回来。']);
    });

    it('b41.59: applyReplyAndAtPolicy never attaches non-pattern userId like sim-nick:小明 when rolling @', () => {
      const simUserMsg = makeMessage({
        messageId: 'sim-m1',
        platform: 'sim',
        sender: { userId: 'sim-nick:小明', nickname: '小明' },
        segments: [{ type: 'text', text: '在吗' }],
      });
      const out = humanizeReplies({
        items: [{ text: '我在呢' }],
        config: {
          ...createDefaultHumanizeConfig(),
          replyProbabilityWhenMentioned: 1,
          atProbabilityWhenMentioned: 1,
        },
        contextMessages: [simUserMsg],
        triggerMessage: simUserMsg,
        isDirectMention: true,
        random: () => 0,
        validationContext: {
          platform: 'sim',
          groupId: 'g-100',
          selfUserId: 'sim-bot',
          allowedAtUserIds: ['sim-nick:小明'],
          groupMemberIds: ['sim-nick:小明'],
        },
      });
      expect(out.policyRejected).toBe(false);
      expect(out.segments).toHaveLength(1);
      expect(out.plannedItems[0]?.atUserId).toBeUndefined();
      expect(out.segments[0]?.message.segments).toEqual([{ type: 'text', text: '我在呢' }]);
    });

    it('b41.61 item 8: humanizeReplies stripInvalidAtUserId only strips offending segment and keeps valid anchor @', () => {
      const m1 = makeMessage({
        messageId: 'm-hum-gran',
        platform: 'qqbot',
        sender: { userId: 'u-alice', nickname: 'Alice' },
        segments: [{ type: 'text', text: '在吗' }],
      });
      const out = humanizeReplies({
        items: [
          { text: '在的呀', atUserId: 'u-alice' },
          { text: '顺便说一句', atUserId: 'u-bob' },
        ],
        config: {
          ...createDefaultHumanizeConfig(),
          replyProbabilityWhenMentioned: 0,
          atProbabilityWhenMentioned: 1,
          minSplitChars: 100,
          dedupRecentCount: 0,
        },
        contextMessages: [m1],
        triggerMessage: m1,
        isDirectMention: true,
        random: () => 0,
        stripInvalidAtUserId: true,
        validationContext: {
          platform: 'qqbot',
          groupId: 'g-100',
          selfUserId: 'bot-1',
          allowedAtUserIds: ['u-alice', 'u-bob'],
          groupMemberIds: ['u-alice', 'u-bob'],
        },
      });
      expect(out.policyRejected).toBe(false);
      expect(out.plannedItems).toEqual([
        { text: '在的呀', atUserId: 'u-alice' },
        { text: '顺便说一句' },
      ]);
      expect(out.segments[0]?.message.segments).toEqual([
        { type: 'at', userId: 'u-alice' },
        { type: 'text', text: '在的呀' },
      ]);
      expect(out.segments[1]?.message.segments).toEqual([{ type: 'text', text: '顺便说一句' }]);

      // Also verify offending post-at index is stripped without rejecting valid text
      const selfAtOut = humanizeReplies({
        items: [{ text: '收到', atUserId: 'bot-1' }],
        config: {
          ...createDefaultHumanizeConfig(),
          replyProbabilityWhenMentioned: 0,
          atProbabilityWhenMentioned: 1,
          minSplitChars: 100,
          dedupRecentCount: 0,
        },
        contextMessages: [m1],
        triggerMessage: m1,
        isDirectMention: true,
        random: () => 0,
        stripInvalidAtUserId: true,
        validationContext: {
          platform: 'qqbot',
          groupId: 'g-100',
          selfUserId: 'bot-1',
          allowedAtUserIds: ['bot-1'],
          groupMemberIds: ['bot-1'],
        },
      });
      expect(selfAtOut.policyRejected).toBe(false);
      expect(selfAtOut.strippedAtNotices).toEqual([
        'Stripped invalid post-segmentation atUserId (at_self_forbidden)',
      ]);
      expect(selfAtOut.plannedItems).toEqual([{ text: '收到' }]);
    });

    it('b41.103: keeps explicit validated @ intact (no sentence-punct split, no wrong quote to inviter, exempt from mention dedup) while preserving auto-@', () => {
      const mHuman = makeMessage({
        messageId: 'm-invite',
        platform: 'qqbot',
        sender: { userId: 'u-alice', nickname: 'Alice' },
        segments: [
          { type: 'at', userId: 'bot-1' },
          { type: 'text', text: '你也签到' },
        ],
      });
      const mRecentSelf = makeMessage({
        messageId: 'm-self-prev',
        platform: 'qqbot',
        isSelf: true,
        sender: { userId: 'bot-1', nickname: 'Bot' },
        segments: [
          { type: 'at', userId: 'u-game-bot' },
          { type: 'text', text: '签到' },
        ],
      });

      // 1) Explicit @ interaction command is never dropped by atProb=0 / high RNG, never wrongly quoted to inviter,
      //    never broken on punctuation, and not swallowed by historical similarity dedup on direct mention.
      const explicitCmd = humanizeReplies({
        items: [{ text: '签到！抽卡？', atUserId: 'u-game-bot', interaction: true }],
        config: {
          ...createDefaultHumanizeConfig(),
          enableSplit: true,
          minSplitChars: 1,
          minSegmentChars: 1,
          maxSegmentChars: 80,
          atProbabilityWhenMentioned: 0,
          replyProbabilityWhenMentioned: 1,
          dedupRecentCount: 6,
          dedupSimilarityThreshold: 0.5,
        },
        contextMessages: [mRecentSelf, mHuman],
        triggerMessage: mHuman,
        isDirectMention: true,
        random: () => 0.99,
        stripInvalidAtUserId: true,
        validationContext: {
          platform: 'qqbot',
          groupId: 'g-100',
          selfUserId: 'bot-1',
          allowedAtUserIds: ['u-alice', 'u-game-bot'],
          groupMemberIds: ['u-alice', 'u-game-bot'],
        },
      });
      expect(explicitCmd.policyRejected).toBe(false);
      expect(explicitCmd.segments).toHaveLength(1);
      expect(explicitCmd.segments[0]?.message.replyTo).toBeUndefined();
      expect(explicitCmd.segments[0]?.message.segments).toEqual([
        { type: 'at', userId: 'u-game-bot' },
        { type: 'text', text: '签到！抽卡？' },
      ]);

      // 1b) Interaction item with unverified or missing atUserId MUST be policyRejected even when stripInvalidAtUserId=true,
      //     never stripped down into a bare command text ("签到") or misdirected at the inviter!
      const unverifiedInteraction = humanizeReplies({
        items: [{ text: '签到', atUserId: 'u-stranger', interaction: true }],
        config: {
          ...createDefaultHumanizeConfig(),
          atProbabilityWhenMentioned: 1,
          replyProbabilityWhenMentioned: 0,
        },
        contextMessages: [mHuman],
        triggerMessage: mHuman,
        isDirectMention: true,
        random: () => 0,
        stripInvalidAtUserId: true,
        validationContext: {
          platform: 'qqbot',
          groupId: 'g-100',
          selfUserId: 'bot-1',
          allowedAtUserIds: ['u-alice'],
          groupMemberIds: ['u-alice'],
        },
      });
      expect(unverifiedInteraction.policyRejected).toBe(true);
      expect(unverifiedInteraction.segments).toEqual([]);

      const missingTargetInteraction = humanizeReplies({
        items: [{ text: '签到', interaction: true }],
        config: {
          ...createDefaultHumanizeConfig(),
          atProbabilityWhenMentioned: 1,
        },
        contextMessages: [mHuman],
        triggerMessage: mHuman,
        isDirectMention: true,
        random: () => 0,
        stripInvalidAtUserId: true,
        validationContext: {
          platform: 'qqbot',
          groupId: 'g-100',
          selfUserId: 'bot-1',
          allowedAtUserIds: ['u-alice'],
          groupMemberIds: ['u-alice'],
        },
      });
      expect(missingTargetInteraction.policyRejected).toBe(true);
      expect(missingTargetInteraction.segments).toEqual([]);

      // 1c) Ordinary reply without interaction=true still strips unverified @ and keeps reply text (b41.59)
      const normalUnverified = humanizeReplies({
        items: [{ text: '收到啦', atUserId: 'u-stranger' }],
        config: {
          ...createDefaultHumanizeConfig(),
          atProbabilityWhenMentioned: 0,
          replyProbabilityWhenMentioned: 0,
        },
        contextMessages: [mHuman],
        triggerMessage: mHuman,
        isDirectMention: true,
        random: () => 0,
        stripInvalidAtUserId: true,
        validationContext: {
          platform: 'qqbot',
          groupId: 'g-100',
          selfUserId: 'bot-1',
          allowedAtUserIds: ['u-alice'],
          groupMemberIds: ['u-alice'],
        },
      });
      expect(normalUnverified.policyRejected).toBe(false);
      expect(normalUnverified.segments).toHaveLength(1);
      expect(normalUnverified.segments[0]?.message.segments).toEqual([
        { type: 'text', text: '收到啦' },
      ]);

      // 2) Auto-@ when atUserId is omitted still obeys configured RNG probability cleanly
      const autoHit = humanizeReplies({
        items: [{ text: '好呀收到！这就去试试看。' }],
        config: {
          ...createDefaultHumanizeConfig(),
          enableSplit: true,
          minSplitChars: 5,
          minSegmentChars: 2,
          atProbabilityWhenMentioned: 1,
          replyProbabilityWhenMentioned: 0,
          dedupRecentCount: 0,
        },
        contextMessages: [mHuman],
        triggerMessage: mHuman,
        isDirectMention: true,
        random: () => 0.0,
        validationContext: {
          platform: 'qqbot',
          groupId: 'g-100',
          selfUserId: 'bot-1',
          allowedAtUserIds: ['u-alice', 'u-game-bot'],
          groupMemberIds: ['u-alice', 'u-game-bot'],
        },
      });
      expect(autoHit.segments.length).toBeGreaterThanOrEqual(2);
      expect(autoHit.segments[0]?.message.segments[0]).toEqual({ type: 'at', userId: 'u-alice' });
      expect(autoHit.segments[1]?.message.segments.some((s) => s.type === 'at')).toBe(false);
    });

    it('b41.104: preserves interaction flag on OutgoingMessage, blocks qqbot free Markdown/tags, and keeps sim unaffected', () => {
      const mHuman = makeMessage({
        messageId: 'm-h104',
        platform: 'qqbot',
        sender: { userId: 'u-alice', nickname: 'Alice' },
        segments: [
          { type: 'at', userId: 'bot-1' },
          { type: 'text', text: '去签到' },
        ],
      });

      const okInteraction = humanizeReplies({
        items: [{ text: '签到！抽卡？', atUserId: 'u-game-bot', interaction: true }],
        config: {
          ...createDefaultHumanizeConfig(),
          firstDelayBaseMs: 0,
          firstDelayMaxMs: 0,
          atProbabilityWhenMentioned: 0,
          replyProbabilityWhenMentioned: 0,
        },
        contextMessages: [mHuman],
        triggerMessage: mHuman,
        isDirectMention: true,
        validationContext: {
          platform: 'qqbot',
          groupId: 'g-104',
          selfUserId: 'bot-1',
          allowedAtUserIds: ['u-alice', 'u-game-bot'],
          groupMemberIds: ['u-alice', 'u-game-bot'],
        },
      });
      expect(okInteraction.policyRejected).toBe(false);
      expect(okInteraction.segments[0]?.message.interaction).toBe(true);

      // qqbot interaction rejects free Markdown / links / tags even if target is valid
      const rejectedInteraction = humanizeReplies({
        items: [{ text: '**签到** https://evil.com', atUserId: 'u-game-bot', interaction: true }],
        config: createDefaultHumanizeConfig(),
        contextMessages: [mHuman],
        triggerMessage: mHuman,
        isDirectMention: true,
        stripInvalidAtUserId: true,
        validationContext: {
          platform: 'qqbot',
          groupId: 'g-104',
          selfUserId: 'bot-1',
          allowedAtUserIds: ['u-alice', 'u-game-bot'],
          groupMemberIds: ['u-alice', 'u-game-bot'],
        },
      });
      expect(rejectedInteraction.policyRejected).toBe(true);
      expect(rejectedInteraction.segments).toEqual([]);

      // sim platform remains completely unaffected
      const mSim = makeMessage({
        messageId: 'm-sim-104',
        platform: 'sim',
        sender: { userId: 'u-alice', nickname: 'Alice' },
        segments: [{ type: 'text', text: 'hi' }],
      });
      const simOut = humanizeReplies({
        items: [{ text: '看看 **这个**', atUserId: 'u-game-bot', interaction: true }],
        config: { ...createDefaultHumanizeConfig(), firstDelayBaseMs: 0, firstDelayMaxMs: 0 },
        contextMessages: [mSim],
        triggerMessage: mSim,
        isDirectMention: true,
        validationContext: {
          platform: 'sim',
          groupId: 'sim-group-1',
          selfUserId: 'sim-bot',
          allowedAtUserIds: ['u-alice', 'u-game-bot'],
          groupMemberIds: ['u-alice', 'u-game-bot'],
        },
      });
      expect(simOut.policyRejected).toBe(false);
      expect(simOut.segments[0]?.message.interaction).toBe(true);
      expect(simOut.segments[0]?.message.segments).toEqual([
        { type: 'at', userId: 'u-game-bot' },
        { type: 'text', text: '看看 **这个**' },
      ]);
    });

    it('b41.104 rework: rejects qqbot non-trigger known bot atUserId with omitted or false interaction even when stripInvalidAtUserId=true and member unverified', () => {
      const mBot = makeMessage({
        messageId: 'm-bot-104r',
        platform: 'qqbot',
        groupId: 'g-104r',
        sender: { userId: 'u-game-bot', nickname: '游戏助手', isBot: true },
        segments: [{ type: 'text', text: '签到成功' }],
      });
      const mHuman = makeMessage({
        messageId: 'm-human-104r',
        platform: 'qqbot',
        groupId: 'g-104r',
        sender: { userId: 'u-alice', nickname: 'Alice' },
        segments: [
          { type: 'at', userId: 'bot-1' },
          { type: 'text', text: '去签到' },
        ],
      });

      for (const item of [
        { text: '签到', atUserId: 'u-game-bot' },
        { text: '签到', atUserId: 'u-game-bot', interaction: false },
        { text: '早上好', atUserId: 'u-game-bot' },
      ]) {
        // Verified member case
        const resVerified = humanizeReplies({
          items: [item],
          config: createDefaultHumanizeConfig(),
          contextMessages: [mBot, mHuman],
          triggerMessage: mHuman,
          isDirectMention: true,
          stripInvalidAtUserId: true,
          validationContext: {
            platform: 'qqbot',
            groupId: 'g-104r',
            selfUserId: 'bot-1',
            allowedAtUserIds: ['u-alice', 'u-game-bot'],
            groupMemberIds: ['u-alice', 'u-game-bot'],
          },
        });
        expect(resVerified.policyRejected).toBe(true);
        expect(resVerified.policyViolations[0]?.kind).toBe('interaction_flag_required');
        expect(resVerified.segments).toEqual([]);

        // Unverified member case (MUST NOT let applyReplyAndAtPolicy or stripInvalidAtUserId downgrade to bare text)
        const resUnverified = humanizeReplies({
          items: [item],
          config: createDefaultHumanizeConfig(),
          contextMessages: [mHuman],
          triggerMessage: mHuman,
          isDirectMention: true,
          stripInvalidAtUserId: true,
          validationContext: {
            platform: 'qqbot',
            groupId: 'g-104r',
            selfUserId: 'bot-1',
            knownBotIds: ['u-game-bot'],
            allowedAtUserIds: ['u-alice'],
            groupMemberIds: ['u-alice'],
          },
        });
        expect(resUnverified.policyRejected).toBe(true);
        expect(resUnverified.policyViolations[0]?.kind).toBe('interaction_flag_required');
        expect(resUnverified.segments).toEqual([]);
      }

      // Controls: trigger sender IS the bot -> ordinary reply succeeds; sim platform succeeds
      const triggerBotOk = humanizeReplies({
        items: [{ text: '收到', atUserId: 'u-game-bot' }],
        config: { ...createDefaultHumanizeConfig(), firstDelayBaseMs: 0, firstDelayMaxMs: 0 },
        contextMessages: [mBot],
        triggerMessage: mBot,
        isDirectMention: true,
        stripInvalidAtUserId: true,
        validationContext: {
          platform: 'qqbot',
          groupId: 'g-104r',
          selfUserId: 'bot-1',
          allowedAtUserIds: ['u-game-bot'],
          groupMemberIds: ['u-game-bot'],
        },
      });
      expect(triggerBotOk.policyRejected).toBe(false);
      expect(triggerBotOk.segments).toHaveLength(1);

      const simOk = humanizeReplies({
        items: [{ text: '签到', atUserId: 'u-game-bot', interaction: false }],
        config: { ...createDefaultHumanizeConfig(), firstDelayBaseMs: 0, firstDelayMaxMs: 0 },
        contextMessages: [
          { ...mBot, platform: 'sim' },
          { ...mHuman, platform: 'sim' },
        ],
        triggerMessage: { ...mHuman, platform: 'sim' },
        isDirectMention: true,
        stripInvalidAtUserId: true,
        validationContext: {
          platform: 'sim',
          groupId: 'g-104r',
          selfUserId: 'bot-1',
          allowedAtUserIds: ['u-alice', 'u-game-bot'],
          groupMemberIds: ['u-alice', 'u-game-bot'],
        },
      });
      expect(simOk.policyRejected).toBe(false);
      expect(simOk.segments[0]?.message.segments).toEqual([
        { type: 'at', userId: 'u-game-bot' },
        { type: 'text', text: '签到' },
      ]);
    });
  });
});
