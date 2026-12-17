const { ChannelType } = require("discord.js");
const config = require("../config/config.js");
const log = require("./logger");

const TRIGGER_PREFIX = config.TRIGGER_PREFIX;
const DEV_LOG_GROUPS = config.DEV_LOG_GROUPS;

// 快取儲存空間 (放在這裡才能在不同訊息間共用)
// 依論壇與作者分開快取，並記住封存列表的分頁位置。
const threadCache = new Map();
const CACHE_DURATION = 60 * 1000; // 快取有效時間：60秒
const MIB = 1024 * 1024;
// Discord 單次發訊請求上限 25 MiB，預留 1 MiB 給文字與 multipart 欄位。
const ATTACHMENT_BATCH_BYTES = 24 * MIB;

function planAttachmentBatches(files, guild) {
    // Bot 不會繼承發訊者個人的 Nitro 上傳額度。
    const serverLimit = (guild.premiumTier >= 3 ? 100 : guild.premiumTier >= 2 ? 50 : 20) * MIB;
    const fileLimit = Math.min(serverLimit, ATTACHMENT_BATCH_BYTES);
    const oversized = files.filter(file => Number.isFinite(file.size) && file.size > fileLimit);
    if (oversized.length) {
        const error = new Error(`附件超過轉發單檔上限 ${fileLimit / MIB} MiB：${oversized.map(file => `${file.name}（${(file.size / MIB).toFixed(2)} MiB）`).join('、')}。請先壓縮或改為影片／連結後再送出。`);
        error.code = 'DEV_LOG_ATTACHMENT_LIMIT';
        throw error;
    }
    const batches = [];
    let current = [];
    let bytes = 0;
    for (const file of files) {
        if (!Number.isFinite(file.size) || file.size < 0) {
            const error = new Error('無法確認附件大小，請重新上傳附件後再試。');
            error.code = 'DEV_LOG_ATTACHMENT_LIMIT';
            throw error;
        }
        if (current.length && (bytes + file.size > ATTACHMENT_BATCH_BYTES || current.length >= 10)) {
            batches.push(current);
            current = [];
            bytes = 0;
        }
        current.push(file);
        bytes += file.size;
    }
    if (current.length || !batches.length) batches.push(current);
    return batches;
}

/**
 * 計算兩個字串的相似度 (Dice Coefficient)
 * 會自動移除符號並轉小寫，支援中文與英文
 * @param {string} str1 輸入的名稱
 * @param {string} str2 比較對象(標題)
 * @returns {number} 0.0 ~ 1.0 (1.0 代表完全一樣)
 */
function getSimilarity(str1, str2) {
    // 1. 清洗字串：轉小寫，移除所有非文字(標點符號、括號、空白)
    const clean = (s) => s.toLowerCase().replace(/[^\w\u4e00-\u9fa5]/g, "");
  
    const s1 = clean(str1);
    const s2 = clean(str2);
  
    // 2. 特殊狀況判斷
    if (!s1 || !s2) return 0;
    if (s1 === s2) return 1; // 完全一樣
    if (s2.includes(s1)) return 0.9; // 標題包含輸入 (例如輸入"哥布林"，標題"布林布林哥布林") 給予極高分
  
    // 3. Bigram (雙字切分) 演算法
    const getBigrams = (string) => {
      const bigrams = [];
      for (let i = 0; i < string.length - 1; i++) {
        bigrams.push(string.substring(i, i + 2));
      }
      return bigrams;
    };
  
    const s1Gram = getBigrams(s1);
    const s2Gram = getBigrams(s2);
  
    if (s1Gram.length === 0 || s2Gram.length === 0) return 0;
  
    let intersection = 0;
    // 計算重疊的字組數量
    for (let i = 0; i < s1Gram.length; i++) {
      const item = s1Gram[i];
      if (s2Gram.includes(item)) {
        intersection++;
        // 避免重複計算同一個 bigram，這裡簡單處理即可，若要嚴謹可移除 s2Gram 中的該元素
      }
    }
  
    // Dice 公式: (2 * 交集數量) / (集合A長度 + 集合B長度)
    return (2.0 * intersection) / (s1Gram.length + s2Gram.length);
  }

module.exports = {
    async handleDevLog(message, client = message.client) {
        const currentGroup = DEV_LOG_GROUPS.find(group => group.sourceIds.includes(message.channel.id));

        if (!currentGroup || !message.content.startsWith(TRIGGER_PREFIX)) {
            return false; // Not a dev log message
        }

        const targetForumId = currentGroup.targetId;
        let stage = '檢查指令格式';
        let sentBatches = 0;
        let totalBatches = 0;
        const audit = async (status, detail = '', type = 'info') => {
            if (!client) return;
            await log(client, `[開發進度] ${status}\n來源頻道：${message.channel.id}\n目標論壇：${targetForumId}\n訊息 ID：${message.id}${detail ? `\n${detail}` : ''}`, type);
        };

        try {
            await audit('進入轉發處理');
            // 1. 解析內容：分離 [遊戲名稱] 與 [進度內容]
            // 移除前綴並去除前後空白
            const rawContent = message.content.slice(TRIGGER_PREFIX.length).trim();

            // 使用正規表達式抓取第一個空格前的字當作「遊戲名稱」
            // 格式假設：開發進度 遊戲名稱 內容...
            const splitMatch = rawContent.match(/^(\S+)\s+([\s\S]*)$/);

            let gameName = null;
            let logContent = null;
            const attachmentFiles = Array.from(message.attachments.values());

            if (splitMatch) {
                gameName = splitMatch[1]; // 第一個捕捉組：遊戲名稱
                logContent = splitMatch[2]; // 第二個捕捉組：剩餘內容
            } else if (rawContent.length > 0) {
                // 如果只有兩個部分（例如：開發進度 遊戲名），沒有內容，但可能有圖片
                gameName = rawContent.trim(); // 整個當作遊戲名
                logContent = ""; // 內容為空
            }

            // ❌ 錯誤情況 A：格式錯誤（抓不到遊戲名稱）
            if (!gameName) {
                await message.reply({
                    content: `❌ **格式錯誤！**\n請依照格式輸入：\`${TRIGGER_PREFIX} [遊戲名稱] [進度內容]\`\n範例：\`${TRIGGER_PREFIX} 勇者鬥惡龍 今天畫了主角圖\``
                });
                await audit('已回覆格式錯誤');
                return true;
            }

            // 檢查有沒有實質內容（至少要有文字或圖片）
            if (!logContent && attachmentFiles.length === 0) {
                await message.reply("⚠️ 請輸入進度內容或上傳圖片喔！");
                await audit('已提示補上進度內容或圖片');
                return true;
            }

            // 全部附件先檢查，避免最後一個檔案過大時才發現前面已送出。
            stage = '檢查附件大小';
            const attachmentBatches = planAttachmentBatches(attachmentFiles, message.guild);
            totalBatches = attachmentBatches.length;
            if (attachmentFiles.length) {
                await audit('附件檢查完成', `附件數量：${attachmentFiles.length}\n總大小：${(attachmentFiles.reduce((sum, file) => sum + file.size, 0) / MIB).toFixed(2)} MiB\n轉發批次：${totalBatches}`);
            }

            // 格式正確後才查找論壇；快取未命中時向 Discord 查詢。
            stage = '查找目標論壇';
            await audit('開始查找目標論壇');
            const forumChannel = message.guild.channels.cache.get(targetForumId)
                || await message.guild.channels.fetch(targetForumId);

            if (!forumChannel || forumChannel.type !== ChannelType.GuildForum) {
                console.error(`❌ [DevLog] 目標論壇不存在或類型不符：${targetForumId}`);
                await audit('目標論壇不存在或類型不符', `頻道類型：${forumChannel?.type ?? '找不到頻道'}`, 'error');
                await message.reply(`❌ 無法轉發：目標 <#${targetForumId}> 不存在或不是論壇頻道，請聯絡管理員確認設定。`);
                return true;
            }

            // 2. 搜尋該作者的對應貼文 (改用模糊比對)
            // A. 抓取「活躍中」的貼文
            stage = '讀取活躍貼文';
            const activeData = await forumChannel.threads.fetchActive();

            // 將 Collection 轉為 Array 並過濾出作者的文章
            const userActiveThreads = activeData.threads.filter(t => t.ownerId === message.author.id);

            let targetThread = null;
            let maxScore = 0;

            // 先在活躍列表中找找看有沒有「完全命中」或「高度相似」的
            userActiveThreads.forEach(thread => {
                const score = getSimilarity(gameName, thread.name);
                if (score > maxScore) {
                    maxScore = score;
                    targetThread = thread;
                }
            });

            // 如果在活躍貼文裡已經找到非常像的 (分數 >= 0.9)，就直接用，不用浪費資源去抓封存的
            if (maxScore < 0.9) {

                // B. 逐頁搜尋封存貼文；fetchAll 並不會替公開貼文自動分頁。
                const cacheKey = `${targetForumId}:${message.author.id}`;
                const cachedData = threadCache.get(cacheKey);
                const cached = cachedData && Date.now() - cachedData.timestamp < CACHE_DURATION;
                const search = cached
                    ? { ...cachedData, threads: [...cachedData.threads] }
                    : { threads: [], before: undefined, complete: false };
                const considerThread = thread => {
                    const score = getSimilarity(gameName, thread.name);
                    if (score > maxScore) {
                        maxScore = score;
                        targetThread = thread;
                    }
                };
                search.threads.forEach(considerThread);

                let pages = 0;
                let scanned = 0;
                while (maxScore < 0.9 && !search.complete) {
                    stage = `讀取封存貼文（本次第 ${pages + 1} 頁）`;
                    const archivedData = await forumChannel.threads.fetchArchived({
                        type: 'public',
                        limit: 100,
                        ...(search.before ? { before: new Date(search.before) } : {})
                    });
                    const page = Array.from(archivedData.threads.values());
                    pages++;
                    scanned += page.length;

                    // 下一頁依整頁最舊的封存時間取得，不能依作者過濾後再取游標。
                    const oldest = Math.min(...page.map(thread => thread.archiveTimestamp));
                    if (archivedData.hasMore && (!page.length || !Number.isFinite(oldest)
                        || (search.before !== undefined && oldest >= search.before))) {
                        throw new Error('封存貼文分頁未能繼續，尚未完成搜尋，請稍後重試');
                    }
                    for (const thread of page) {
                        if (thread.ownerId !== message.author.id) continue;
                        search.threads.push(thread);
                        considerThread(thread);
                    }
                    search.complete = !archivedData.hasMore;
                    search.before = Number.isFinite(oldest) ? oldest : search.before;
                    // 中途找到文章時保留游標；下次搜尋不同遊戲仍可往舊頁繼續。
                    threadCache.set(cacheKey, { ...search, threads: [...search.threads], timestamp: Date.now() });
                }
                await audit('封存貼文搜尋完成', `本次讀取頁數：${pages}\n本次讀取篇數：${scanned}\n已讀完封存列表：${search.complete ? '是' : '否，已找到高度符合的貼文'}`);
            }

            // ❌ 錯誤情況 B：找不到對應文章
            if (!targetThread) {
                await message.reply({
                    content: `❌ **找不到指定文章！**\n\n**請先前往 <#${targetForumId}> 建立一篇標題包含「${gameName}」的貼文後再試一次。**`
                });
                await audit('找不到發訊者的對應貼文');
                return true;
            }

            // 3. 執行轉發
            for (const [index, files] of attachmentBatches.entries()) {
                stage = `發送進度至貼文（第 ${index + 1}/${totalBatches} 批）`;
                await audit('開始發送', `貼文 ID：${targetThread.id}\n批次：${index + 1}/${totalBatches}\n附件大小：${(files.reduce((sum, file) => sum + file.size, 0) / MIB).toFixed(2)} MiB`);
                await targetThread.send({
                    content: index === 0
                        ? logContent || `**${message.author.username} 更新了 ${gameName} 的進度：**`
                        : `**${gameName} 進度附件（${index + 1}/${totalBatches}）**`,
                    files,
                    // 同一來源、同一批次使用相同 nonce，降低 SDK 重試造成重複發送的風險。
                    ...(message.id ? { nonce: `${message.id}-${index}`, enforceNonce: true } : {})
                });
                sentBatches++;
                await audit('批次發送成功', `批次：${sentBatches}/${totalBatches}`);
            }
            await audit('轉發成功', `貼文 ID：${targetThread.id}\n已送出批次：${sentBatches}/${totalBatches}`);
            stage = '加入成功反應';
            await message.react("✅");

        } catch (err) {
            console.error(`❌ [DevLog] 轉發失敗：來源 ${message.channel.id}，目標 ${targetForumId}`, err);
            await audit('處理失敗', `階段：${stage}\n已確認送出批次：${sentBatches}/${totalBatches}\n錯誤：${err.message}`, 'error');
            try {
                const isTimeout = err.name === 'AbortError' || /aborted|timed?\s*out/i.test(err.message);
                let hint;
                if (err.code === 'DEV_LOG_ATTACHMENT_LIMIT') {
                    hint = '尚未送出任何進度或附件。';
                } else if (stage === '加入成功反應') {
                    hint = '進度已送出，但成功反應失敗，請勿重複提交。';
                } else if (stage.startsWith('發送進度至貼文')) {
                    hint = `${isTimeout ? '附件下載或上傳請求逾時／中止。' : '發送未全部完成。'}已確認送出 ${sentBatches}/${totalBatches} 批；請先確認貼文是否已收到進度，再決定是否重試，避免重複附件。`;
                } else {
                    hint = isTimeout
                        ? '請求逾時或中止，搜尋可能尚未完成，請稍後重試。'
                        : '請將這則錯誤提供給管理員，確認頻道設定、存取及發送權限。';
                }
                await message.reply(`❌ 處理失敗：${stage}\n${err.message}\n${hint}`);
            } catch (replyError) {
                console.error(`❌ [DevLog] 無法回覆來源頻道：${message.channel.id}`, replyError);
                await audit('無法回覆來源頻道', `錯誤：${replyError.message}`, 'error');
            }
        }

        return true; // Handled
    }
};
