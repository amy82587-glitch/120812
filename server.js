const express = require("express"); // 引入 Express 框架，用來建立 HTTP 伺服器與提供靜態網頁
const http = require("http"); // 引入 Node.js 內建 http 模組，供 Socket.IO 掛載使用
const { Server } = require("socket.io"); // 引入 Socket.IO 的 Server 類別，處理即時雙向連線
const path = require("path"); // 引入 path 模組，安全處理跨平台資料夾路徑

const app = express(); // 建立 Express 應用程式實例
const server = http.createServer(app); // 用 Express app 建立原生 HTTP 伺服器

const PORT = Number(process.env.PORT) || 3000; // 從環境變數讀取埠號，若未設定則預設使用 3000
const TEACHER_KEY = process.env.TEACHER_KEY || "change-me-teacher-key"; // 從環境變數讀取老師重置密碼，建議正式環境務必設定
const ALLOW_ORIGIN = process.env.ALLOW_ORIGIN || ""; // 從環境變數讀取允許跨網域連線的來源（例如 GitHub Pages 網址）

// 解析環境變數 ALLOW_ORIGIN：支援單一網址或逗號分隔的多個網址，未設定則預設允許所有來源（方便開發）
const allowedOrigins = ALLOW_ORIGIN
  .split(",") // 以逗號切割字串為陣列
  .map((origin) => origin.trim()) // 去除每個網址前後多餘空白
  .filter(Boolean); // 過濾掉空字串

// 設定 HTTP 跨網域標頭（CORS），讓外部前端（如 GitHub Pages）也能存取 Express 路由
app.use((req, res, next) => { // 註冊中介軟體處理每個 HTTP 請求
  const requestOrigin = req.headers.origin; // 取得請求來源網域
  if (allowedOrigins.length === 0) { // 若未指定 ALLOW_ORIGIN
    res.setHeader("Access-Control-Allow-Origin", "*"); // 允許任何來源存取
  } else if (requestOrigin && allowedOrigins.includes(requestOrigin)) { // 若請求來源在允許清單內
    res.setHeader("Access-Control-Allow-Origin", requestOrigin); // 回傳該來源網址作為允許對象
  }
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS"); // 允許的 HTTP 方法
  res.setHeader("Access-Control-Allow-Headers", "Content-Type"); // 允許的自訂請求標頭
  if (req.method === "OPTIONS") { // 若為瀏覽器預檢請求（Preflight）
    return res.sendStatus(204); // 直接回傳 204 No Content 結束預檢
  }
  next(); // 放行至下一個中介軟體或路由
});

// 建立 Socket.IO 伺服器實例並設定 CORS 規則
const io = new Server(server, { // 將 Socket.IO 綁定在 HTTP 伺服器上
  cors: { // 設定跨網域連線選項
    origin: allowedOrigins.length === 0 ? "*" : allowedOrigins, // 未設定 ALLOW_ORIGIN 時允許全部，否則限定清單
    methods: ["GET", "POST"], // 允許的連線方法
  },
});

// 設定 Express 提供 public 資料夾內的靜態網頁檔案（HTML、JS、CSS、3D 模型等）
app.use(express.static(path.join(__dirname, "public"))); // 將專案根目錄下的 public 設為靜態資源目錄

// 遊戲設定常數
const TOTAL_QUESTIONS = 6; // 本局遊戲總題數固定為 6 題
const BROADCAST_INTERVAL_MS = 100; // 位置廣播間隔為 100 毫秒（即每 0.1 秒）
const MAX_NICKNAME_LENGTH = 12; // 玩家暱稱最大長度為 12 個字元
const MIN_CHAR_ID = 0; // 角色編號最小值
const MAX_CHAR_ID = 20; // 角色編號最大值（可依 Three.js 角色數量調整）
const MIN_POS = -500; // 場地 X / Z 座標允許的最小值
const MAX_POS = 500; // 場地 X / Z 座標允許的最大值
const MIN_FACING = -Math.PI * 2; // 面向角度最小值（弧度）
const MAX_FACING = Math.PI * 2; // 面向角度最大值（弧度）

// 記憶體狀態儲存（不使用資料庫，伺服器重啟或重置會清空）
let gameStartTime = Date.now(); // 目前這一局的伺服器開始時間戳記（毫秒）
const players = new Map(); // 儲存所有線上玩家狀態：socket.id -> 玩家物件

// 工具函式：限制數值落在 [min, max] 區間內，若非有效有限數字則回傳 fallback
function clampNumber(value, min, max, fallback) { // 定義數值範圍檢查與防呆函式
  if (typeof value !== "number" || !Number.isFinite(value)) { // 檢查是否為有限數字
    return fallback; // 非合法數字時回傳預設值
  }
  return Math.min(max, Math.max(min, value)); // 將數值夾在 min 與 max 之間
}

// 工具函式：清理並限制暱稱長度（最多 12 個字，使用 Array.from 正確計算 Unicode 字元數，避免中文字或 emoji 被截斷一半）
function sanitizeNickname(rawName) { // 定義暱稱驗證與清理函式
  if (typeof rawName !== "string") { // 若傳入不是字串
    return "玩家"; // 使用預設暱稱
  }
  const trimmed = rawName.trim().replace(/\s+/g, " "); // 去除前後空白並將連續空白壓縮為單一空白
  if (!trimmed) { // 若清理後為空字串
    return "玩家"; // 使用預設暱稱
  }
  const chars = Array.from(trimmed); // 將字串轉為字元陣列，正確計算中文字與符號數量
  return chars.slice(0, MAX_NICKNAME_LENGTH).join(""); // 最多取前 12 個字並重新接回字串
}

// 工具函式：產生目前的排行榜陣列（只存在記憶體）
function buildLeaderboard() { // 定義排行榜排序與格式化函式
  const list = []; // 建立存放排行榜項目的陣列
  for (const p of players.values()) { // 走訪目前所有線上玩家
    list.push({ // 推入每位玩家的排行資料
      id: p.id, // 玩家連線 ID
      nickname: p.nickname, // 玩家暱稱
      characterId: p.characterId, // 角色編號
      correctCount: p.correctCount, // 答對題數
      firstTryCorrectCount: p.firstTryCorrectCount, // 第一次就答對題數
      completed: p.completed, // 是否已完成六題全對
      finishOrder: p.finishOrder, // 完成順序（1 為最快完成，未完成為 null）
      elapsedMs: p.elapsedMs, // 從開局到六題全對所花費的伺服器毫秒數（未完成為 null）
    });
  }

  // 排序規則：已完成者優先 -> 完成順序較小者優先 -> 答對題數較多者優先 -> 第一次答對較多者優先 -> 暱稱排序
  list.sort((a, b) => { // 兩兩比較玩家排行
    if (a.completed !== b.completed) { // 若其中一人已完成、一人未完成
      return a.completed ? -1 : 1; // 已完成者排在前面
    }
    if (a.completed && b.completed) { // 若兩人都已完成六題全對
      if (a.finishOrder !== b.finishOrder) { // 依完成順序先後排序
        return a.finishOrder - b.finishOrder; // 完成順序數字小者在前
      }
      if (a.elapsedMs !== b.elapsedMs) { // 若完成順序相同則比用時
        return a.elapsedMs - b.elapsedMs; // 用時較短者在前
      }
    }
    if (b.correctCount !== a.correctCount) { // 未完成或同分時，比答對題數
      return b.correctCount - a.correctCount; // 答對題數多者在前
    }
    if (b.firstTryCorrectCount !== a.firstTryCorrectCount) { // 答對題數相同時，比第一次就答對題數
      return b.firstTryCorrectCount - a.firstTryCorrectCount; // 第一次答對多者在前
    }
    return a.nickname.localeCompare(b.nickname, "zh-Hant"); // 最後依繁體中文暱稱排序
  });

  return list.map((item, index) => ({ // 加上目前名次 rank（從 1 開始）
    rank: index + 1, // 名次
    ...item, // 展開原本的排行欄位
  }));
}

// 工具函式：廣播最新排行榜給所有已連線客戶端
function broadcastRank() { // 定義廣播 rank 事件的函式
  io.emit("rank", { // 向所有連線中的 Socket 發送 rank 事件
    leaderboard: buildLeaderboard(), // 附上最新排序的排行榜陣列
    gameStartTime, // 附上本局伺服器開始時間
    serverTime: Date.now(), // 附上目前伺服器時間
  });
}

// 監聽 Socket.IO 客戶端連線事件
io.on("connection", (socket) => { // 當有新玩家連上伺服器時執行
  console.log(`[連線] 玩家已連入: ${socket.id}`); // 在伺服器主控台印出連線紀錄

  // 預先建立預設玩家資料（尚未送 join 前也能安全處理 move / progress）
  players.set(socket.id, { // 將新玩家存入記憶體 Map
    id: socket.id, // 連線 ID
    nickname: `玩家_${socket.id.slice(0, 4)}`, // 預設暱稱
    characterId: 0, // 預設角色編號
    x: 0, // 預設 X 座標
    z: 0, // 預設 Z 座標
    facing: 0, // 預設面向角度
    correctCount: 0, // 答對題數（0 ~ 6）
    firstTryCorrectCount: 0, // 第一次就答對題數（0 ~ 6）
    completed: false, // 是否六題全對
    finishOrder: null, // 完成順序（1, 2, 3...）
    elapsedMs: null, // 完成用時（毫秒）
    joined: false, // 是否已送出 join 事件
  });

  // 1. 處理玩家加入事件：join（暱稱、角色編號）
  socket.on("join", (payload = {}) => { // 監聽客戶端送來的 join 事件，預設空物件避免解構錯誤
    const player = players.get(socket.id); // 取得該連線對應的玩家資料
    if (!player) return; // 若找不到玩家資料則直接返回

    const data = typeof payload === "object" && payload !== null ? payload : {}; // 確保 payload 為物件
    const nickname = sanitizeNickname(data.nickname); // 驗證並限制暱稱最多 12 個字
    const characterId = Math.round( // 角色編號取整數
      clampNumber(Number(data.characterId), MIN_CHAR_ID, MAX_CHAR_ID, 0) // 限制角色編號在合法範圍內
    );

    player.nickname = nickname; // 更新玩家暱稱
    player.characterId = characterId; // 更新玩家角色編號
    player.joined = true; // 標記玩家已正式加入

    socket.emit("joined", { // 回傳加入成功資訊給該玩家本人
      id: socket.id, // 自己的 ID
      nickname: player.nickname, // 清理後的暱稱
      characterId: player.characterId, // 驗證後的角色編號
      gameStartTime, // 本局開始時間
    });

    broadcastRank(); // 玩家加入使排行榜有變化，廣播最新 rank
  });

  // 2. 處理玩家移動事件：move（x、z、面向）
  socket.on("move", (payload = {}) => { // 監聽客戶端送來的 move 事件
    const player = players.get(socket.id); // 取得該連線對應的玩家資料
    if (!player) return; // 若玩家不存在則返回

    const data = typeof payload === "object" && payload !== null ? payload : {}; // 確保 payload 為物件
    // 支援 facing 或 rotationY 欄位名稱，並嚴格檢查數值範圍
    const rawFacing = data.facing !== undefined ? data.facing : data.rotationY; // 讀取面向角度欄位

    player.x = clampNumber(Number(data.x), MIN_POS, MAX_POS, player.x); // 檢查並更新 X 座標
    player.z = clampNumber(Number(data.z), MIN_POS, MAX_POS, player.z); // 檢查並更新 Z 座標
    player.facing = clampNumber(Number(rawFacing), MIN_FACING, MAX_FACING, player.facing); // 檢查並更新面向角度
  });

  // 3. 處理玩家答題進度事件：progress（答對題數、第一次就答對題數）
  socket.on("progress", (payload = {}) => { // 監聽客戶端送來的 progress 事件
    const player = players.get(socket.id); // 取得該連線對應的玩家資料
    if (!player) return; // 若玩家不存在則返回

    const data = typeof payload === "object" && payload !== null ? payload : {}; // 確保 payload 為物件
    // 同時相容常見欄位命名（correctCount / correct、firstTryCorrectCount / firstTryCorrect）
    const rawCorrect = data.correctCount !== undefined ? data.correctCount : data.correct; // 讀取答對題數
    const rawFirstTry = // 讀取第一次就答對題數
      data.firstTryCorrectCount !== undefined
        ? data.firstTryCorrectCount
        : data.firstTryCorrect;

    const correctCount = Math.round( // 答對題數取整數
      clampNumber(Number(rawCorrect), 0, TOTAL_QUESTIONS, player.correctCount) // 限制範圍在 0 到 6 題之間
    );
    const firstTryCorrectCount = Math.round( // 第一次就答對題數取整數
      clampNumber(Number(rawFirstTry), 0, correctCount, player.firstTryCorrectCount) // 限制在 0 到本次答對題數之間（不可能比總答對數還多）
    );

    const prevCorrect = player.correctCount; // 記錄更新前的答對題數
    const prevFirstTry = player.firstTryCorrectCount; // 記錄更新前的第一次答對題數
    const wasCompleted = player.completed; // 記錄更新前是否已完成

    player.correctCount = correctCount; // 更新答對題數
    player.firstTryCorrectCount = firstTryCorrectCount; // 更新第一次就答對題數

    // 當六題全對且尚未記錄完成狀態時，使用「伺服器的時間」計算完成順序與用時
    if (correctCount >= TOTAL_QUESTIONS && !player.completed) { // 判斷是否剛達成六題全對
      const now = Date.now(); // 取得目前伺服器的毫秒時間戳記
      let finishedCount = 0; // 統計目前已有幾位玩家完成六題全對
      for (const p of players.values()) { // 走訪所有玩家
        if (p.completed) { // 若該玩家已完成
          finishedCount += 1; // 完成人數加 1
        }
      }
      player.completed = true; // 標記為已完成六題全對
      player.finishOrder = finishedCount + 1; // 設定完成順序（第 1 位完成者為 1，依此類推）
      player.elapsedMs = Math.max(0, now - gameStartTime); // 用伺服器時間計算從開局到完成的耗時（毫秒）
    }

    // 只要進度或完成狀態有變化，就廣播最新排行榜 rank
    if (
      player.correctCount !== prevCorrect || // 答對題數有變
      player.firstTryCorrectCount !== prevFirstTry || // 第一次答對題數有變
      player.completed !== wasCompleted // 完成狀態有變
    ) {
      broadcastRank(); // 廣播 rank 事件給所有玩家
    }
  });

  // 4. 處理老師重置事件：reset（需附上密碼 TEACHER_KEY）
  socket.on("reset", (payload = {}) => { // 監聽客戶端送來的 reset 事件
    const data = typeof payload === "object" && payload !== null ? payload : {}; // 確保 payload 為物件
    const providedKey = typeof data.key === "string" ? data.key : ""; // 讀取傳入的密碼欄位 key

    if (!TEACHER_KEY || providedKey !== TEACHER_KEY) { // 驗證密碼是否與環境變數 TEACHER_KEY 完全相符
      socket.emit("resetResult", { // 密碼錯誤時僅回覆該連線操作失敗
        ok: false, // 執行失敗
        message: "教師密碼錯誤，無法重置遊戲。", // 錯誤提示訊息
      });
      return; // 中止重置流程
    }

    // 密碼驗證通過：重置伺服器時間起點與所有玩家的答題/完成紀錄，清空排行榜狀態
    gameStartTime = Date.now(); // 以目前伺服器時間作為新一局的開始時間
    for (const p of players.values()) { // 重置所有線上玩家的本局成績
      p.correctCount = 0; // 答對題數歸零
      p.firstTryCorrectCount = 0; // 第一次就答對題數歸零
      p.completed = false; // 完成狀態重設為未完成
      p.finishOrder = null; // 清除完成順序
      p.elapsedMs = null; // 清除完成用時
    }

    socket.emit("resetResult", { // 回覆發送 reset 的老師端重置成功
      ok: true, // 執行成功
      message: "已重置並開啟新一局。", // 成功提示訊息
      gameStartTime, // 新一局開始時間
    });

    io.emit("gameReset", { // 通知所有線上玩家遊戲已重新開始
      gameStartTime, // 新一局伺服器開始時間
    });

    broadcastRank(); // 排行榜已清空重算，廣播最新 rank 給大家
  });

  // 5. 處理玩家斷線事件
  socket.on("disconnect", () => { // 當玩家關閉網頁或斷線時觸發
    console.log(`[離線] 玩家已離開: ${socket.id}`); // 在主控台印出離線紀錄
    players.delete(socket.id); // 從記憶體 Map 移除該玩家
    broadcastRank(); // 玩家離開可能影響排行榜，廣播最新 rank
  });
});

// 每 0.1 秒（100ms）將所有玩家的位置廣播給所有連線玩家
setInterval(() => { // 設定定時器每 100 毫秒執行一次
  const positions = []; // 建立本次要廣播的玩家位置陣列
  for (const p of players.values()) { // 走訪記憶體中所有玩家
    positions.push({ // 收集每位玩家的最新位置與外觀資訊
      id: p.id, // 玩家 ID
      nickname: p.nickname, // 玩家暱稱
      characterId: p.characterId, // 角色編號
      x: p.x, // X 座標
      z: p.z, // Z 座標
      facing: p.facing, // 面向角度
    });
  }
  io.emit("positions", { // 向所有客戶端廣播 positions 事件
    players: positions, // 所有玩家位置清單
    serverTime: Date.now(), // 伺服器目前時間戳記
  });
}, BROADCAST_INTERVAL_MS); // 每 100 毫秒（0.1 秒）執行一次

// 啟動 HTTP + Socket.IO 伺服器並監聽指定埠號
server.listen(PORT, () => { // 開始監聽 PORT
  console.log(`多人遊戲伺服器已啟動：http://localhost:${PORT}`); // 印出啟動網址
  if (!process.env.TEACHER_KEY) { // 若未設定環境變數 TEACHER_KEY 則提醒
    console.warn("警告：未設定環境變數 TEACHER_KEY，目前使用預設密碼，部署前請務必設定！");
  }
});