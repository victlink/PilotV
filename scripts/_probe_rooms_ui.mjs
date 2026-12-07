// 用真实浏览器验证房间页面的语音 UI 与链路。
//
// 检查项：
//   1. 页面加载无 JS 报错
//   2. 新建一个 rollcall 房间，加一个带 TTS 配置的成员
//   3. 成员列表显示 host badge 与 TTS 引擎/音色
//   4. 录音按钮存在且可点（无头浏览器用假麦克风设备）
//   5. 发一条消息，转录区出现它
//   6. 触发一次 TTS 合成并把音频 URL 塞进消息，确认播放器出现
//
// 跑法：node scripts/_probe_rooms_ui.mjs [base_url]   默认 http://127.0.0.1:8883
import { chromium } from "playwright";

const BASE = process.argv[2] || "http://127.0.0.1:8883";

const errors = [];

async function main() {
  const browser = await chromium.launch({
    executablePath:
      "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
    headless: true,
    args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream"],
  });
  const page = await browser.newPage();
  page.on("console", (m) => {
    if (m.type() === "error") errors.push(m.text());
  });
  page.on("pageerror", (e) => errors.push("pageerror: " + e.message));

  await page.goto(`${BASE}/artifacts/rooms`, { waitUntil: "networkidle" });
  console.log("1. 页面加载，标题:", await page.title());

  // 2. 建房间
  await page.fill('#create input[name="name"]', "UI 自检房间");
  await page.selectOption('#create select[name="respond_policy"]', "rollcall");
  await page.click('#create button[type=submit]');
  await page.waitForSelector("#room-detail:not([hidden])", { timeout: 15000 });
  const rid = await page.textContent("#room-id");
  console.log("2. 房间已建:", rid.trim());

  // 3. 加成员（host + worker 带 TTS）
  await page.fill('#member input[name="display_name"]', "小明");
  await page.selectOption('#member select[name="role"]', "host");
  await page.fill('#member input[name="session_key"]', "sk-host-ui");
  await page.click('#member button[type=submit]');
  await page.waitForTimeout(600);

  // 等引擎下拉被填上
  await page.waitForFunction(
    () => document.querySelectorAll("#tts-engine option").length > 1,
    { timeout: 15000 },
  );
  const engineOpts = await page.$$eval("#tts-engine option", (os) =>
    os.map((o) => o.textContent.trim()).filter(Boolean),
  );
  console.log("3. TTS 引擎下拉:", engineOpts.slice(0, 3));

  await page.selectOption('#member select[name="role"]', "worker");
  await page.fill('#member input[name="display_name"]', "阿工程");
  await page.fill('#member input[name="session_key"]', "sk-w-ui");
  await page.selectOption('#member select[name="tts_engine"]', "edge-tts");
  await page.waitForTimeout(300);
  const voiceCount = await page.$$eval("#tts-voice option", (os) => os.length);
  console.log("4. edge-tts 音色数:", voiceCount);
  await page.selectOption('#member select[name="tts_voice"]', "zh-CN-YunxiNeural");
  await page.click('#member button[type=submit]');
  await page.waitForTimeout(800);

  // 5. 成员列表检查
  const memberText = await page.textContent("#members");
  console.log("5. 成员区文本:", memberText.replace(/\s+/g, " ").trim().slice(0, 160));
  const hostBadge = await page.$("#members .badge-host");
  console.log("   host badge 存在:", !!hostBadge);

  // 6. 录音相关元素
  const recordVisible = await page.isVisible("#record");
  const autoplayVisible = await page.isVisible("#autoplay");
  console.log("6. 录音按钮可见:", recordVisible, "| 自动播放开关可见:", autoplayVisible);
  const recordLabel = await page.textContent("#record");
  console.log("   录音按钮文案:", recordLabel.trim());

  // 7. 发一条消息
  await page.fill('#send textarea[name="text"]', "@阿工程 你说说看");
  await page.click('#send button[type=submit]');
  await page.waitForTimeout(1200);
  const msgCount = await page.$$eval("#messages .message", (n) => n.length);
  console.log("7. 转录条数:", msgCount);
  const firstMsg = await page.textContent("#messages .message .body");
  console.log("   首条内容:", (firstMsg || "").trim().slice(0, 60));

  // 8. 触发 TTS 合成，把音频塞进一条消息，确认播放器出现
  const audioUrl = await page.evaluate(async (roomId) => {
    const r = await fetch("/api/artifacts/voice/synthesize", {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        text: "我是阿工程，我建议采用方案 A。",
        room_id: roomId,
      }),
    });
    return r.ok ? (await r.json()).url : null;
  }, rid.trim());
  console.log("8. TTS 合成 URL:", audioUrl);

  if (audioUrl) {
    await page.evaluate(async ({ roomId, url }) => {
      const r = await fetch(`/api/artifacts/rooms/${encodeURIComponent(roomId)}/messages`, {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          text: "我是阿工程，我建议采用方案 A。",
          kind: "voice",
          source: "agent",
          audio_path: url,
          audio_engine: "edge-tts",
          audio_voice: "zh-CN-YunxiNeural",
        }),
      });
      return r.ok;
    }, { roomId: rid.trim(), url: audioUrl });
    await page.waitForTimeout(1200);
    const audioEls = await page.$$eval("#messages audio", (n) => n.length);
    console.log("9. 转录区音频播放器数:", audioEls);
    const src = await page.getAttribute("#messages audio", "src");
    console.log("   播放器 src:", src);
  }

  await browser.close();

  console.log("\n--- JS 错误 ---");
  if (errors.length === 0) console.log("(无)");
  else errors.slice(0, 10).forEach((e) => console.log(" ", e));
  console.log("\nUI 自检", errors.length === 0 ? "PASS" : "有错误");
}

main().catch((e) => {
  console.error("FAILED:", e.message);
  process.exit(1);
});