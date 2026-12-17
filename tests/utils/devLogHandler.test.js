const devLogHandler = require('../../utils/devLogHandler');
const { ChannelType } = require("discord.js");
const log = require('../../utils/logger');

jest.mock('../../utils/logger', () => jest.fn().mockResolvedValue(undefined));

// Mock config
jest.mock('../../config/config.js', () => ({
    TRIGGER_PREFIX: 'DevLog',
    DEV_LOG_GROUPS: [
        {
            targetId: 'forum-1',
            sourceIds: ['source-1']
        },
        {
            targetId: '1230535700525486110',
            sourceIds: ['1442811186528911512']
        }
    ]
}));

describe('Dev Log Handler', () => {
    let mockMessage;
    let mockForumChannel;
    let mockThread;
    let nextUserId = 0;

    beforeEach(() => {
        log.mockClear();
        const userId = `user-${++nextUserId}`;
        // Use a simple array with filter for threads to mimic Collection behavior used in the handler
        const threadsArray = []; 
        // We will push the mock thread into this array

        mockThread = {
            id: 'thread-1',
            name: 'MyGame', // Single word to match regex expectation
            ownerId: userId,
            send: jest.fn().mockResolvedValue(true)
        };
        threadsArray.push(mockThread);

        mockForumChannel = {
            id: 'forum-1',
            type: ChannelType.GuildForum,
            threads: {
                fetchActive: jest.fn().mockResolvedValue({
                    threads: threadsArray // The handler uses .filter on this property
                }),
                fetchArchived: jest.fn().mockResolvedValue({
                    threads: { values: () => [] } // Handler uses Array.from(values)
                })
            }
        };

        mockMessage = {
            client: {},
            id: 'message-1',
            content: 'DevLog MyGame Update content',
            channel: { id: 'source-1' },
            author: { id: userId, username: 'DevUser' },
            guild: {
                channels: {
                    fetch: jest.fn().mockResolvedValue(mockForumChannel),
                    cache: {
                        get: jest.fn(id => ['forum-1', '1230535700525486110'].includes(id) ? mockForumChannel : undefined)
                    }
                }
            },
            attachments: { values: () => [] },
            react: jest.fn(),
            reply: jest.fn()
        };
    });

    function archivedPage(threads, hasMore = false) {
        return { threads: new Map(threads.map(thread => [thread.id, thread])), hasMore };
    }

    function olderThread(id, overrides = {}) {
        return {
            id,
            name: 'CompletelyDifferent',
            ownerId: 'another-user',
            archiveTimestamp: Date.parse('2026-02-25T00:00:00Z'),
            send: jest.fn().mockResolvedValue(true),
            ...overrides
        };
    }

    function gifAttachments(sizes) {
        return sizes.map((size, index) => ({
            name: `demo-${index + 1}.gif`,
            size,
            attachment: `https://cdn.discordapp.com/attachments/example/demo-${index + 1}.gif`
        }));
    }

    test('splits the six reported GIFs into ordered requests below the message size limit', async () => {
        mockMessage.guild.premiumTier = 2;
        const gifs = gifAttachments([11965057, 9972528, 17735600, 21493548, 7388643, 21512830]);
        mockMessage.attachments = new Map(gifs.map(file => [file.name, file]));

        await devLogHandler.handleDevLog(mockMessage);

        const payloads = mockThread.send.mock.calls.map(([payload]) => payload);
        expect(payloads).toHaveLength(5);
        expect(payloads.flatMap(payload => payload.files)).toEqual(gifs);
        for (const payload of payloads) {
            expect(payload.files.reduce((sum, file) => sum + file.size, 0)).toBeLessThanOrEqual(24 * 1024 * 1024);
            expect(payload.enforceNonce).toBe(true);
        }
        expect(new Set(payloads.map(payload => payload.nonce)).size).toBe(5);
        expect(payloads[0].content).toBe('Update content');
        expect(mockMessage.react).toHaveBeenCalledTimes(1);
        expect(log).toHaveBeenCalledWith(mockMessage.client, expect.stringContaining('已送出批次：5/5'), 'info');
    });

    test('checks all files before sending when the server cannot accept the two 20.5 MiB GIFs', async () => {
        mockMessage.guild.premiumTier = 0;
        const gifs = gifAttachments([11965057, 9972528, 17735600, 21493548, 7388643, 21512830]);
        mockMessage.attachments = new Map(gifs.map(file => [file.name, file]));
        const errorLog = jest.spyOn(console, 'error').mockImplementation(() => {});
        try {
            await devLogHandler.handleDevLog(mockMessage);

            expect(mockThread.send).not.toHaveBeenCalled();
            expect(mockForumChannel.threads.fetchActive).not.toHaveBeenCalled();
            expect(mockMessage.reply).toHaveBeenCalledWith(expect.stringContaining('單檔上限 20 MiB'));
            expect(mockMessage.reply).toHaveBeenCalledWith(expect.stringContaining('demo-4.gif（20.50 MiB）'));
            expect(mockMessage.reply).toHaveBeenCalledWith(expect.stringContaining('demo-6.gif（20.52 MiB）'));
            expect(mockMessage.reply).toHaveBeenCalledWith(expect.stringContaining('尚未送出任何進度或附件'));
        } finally {
            errorLog.mockRestore();
        }
    });

    test('rejects one file exceeding the request budget even in a boosted server', async () => {
        mockMessage.guild.premiumTier = 3;
        mockMessage.attachments = new Map([['huge', gifAttachments([26 * 1024 * 1024])[0]]]);
        const errorLog = jest.spyOn(console, 'error').mockImplementation(() => {});
        try {
            await devLogHandler.handleDevLog(mockMessage);

            expect(mockThread.send).not.toHaveBeenCalled();
            expect(mockMessage.reply).toHaveBeenCalledWith(expect.stringContaining('單檔上限 24 MiB'));
        } finally {
            errorLog.mockRestore();
        }
    });

    test('reports partial delivery if the second attachment batch times out and stops sending', async () => {
        const gifs = gifAttachments([15, 15, 15].map(size => size * 1024 * 1024));
        mockMessage.attachments = new Map(gifs.map(file => [file.name, file]));
        mockThread.send.mockResolvedValueOnce(true)
            .mockRejectedValueOnce(Object.assign(new Error('This operation was aborted'), { name: 'AbortError' }));
        const errorLog = jest.spyOn(console, 'error').mockImplementation(() => {});
        try {
            await devLogHandler.handleDevLog(mockMessage);

            expect(mockThread.send).toHaveBeenCalledTimes(2);
            expect(mockMessage.react).not.toHaveBeenCalled();
            expect(mockMessage.reply).toHaveBeenCalledWith(expect.stringContaining('第 2/3 批'));
            expect(mockMessage.reply).toHaveBeenCalledWith(expect.stringContaining('已確認送出 1/3 批'));
            expect(log).toHaveBeenCalledWith(mockMessage.client, expect.stringContaining('已確認送出批次：1/3'), 'error');
        } finally {
            errorLog.mockRestore();
        }
    });

    test('preserves GIF attachments and filename for attachment-only progress updates', async () => {
        mockMessage.content = 'DevLog MyGame';
        const [gif] = gifAttachments([1024]);
        mockMessage.attachments = new Map([['gif', gif]]);

        await devLogHandler.handleDevLog(mockMessage);

        expect(mockThread.send).toHaveBeenCalledWith(expect.objectContaining({
            content: expect.stringContaining('DevUser 更新了 MyGame'),
            files: [gif]
        }));
        expect(mockMessage.react).toHaveBeenCalledWith('✅');
    });

    test('finds an old author post beyond two full pages, including pages owned by other users', async () => {
        mockForumChannel.threads.fetchActive.mockResolvedValue({ threads: [] });
        const newestTime = Date.parse('2026-12-01T00:00:00Z');
        const secondTime = Date.parse('2026-06-01T00:00:00Z');
        const firstPage = Array.from({ length: 100 }, (_, i) => olderThread(`new-${i}`, { archiveTimestamp: newestTime - i * 1000 }));
        const secondPage = Array.from({ length: 100 }, (_, i) => olderThread(`middle-${i}`, { archiveTimestamp: secondTime - i * 1000 }));
        const target = olderThread('old-target', { name: 'MyGame 成果發表', ownerId: mockMessage.author.id });
        mockForumChannel.threads.fetchArchived
            .mockResolvedValueOnce(archivedPage(firstPage, true))
            .mockResolvedValueOnce(archivedPage(secondPage, true))
            .mockResolvedValueOnce(archivedPage([target]));

        await devLogHandler.handleDevLog(mockMessage);

        expect(mockForumChannel.threads.fetchArchived).toHaveBeenNthCalledWith(1, { type: 'public', limit: 100 });
        expect(mockForumChannel.threads.fetchArchived).toHaveBeenNthCalledWith(2, { type: 'public', limit: 100, before: new Date(newestTime - 99000) });
        expect(mockForumChannel.threads.fetchArchived).toHaveBeenNthCalledWith(3, { type: 'public', limit: 100, before: new Date(secondTime - 99000) });
        expect(target.send).toHaveBeenCalledWith(expect.objectContaining({ content: 'Update content' }));
        expect(log).toHaveBeenCalledWith(mockMessage.client, expect.stringContaining('本次讀取篇數：201'), 'info');
    });

    test('keeps archived caches separate for two forums used by the same author', async () => {
        mockForumChannel.threads.fetchActive.mockResolvedValue({ threads: [] });
        const a = olderThread('forum-a-post', { name: 'MyGame', ownerId: mockMessage.author.id });
        const b = olderThread('forum-b-post', { name: 'MyGame', ownerId: mockMessage.author.id });
        mockForumChannel.threads.fetchArchived
            .mockResolvedValueOnce(archivedPage([a]))
            .mockResolvedValueOnce(archivedPage([b]));

        await devLogHandler.handleDevLog(mockMessage);
        mockMessage.channel.id = '1442811186528911512';
        await devLogHandler.handleDevLog(mockMessage);

        expect(a.send).toHaveBeenCalledTimes(1);
        expect(b.send).toHaveBeenCalledTimes(1);
        expect(mockForumChannel.threads.fetchArchived).toHaveBeenCalledTimes(2);
    });

    test('resumes a partially searched cache for another game without treating it as complete', async () => {
        mockForumChannel.threads.fetchActive.mockResolvedValue({ threads: [] });
        const a = olderThread('game-a', { name: 'MyGame', ownerId: mockMessage.author.id });
        const b = olderThread('game-b', { name: 'Blender 40天自學班成果發表', ownerId: mockMessage.author.id, archiveTimestamp: a.archiveTimestamp - 1000 });
        mockForumChannel.threads.fetchArchived
            .mockResolvedValueOnce(archivedPage([a], true))
            .mockResolvedValueOnce(archivedPage([b]));

        await devLogHandler.handleDevLog(mockMessage);
        expect(mockForumChannel.threads.fetchArchived).toHaveBeenCalledTimes(1);
        mockMessage.content = 'DevLog Blender 測試';
        await devLogHandler.handleDevLog(mockMessage);

        expect(mockForumChannel.threads.fetchArchived).toHaveBeenLastCalledWith({ type: 'public', limit: 100, before: new Date(a.archiveTimestamp) });
        expect(b.send).toHaveBeenCalledWith(expect.objectContaining({ content: '測試' }));
        // The completed cache can serve the same game without another request.
        await devLogHandler.handleDevLog(mockMessage);
        expect(mockForumChannel.threads.fetchArchived).toHaveBeenCalledTimes(2);
    });

    test('does not forward to another author with an identical title', async () => {
        mockForumChannel.threads.fetchActive.mockResolvedValue({ threads: [] });
        const other = olderThread('other-post', { name: 'MyGame' });
        mockForumChannel.threads.fetchArchived.mockResolvedValue(archivedPage([other]));

        await devLogHandler.handleDevLog(mockMessage);

        expect(other.send).not.toHaveBeenCalled();
        expect(mockMessage.reply).toHaveBeenCalledWith(expect.objectContaining({ content: expect.stringContaining('找不到指定文章') }));
    });

    test('reports an interrupted archive search instead of incorrectly claiming the post does not exist', async () => {
        mockForumChannel.threads.fetchActive.mockResolvedValue({ threads: [] });
        const abort = Object.assign(new Error('This operation was aborted'), { name: 'AbortError' });
        mockForumChannel.threads.fetchArchived
            .mockResolvedValueOnce(archivedPage([olderThread('newer')], true))
            .mockRejectedValueOnce(abort);
        const errorLog = jest.spyOn(console, 'error').mockImplementation(() => {});
        try {
            await devLogHandler.handleDevLog(mockMessage);

            expect(mockMessage.reply).toHaveBeenCalledTimes(1);
            expect(mockMessage.reply).toHaveBeenCalledWith(expect.stringContaining('搜尋可能尚未完成'));
            expect(log).toHaveBeenCalledWith(mockMessage.client, expect.stringContaining('本次第 2 頁'), 'error');
            expect(mockThread.send).not.toHaveBeenCalled();
            // Retry continues from the last successfully fetched page.
            const target = olderThread('retry-target', { name: 'MyGame', ownerId: mockMessage.author.id });
            mockForumChannel.threads.fetchArchived.mockResolvedValueOnce(archivedPage([target]));
            await devLogHandler.handleDevLog(mockMessage);
            expect(target.send).toHaveBeenCalled();
        } finally {
            errorLog.mockRestore();
        }
    });

    test.each(['empty-page', 'repeated-cursor'])('stops invalid pagination without reporting a false miss：%s', async mode => {
        mockForumChannel.threads.fetchActive.mockResolvedValue({ threads: [] });
        const page = archivedPage([olderThread('stuck')], true);
        if (mode === 'empty-page') mockForumChannel.threads.fetchArchived.mockResolvedValue(archivedPage([], true));
        else mockForumChannel.threads.fetchArchived.mockResolvedValue(page);
        const errorLog = jest.spyOn(console, 'error').mockImplementation(() => {});
        try {
            await devLogHandler.handleDevLog(mockMessage);

            expect(mockForumChannel.threads.fetchArchived).toHaveBeenCalledTimes(mode === 'empty-page' ? 1 : 2);
            expect(mockMessage.reply).toHaveBeenCalledWith(expect.stringContaining('尚未完成搜尋'));
        } finally {
            errorLog.mockRestore();
        }
    });

    test('does not retry a timed out send that may already have reached Discord', async () => {
        mockThread.send.mockRejectedValue(Object.assign(new Error('This operation was aborted'), { name: 'AbortError' }));
        const errorLog = jest.spyOn(console, 'error').mockImplementation(() => {});
        try {
            await devLogHandler.handleDevLog(mockMessage);

            expect(mockThread.send).toHaveBeenCalledTimes(1);
            expect(mockMessage.reply).toHaveBeenCalledWith(expect.stringContaining('先確認貼文是否已收到進度'));
        } finally {
            errorLog.mockRestore();
        }
    });

    test('should send format and routing diagnostics to the Discord logger', async () => {
        mockMessage.channel.id = '1442811186528911512';
        mockMessage.content = 'DevLog';

        await devLogHandler.handleDevLog(mockMessage);

        expect(log).toHaveBeenCalledWith(mockMessage.client,
            expect.stringContaining('來源頻道：1442811186528911512\n目標論壇：1230535700525486110'), 'info');
        expect(log).toHaveBeenCalledWith(mockMessage.client,
            expect.stringContaining('已回覆格式錯誤'), 'info');
    });

    test.each(['source-1', '1442811186528911512'])('should report format errors in %s even without a cached forum', async channelId => {
        mockMessage.channel.id = channelId;
        mockMessage.content = 'DevLog';
        mockMessage.guild.channels.cache.get.mockReturnValue(undefined);

        expect(await devLogHandler.handleDevLog(mockMessage)).toBe(true);
        expect(mockMessage.reply).toHaveBeenCalledWith(expect.objectContaining({
            content: expect.stringContaining('格式錯誤')
        }));
        expect(mockMessage.guild.channels.fetch).not.toHaveBeenCalled();
    });

    test('should fetch an uncached forum and forward to the group B target', async () => {
        mockMessage.channel.id = '1442811186528911512';
        mockMessage.guild.channels.cache.get.mockReturnValue(undefined);

        await devLogHandler.handleDevLog(mockMessage);

        expect(mockMessage.guild.channels.fetch).toHaveBeenCalledWith('1230535700525486110');
        expect(mockThread.send).toHaveBeenCalledWith(expect.objectContaining({ content: 'Update content' }));
        expect(mockMessage.react).toHaveBeenCalledWith('✅');
    });

    test.each([null, { type: ChannelType.GuildText }])('should reply when the target is missing or is not a forum：%j', async target => {
        mockMessage.guild.channels.cache.get.mockReturnValue(undefined);
        mockMessage.guild.channels.fetch.mockResolvedValue(target);
        const errorLog = jest.spyOn(console, 'error').mockImplementation(() => {});
        try {
            expect(await devLogHandler.handleDevLog(mockMessage)).toBe(true);
            expect(mockMessage.reply).toHaveBeenCalledWith(expect.stringContaining('不存在或不是論壇頻道'));
            expect(mockThread.send).not.toHaveBeenCalled();
        } finally {
            errorLog.mockRestore();
        }
    });

    test('should report a forum access failure and log a failed error reply', async () => {
        mockMessage.guild.channels.cache.get.mockReturnValue(undefined);
        mockMessage.guild.channels.fetch.mockRejectedValue(new Error('Missing Access'));
        const errorLog = jest.spyOn(console, 'error').mockImplementation(() => {});
        try {
            await devLogHandler.handleDevLog(mockMessage);
            expect(mockMessage.reply).toHaveBeenCalledWith(expect.stringContaining('Missing Access'));
            expect(log).toHaveBeenCalledWith(mockMessage.client,
                expect.stringContaining('錯誤：Missing Access'), 'error');
            expect(mockThread.send).not.toHaveBeenCalled();

            mockMessage.reply.mockRejectedValue(new Error('Missing Permissions'));
            expect(await devLogHandler.handleDevLog(mockMessage)).toBe(true);
            expect(errorLog).toHaveBeenCalledWith(
                expect.stringContaining('無法回覆來源頻道'), expect.any(Error)
            );
            expect(log).toHaveBeenCalledWith(mockMessage.client,
                expect.stringContaining('無法回覆來源頻道'), 'error');
        } finally {
            errorLog.mockRestore();
        }
    });

    test('should ignore messages without prefix', async () => {
        mockMessage.content = 'Hello world';
        const result = await devLogHandler.handleDevLog(mockMessage);
        expect(result).toBe(false);
    });

    test('should ignore messages from non-source channels', async () => {
        mockMessage.channel.id = 'other-channel';
        const result = await devLogHandler.handleDevLog(mockMessage);
        expect(result).toBe(false);
    });

    test('should reply error if format is invalid', async () => {
        mockMessage.content = 'DevLog'; // No game name
        const result = await devLogHandler.handleDevLog(mockMessage);
        expect(result).toBe(true);
        expect(mockMessage.reply).toHaveBeenCalledWith(expect.objectContaining({
            content: expect.stringMatching(/格式錯誤/)
        }));
    });

    test('should find thread by exact name match and forward message', async () => {
        // "MyGame" matches thread name "MyGame"
        mockMessage.content = 'DevLog MyGame Today I did some coding';
        
        await devLogHandler.handleDevLog(mockMessage);

        expect(mockThread.send).toHaveBeenCalledWith(expect.objectContaining({
            content: 'Today I did some coding'
        }));
        expect(mockMessage.react).toHaveBeenCalledWith('✅');
    });

    test('should find thread by partial name match', async () => {
        // "Game" is in "MyGame" -> High similarity (0.9)
        mockMessage.content = 'DevLog Game Update content';
        
        await devLogHandler.handleDevLog(mockMessage);

        expect(mockThread.send).toHaveBeenCalled();
    });

    test('should reply error if no matching thread found', async () => {
        // "NonExistent" shares no bigrams with "MyGame", so score should be 0
        mockMessage.content = 'DevLog NonExistent Update content';
        
        await devLogHandler.handleDevLog(mockMessage);

        expect(mockMessage.reply).toHaveBeenCalledWith(expect.objectContaining({
            content: expect.stringMatching(/找不到指定文章/)
        }));
        expect(mockThread.send).not.toHaveBeenCalled();
    });
});
