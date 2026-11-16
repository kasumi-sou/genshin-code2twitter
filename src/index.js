// エンドポイント
const ScriptProperties = PropertiesService.getScriptProperties();
const GENSHIN_CODE = "https://hoyo-codes.seria.moe/codes?game=genshin";


function getCode() {
  const response = UrlFetchApp.fetch(GENSHIN_CODE);
  const responseCode = response.getResponseCode();
  const contentText = response.getContentText();
  console.log(responseCode);
  const recievedCodesObj = JSON.parse(contentText);
  console.log(recievedCodesObj);

  if (responseCode < 200 || responseCode >= 300) {
    return console.error(`error ${responseCode}`);
  }

  // 受け取ったギフトコードのidを抽出

  const recievedCodeIdsArr = recievedCodesObj.codes.map(e => e.id).toSorted((a, b) => a - b);



  // 不要なkeyを除外
  const cachedIds = ScriptProperties.getProperty("ids");
  // console.log(cachedIds);
  // console.log(recievedCodeIds.toString())

  if (!cachedIds || cachedIds !== recievedCodeIdsArr.toString()) {
    const cachedIdsArr = cachedIds ? cachedIds.split(",").map(Number) : [];
    console.log(cachedIdsArr); // キャッシュ済のコード
    console.log(recievedCodeIdsArr); // 受信したコード

    const setCachedIdsArr = new Set(cachedIdsArr);

    // 受信したコードにのみ含まれるidを抽出
    const diff = recievedCodeIdsArr.filter(e => !setCachedIdsArr.has(e));
    console.log(diff);

    if (diff.length === 0) {
      ScriptProperties.setProperty("ids", recievedCodeIdsArr.toString());
      return;
    }

    let newCodesArr = []; // 差分すなわち新規のコード

    diff.forEach(e => {
      newCodesArr.push(recievedCodesObj.codes.find(code => {
        return code.id === e;
      }));
    });

    console.log(newCodesArr);

    let tweetText = "新着コードが届きました！！🥳\n\n"

    newCodesArr.forEach(e => {
        const rewards = e.rewards ? e.rewards : "（報酬情報不明）";
        tweetText += (`https://genshin.hoyoverse.com/ja/gift?code=${e.code}\n報酬: ${rewards}\n`);
      })

    const map = {
      ";" : ", ",
      "and" : ",",
      "*" : " x",
      "mora" : "モラ",
      "primogems" : "原石",
      "primogem" : "原石",
      "hero's wit" : "大英雄の経験",
      "adventurer's experience" : "冒険家の経験",
      "mystic enhancement ore" : "仕上げ用魔鉱",
      "fine enhancement ore" : "仕上げ用良鉱",
      "geode of replication" : "再現群晶"
    }

    const regex = new RegExp(
      Object.keys(map)
        .map(s => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
        .join("|"),
      "gi"
    );

    tweetText = tweetText.replace(regex, (e) => map[e.toLowerCase()]);

    console.log(tweetText);

    const sortedRecievedCodeIdsArr = recievedCodeIdsArr.toSorted((a, b) => a - b);

    // ScriptProperties.setProperty("ids", sortedRecievedCodeIdsArr.toString());

    return [
      tweetText,
      sortedRecievedCodeIdsArr,
      newCodesArr.map(e => e.code)
    ];
  }else {
    return;
  }
}

// 設定手順:
// 1. IFTTT_WEBHOOK_URLを設定し、setupTweetRetryを一度実行する。
// 2. GASを「自分として実行・全員がアクセス可」のWebアプリとしてデプロイする。
// 3. 別アプレット: X「New tweet by you」→ Webhooks「Make a web request」。
//    URL: <GASの/exec URL>?token=<IFTTT_CALLBACK_TOKENプロパティの値>
//    Method: POST / Content Type: text/plain / Body: Textのingredientのみ。
// 4. 投稿用アプレットは従来どおり本文をValue1にする。doTweetを定期実行する。
// コード更新時はWebアプリのデプロイも新バージョンに更新する。
const PENDING_TWEET_KEY = "pendingTweet";
const TWEET_RETRY_WAIT_MS = 15 * 60 * 1000;
const TWEET_MAX_ATTEMPTS = 4; // 初回1回 + 再送3回

function withTweetLock_(action) {
  const lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    return action();
  } finally {
    lock.releaseLock();
  }
}

function readPendingTweet_() {
  const raw = ScriptProperties.getProperty(PENDING_TWEET_KEY);
  return raw ? JSON.parse(raw) : null;
}

function savePendingTweet_(pending) {
  const json = JSON.stringify(pending);
  // Script Propertiesの1値あたりの上限に達する前に停止する。
  if (Utilities.newBlob(json).getBytes().length > 8500) {
    throw new Error("投稿待ちデータが大きすぎます。本文を分割してください。");
  }
  ScriptProperties.setProperty(PENDING_TWEET_KEY, json);
}

function tweetWebhookUrl_() {
  const url = ScriptProperties.getProperty("IFTTT_WEBHOOK_URL");
  if (!url || !url.trim()) {
    throw new Error("IFTTT_WEBHOOK_URLを設定してください。");
  }
  if (!ScriptProperties.getProperty("IFTTT_CALLBACK_TOKEN")) {
    throw new Error("先にsetupTweetRetryを実行し、投稿確認用アプレットを設定してください。");
  }
  return url.trim();
}

// 確認待ちは1件ずつ処理。確認が終わるまで次の投稿は作らない。
function doTweet() {
  return withTweetLock_(() => {
    const existing = readPendingTweet_();
    if (existing) {
      return sendPendingTweet_(existing);
    }
    const webhookUrl = tweetWebhookUrl_();
    const info = getCode();
    if (!info) return console.log("There was no new code.");

    const id = Utilities.getUuid().replace(/-/g, "");
    const marker = `#gc_${id}`;

    let tweetText = `${info[0]}\n${marker}`;

    // X換算で280文字を超えた場合はコードのみ
    if (countXChars_(tweetText) > X_POST_LIMIT) {
      tweetText = `${info[2].join("\n")}\n${marker}`;
    }

    // コードのみでも280文字を超えた場合
    if (countXChars_(tweetText) > X_POST_LIMIT) {
      throw new Error(
        `投稿文字数が上限を超えています: ${countXChars_(tweetText)}文字`
      );
    }

    console.log(
      `X換算文字数: ${countXChars_(tweetText)}/${X_POST_LIMIT}`
    );


    const pending = {
      id,
      text: tweetText,
      ids: info[1].toString(),
      attempts: 0,
      nextAttemptAt: 0,
      status: "pending",
      createdAt: Date.now(),
    };
    // 送信前に永続化し、通信失敗や実行中断でも本文を失わない。
    savePendingTweet_(pending);
    sendPendingTweet_(pending, webhookUrl);
  });
}

function sendPendingTweet_(pending, webhookUrl) {
  if (pending.status === "manual_review") {
    return console.warn("投稿未確認のため停止中。getTweetRetryStatusで確認してください。");
  }
  if (Date.now() < pending.nextAttemptAt) return;
  if (pending.attempts >= TWEET_MAX_ATTEMPTS) {
    pending.status = "manual_review";
    savePendingTweet_(pending);
    return console.error("再送上限に達しました。IFTTT ActivityとXを確認してください。");
  }
  const url = webhookUrl || tweetWebhookUrl_();
  pending.attempts += 1;
  pending.status = "awaiting_confirmation";
  pending.nextAttemptAt = Date.now() + TWEET_RETRY_WAIT_MS;
  savePendingTweet_(pending);
  // エラー時もidsは更新しない。次の定期実行で再送する。
  postToIFTTT_(url, pending.text);
}

// setupTweetRetryが5分間隔で実行する。新着コード取得はdoTweetが担当する。
function retryPendingTweets() {
  return withTweetLock_(() => {
    const pending = readPendingTweet_();
    if (pending) sendPendingTweet_(pending);
  });
}

// 同じアカウントで繰り返し実行してもトークンとトリガーを重複作成しない。
function setupTweetRetry() {
  return withTweetLock_(() => {
    if (!ScriptProperties.getProperty("IFTTT_CALLBACK_TOKEN")) {
      ScriptProperties.setProperty("IFTTT_CALLBACK_TOKEN", Utilities.getUuid().replace(/-/g, ""));
    }
    const exists = ScriptApp.getProjectTriggers().some(t => t.getHandlerFunction() === "retryPendingTweets");
    if (!exists) {
      ScriptApp.newTrigger("retryPendingTweets").timeBased().everyMinutes(5).create();
    }
    console.log("再送監視を設定しました。IFTTT_CALLBACK_TOKENを使って確認用アプレットを設定してください。");
  });
}

// 投稿確認アプレットから本文をtext/plainで受信する（JSONのエスケープ不要）。
function doPost(e) {
  const token = ScriptProperties.getProperty("IFTTT_CALLBACK_TOKEN");
  if (!token || !e || !e.parameter || e.parameter.token !== token) {
    return ContentService.createTextOutput("unauthorized");
  }
  const text = e.postData ? e.postData.contents : "";
  const markers = String(text || "").match(/#gc_[a-f0-9]{32}\b/g) || [];
  return withTweetLock_(() => {
    const pending = readPendingTweet_();
    if (!pending || !markers.includes(`#gc_${pending.id}`)) {
      return ContentService.createTextOutput("ignored");
    }
    // 上限停止後の遅延通知も受理する。重複通知は次回ignoredになる。
    ScriptProperties.setProperty("ids", pending.ids);
    ScriptProperties.deleteProperty(PENDING_TWEET_KEY);
    console.log(`投稿確認完了: ${pending.id}`);
    return ContentService.createTextOutput("confirmed");
  });
}

function getTweetRetryStatus() {
  return withTweetLock_(() => {
    const pending = readPendingTweet_();
    console.log(pending ? JSON.stringify(pending) : "確認待ちの投稿はありません。");
    return pending;
  });
}

// Xに投稿が存在しないことを手動確認した後だけ実行する。
// 保存本文と識別子を保持して、再送枠（最大4回）を再開する。
function resumePendingTweet() {
  return withTweetLock_(() => {
    const pending = readPendingTweet_();
    if (!pending) return;
    pending.attempts = 0;
    pending.nextAttemptAt = 0;
    pending.status = "pending";
    savePendingTweet_(pending);
    sendPendingTweet_(pending);
  });
}

// bestdori-trackingのpostToIFTTT_と同じ形式で本文を送信する。
function postToIFTTT_(webhookUrl, tweetText) {
  const res = UrlFetchApp.fetch(webhookUrl, {
    method: "post",
    contentType: "application/json",
    payload: JSON.stringify({ value1: tweetText, value2: "", value3: "" }),
    muteHttpExceptions: true,
  });

  const code = res.getResponseCode();
  if (code < 200 || code >= 300) {
    throw new Error(`IFTTT Webhooksの呼び出しに失敗しました (${code})`);
  }
  Logger.log(`IFTTT Webhooksがリクエストを受け付けました (HTTP ${code})。`);
}

function clearPendingTweet() {
  return withTweetLock_(() => {
    const pending = readPendingTweet_();

    if (!pending) {
      console.log("投稿待ちデータはありません。");
      return;
    }

    // 投稿待ちだけ削除。idsは更新しない。
    ScriptProperties.deleteProperty(PENDING_TWEET_KEY);

    console.log("古い投稿待ちデータを削除しました。");
  });
}


// twitterの最大文字数
const X_POST_LIMIT = 280;

// Xの文字数計算（通常文字・日本語・URL）
function countXChars_(text) {
  const countPlain = str => {
    let length = 0;

    for (const char of str) {
      const cp = char.codePointAt(0);

      // Xで1文字として数えるUnicode範囲
      const single =
        cp <= 0x10FF ||
        (cp >= 0x2000 && cp <= 0x200D) ||
        (cp >= 0x2010 && cp <= 0x201F) ||
        (cp >= 0x2032 && cp <= 0x2037);

      length += single ? 1 : 2;
    }

    return length;
  };

  // URLは長さに関係なく23文字
  const urlRegex = /https?:\/\/[^\s]+/gi;
  let total = 0;
  let lastIndex = 0;
  let match;

  while ((match = urlRegex.exec(text)) !== null) {
    total += countPlain(text.slice(lastIndex, match.index));
    total += 23;
    lastIndex = urlRegex.lastIndex;
  }

  total += countPlain(text.slice(lastIndex));

  return total;
}

