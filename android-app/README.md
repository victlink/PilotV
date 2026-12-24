# PilotV 安卓客户端（手机 / 平板）

扫码连接装在 Linux / Windows / macOS 上的 PilotV 宿主，然后在手机上收发会话、处理授权、
看成果，并在「任务完成 / 等你授权」时收到通知。

> **当前交付（v0.6.2）**：`versionCode=19`。WebView 直连宿主官方 UI，去掉右上角悬浮菜单（刷新 / 桌面视图 / 扫码），
> 界面与浏览器打开的 Web 端完全一致；Logo 右侧设备选择「增加设备」弹窗内新增「扫码添加」，
> App 内通过 JS 桥 `window.PilotVApp.startScan()` 调起原生扫码配对（成功自动切到新宿主）。
>
> **历史交付（v0.6.1）**：`versionCode=18`，连接后沉浸式全屏，隐藏安卓系统状态栏。
>
> **历史交付（v0.5.0）**：`versionCode=14`，默认进入**完整 Web 模式**——内嵌 WebView 直连宿主
> 权威 Web UI，覆盖语音房间舞台与 OBS 输出、成果标注、聊天附件上传、全部设置页等与浏览器完全一致的功能；
> 原生壳保留扫码配对、证书钉扎、多宿主切换、前台服务通知，导航里仍可切到原生「轻量模式」。
> 「设置 → 应用更新」（以及 Web 模式顶栏「更新」）可检查宿主提供的最新 APK，一键下载校验并拉起系统安装器。
> 宿主网关统一从 `/download/pilotv-android-latest.apk` 与 `/api/android/update/download` 发送这份包，
> 版本信息见 `downloads/android-version.json`，避免再次出现「文件名叫 latest、实际是旧包」。
>
> **历史交付（v0.4.0）**：`versionCode=13`，首次引入完整 Web 模式。
>
> **历史交付（v0.3.0）**：`dist/PilotV-0.3.0.apk`（`versionCode=12`），在聊天里选模型、
> 进语音房间（成员/发言顺序/文字/TTS 播放/话筒识别）、按类型/状态/agent 筛成果、
> 在设置里直接读写 Web 端设置接口。与 0.2.0 同一张测试签名证书，可覆盖安装。
>
> **历史单文件交付（v0.1.5）**：`PilotV-0.1.5.apk`（2.49 MB，`versionCode=6`，
> v2+v3 签名，R8 混淆，universal 单 APK 无分包）。宿主网关直接从
> `/download/pilotv-android-latest.apk` 发这个包，手机装完即可升级覆盖 0.1.4（同签名）。
>
> **0.1.3 修的是「相机能看到二维码，但没有任何反应」**（0.1.1/0.1.2 的严重 bug）；
> **0.1.4 修的是「扫码响一声后提示找不到服务器证书」**：`begin()` 原本只探测二维码里的
> 主入口（多半是 Tailscale 域名），手机没装 Tailscale / 不在那个网络时必然探不到，直接报
> 错且不回退。现在和真正配对用的 `performPair()` 一致——遍历全部候选入口，用第一个能连上的。
> **0.1.5 修的是「二维码里带了明文局域网入口却被客户端无视」**：`CertificateProbe.probe` 对
> `http://` 入口直接抛异常，导致 `selectReachableEntry` / `performPair` 把明文候选静默丢弃；
> 同一 Wi-Fi 下明明能直连网关 5187，扫码却报「读不到服务器证书」。现在对 http 入口做连通性探测，
> 连得上就按明文处理（不钉指纹）。同时服务端 `collectAlternates` 现在会把 Caddy 已在 `*:5186`
> 终结 TLS 的局域网 HTTPS 入口写进二维码，手机同 Wi-Fi 下无需 Tailscale 即可回退连接。
> 旧代码在解码前按 `ImageInfo.rotationDegrees` 旋转灰度图，用的是
> `LuminanceSource.rotateCounterClockwise()`；而 `PlanarYUVLuminanceSource` 没有实现它，
> 继承下来就是抛 `UnsupportedOperationException`。竖持手机时 rotationDegrees 恒为 90°，
> 于是**每一帧都在旋转这一步抛异常**，被外层的 `catch (Throwable) → null` 吞掉，
> 表现就是预览正常、没有提示音、不跳转。0.1.2 的 dex 里确实带着这个调用
> （`grep -a rotateCounterClockwise classes.dex` 命中）。
>
> 现在的做法：
> 1. 自己把 Y 平面打包成紧凑灰度图（`packGray`，处理 rowStride/pixelStride 填充），
>    不再把带填充的 buffer 直接交给 ZXing；
> 2. 先按原方向解码（ZXing 的 QR 定位与方向无关），失败再按上报角度**按字节旋转**重试
>    （`rotateGray`，只支持 90 的整数倍）；
> 3. 分析分辨率从默认 640×480 抬到 1280×720 —— 配对串带地址+6 位码+32 位密钥，
>    实测二维码是 53×53 模块（v9），480p 下模块只有两三个像素；
> 4. 扫到码给提示音 + 震动（新增 `VIBRATE` 权限）；识别到的不是配对码时只提示一次，
>    1.2 秒后自动恢复扫码，不用退出重进。
>
> 验证方式不是在真机上「试一下」，而是把宿主同款生成器产出的真实二维码（v9、53×53、
> 完整配对串）当测试资源，在 JVM 单测里跑「打包 → 旋转 → 解码」：
> `QrGrayTest` 8 条（逐格钉住行列下标）+ `QrDecodeTest` 3 条（原图、四个方向、带行填充）。
> 全量 `:app:testDebugUnitTest` 23 条通过。
>
> 早期 `dist/pilotv-0.1.0-*` 是早期多文件构建产物，仅作对照，不要再拿来分发。

## 先看什么

| 想看的东西 | 打开 |
|---|---|
| **界面长什么样、怎么点** | `prototype/pilotv-android-prototype.html`（双击即可，手机/平板可切换） |
| **调研：双平台一键安装与自动更新** | `docs/01-调研-双平台安装与自动更新.md` |
| **客户端架构与协议** | `docs/02-客户端架构与协议.md` |
| **安卓工程** | `android/`（Kotlin + Compose，Android Studio 直接打开） |
| **装到手机上** | `downloads/PilotV-0.5.0.apk`（混淆后 2.5 MB，测试签名，**当前版本**）· 或让手机直接下载 `/download/pilotv-android-latest.apk`，也可以在 App「设置 → 应用更新」里一键升级 |
| 只想扫一眼截图 | `prototype/preview-home.png` · `preview-chat.png` · `preview-tablet.png` |

> 已归档到 NAS：`/vol4/1000/00/产物/PilotV/PilotV_安卓客户端_v0.1.0_20261109/`
> （51 个文件 / 26 MB；两端 sha256 已逐文件核对，清单见同级 `_归档清单_20261109.txt`）。

## 三块交付

### 1) 宿主端：扫码配对（已进 pilotv 仓库）

原来只能「在浏览器里输账号密码」，手机没法参与。现在多了一条一次性配对通道：

```bash
# 起服务后，桌面浏览器打开
https://<宿主地址>:5186/pair
```

页面上有二维码 + 6 位码 + 连接串，5 分钟有效、只能兑一次。接口：

| 端点 | 鉴权 | 说明 |
|---|---|---|
| `POST /api/pilotv/pair/new` | 需登录 | 生成配对码；`origin` 必须与本请求主机一致 |
| `GET  /api/pilotv/pair/render.svg?d=…` | 需登录 | 服务端渲染二维码 SVG（不外发秘密） |
| `GET  /api/pilotv/pair/status?code=…` | 需登录 | 页面轮询「是否已被扫走」 |
| `POST /api/pilotv/pair/redeem` | 凭 secret | 兑换 7 天 JWT + `deviceOrigin`；一次有效、试错 5 次 |
| `GET  /api/pilotv/pair/devices` | 需登录 | 已配对设备台账 |
| `DELETE /api/pilotv/pair/devices/:id` | 需登录 | 从台账移除 |

多设备部署时有个坑：网关靠 Cookie 决定转发到哪台设备，而手机没有 Cookie，会被转到默认设备
（现象是「扫完 401」）。所以 `/pair` 由网关渲染时会把当前设备源注入页面，随配对一起下发；
客户端之后每个 HTTP 请求带 `X-PilotV-Device`、WS 带 `?d=`，网关据此精确路由。

新增文件：`ui/server/pairStore.mjs`、`ui/server/routes/pilotv-pair.js`、
`ui/server/vendor/qrcode.mjs`（MIT，零外部请求）、`service/pairPage.mjs`（网关 `/pair` 页面）。

> **吊销的边界**：移除设备只清台账，不能让已经发出去的 JWT 立刻失效（JWT 无状态）。
> 真要全量失效，换 `JWT_SECRET` 并重启 —— 这条写在这里，是因为它容易被误解成「点了移除就安全了」。

### 2) 安卓客户端

- **扫码配对**：CameraX + ZXing 本机解码，不依赖 Google Play 服务；含粘贴/手输兜底。
- **证书先核对再连**：首次连接把服务器证书 SHA-256 给用户看，确认后钉住；之后变了就断开。
- **会话**：项目与会话列表、流式回复、工具调用行、停止回合；聊天页可选模型（与 Web 端同一份 `/api/models` 目录，选择随 WS 的 `modelSelection` 下发）。
- **语音房间**：房间/成员列表、下一位/跳过/打断/清屏、文字转录；自动排队播放 agent 的 TTS，话筒录音上传后走 `/api/artifacts/voice/transcribe` 回填输入框。
- **成果筛选**：类型/状态/agent 三个维度都走 8799 服务端参数，不在手机上做二次过滤。
- **Web 设置**：权限、通用工作区、通知偏好、模型配置、API Keys、凭据、模型目录、记忆、用量、网关状态、更新信息，均以 JSON 形式读取/保存（敏感值不缓存）。
- **授权**：低/中风险页内批准；高风险改走会话内原生授权（服务端本来就不允许 HTTP 放行）。
- **成果**：缩略图网格 + 状态 + 版本时间（标注留在桌面端）。
- **通知**：前台服务维持 WS，`turn_completed` / `permission_request` 弹通知，
  授权通知带「允许 / 拒绝」按钮。
- **平板**：`>= 720dp` 自动切侧边栏 + 列表/详情双栏。
- **深链**：`pilotv://pair?v=1&h=…&c=…&s=…` 从浏览器/分享面板点开，自动预填并进入配对。

### 3) 可交互原型

`prototype/pilotv-android-prototype.html`：单文件、零依赖，手机/平板两种外壳，
可点会话进聊天、发消息看流式回复、处理授权、切宿主，任务完成时会弹通知提示。
用来先对齐交互，不代表实现完成度。

## 构建（本机已实际编译通过）

本机原来没有 JDK / Android SDK / Gradle，所以补齐了工具链并**真的把包编出来了**：
JDK 17.0.2、Gradle 8.9、AGP 8.7.3、Kotlin 2.0.21、compileSdk 35、minSdk 26。

```bash
cd android
# 只需 JDK 17；Gradle 由 wrapper 自己拉。SDK 路径写进 local.properties（注意用正斜杠）
echo 'sdk.dir=/path/to/android-sdk' > local.properties
./gradlew :app:assembleDebug      # → app/build/outputs/apk/debug/
./gradlew :app:assembleRelease    # → 未签名，用你自己的 keystore
./gradlew :app:testDebugUnitTest  # → 12 条用例
```

wrapper 默认指向腾讯镜像（`mirrors.cloud.tencent.com`）：官方地址走 GitHub release assets，
国内实测 30~40 KB/s，136 MB 要一个多小时；镜像约 1.4 MB/s。不在国内就把
`gradle/wrapper/gradle-wrapper.properties` 里那两行注释对调。

**产物**

| 文件 | 大小 | sha256（前 16 位） |
|---|---|---|
| `PilotV-0.1.5.apk` | 2.49 MB | `b5b740331509fcb7` |
| `dist/pilotv-0.1.4-release-testsign.apk` | 2.49 MB | `cae1453bfc00f0dd` |
| `dist/pilotv-0.1.0-debug.apk` | 20.5 MB | `6da0b2babeaf81af` |
| `dist/pilotv-0.1.0-release-unsigned.apk` | 2.44 MB | `65b00659726a8ed7` |
| `dist/pilotv-0.1.0-release-testsign.apk` | 2.44 MB | `9bb4d19bd2b8e6fc` |

装到手机：`adb install -r PilotV-0.1.5.apk`，或在手机浏览器打开
`https://<宿主入口>/download/pilotv-android-latest.apk` 直接下（宿主网关发的就是这个包）。
0.1.5 与 0.1.4 同一张签名证书，可以直接覆盖升级，不用先卸载。
（debug 包名是 `com.pilotv.app.debug`，可与正式包共存。）

> **`release-testsign` 只能用来自测**：签名用的是随包附带的临时 keystore
> （`dist/pilotv-testsign.jks`，口令 `pilotv123456`）。正式分发必须换成你自己的 keystore，
> 否则下次换签名就得先卸载、且无法覆盖升级。

**踩过的坑**：`local.properties` 里写 Windows 反斜杠路径会炸在
`Could not determine the dependencies of task ':app:compileDebugJavaWithJavac'` ——
Java properties 把 `\U`、`\:` 当转义符吃掉了。写正斜杠（`C:/Users/.../android-sdk`）即可。

首次上机建议按这个顺序验收：

- [ ] 桌面 `/pair` 出二维码 → 手机扫到 → 连上
      - 局域网自签入口：应弹出指纹供核对
      - 公网入口（`https://pilotv.victlink.com`）：**不弹指纹**，由系统 CA 验证（证书会轮换，核对没有意义）
- [ ] 同一张码的手机端「备用入口」应同时包含局域网与公网两条
- [ ] 手机切到移动数据（离开 Wi-Fi）→ 几十秒内自动换到公网入口并恢复，不需要重扫码
- [ ] 会话列表能出来；发一句话能看到流式文本
- [ ] 桌面上触发一次工具授权 → 手机收到通知 → 低风险页内批准生效
- [ ] 高风险请求：界面按钮应是「在会话内确认」，且能生效
- [ ] 任务跑完 → 通知栏出现「任务已完成」
- [ ] 锁屏 30 分钟后回来：连接自动恢复（而不是静默假死）

## 不依赖 Tailscale 的连接方式

`/pair` 页面上的二维码里不只有一个地址。宿主端会把**当前入口**作为主地址，
再按配置补上**公网隧道**（`PILOTV_PUBLIC_ORIGINS`）和**局域网地址**（`PILOTV_LAN_PORT`），
最多两个备用，一起写进 `pilotv://pair?...&a=<alt1>|<alt2>`。

客户端按「主 → 备」顺序探测（`performPair`），第一个握得上手的就作为主入口，
其余存进 `Host.endpoints`。之后如果当前入口连不上（连败 3 次），
会带着各自的证书策略切换到下一个候选 —— 典型场景是**出门从 Wi-Fi 切到 4G**。

两种入口的证书策略必须分开，这是踩过的坑：

| 入口 | 证书 | 策略 |
|---|---|---|
| 公网域名 | 公共 CA（Cloudflare / Let's Encrypt） | 系统信任 + 校验主机名，**不钉叶子指纹** |
| 局域网 | 自签 | 首次信任 + 钉住 SHA-256 |

早期版本对两类入口一律钉叶子指纹。走公网隧道时，Cloudflare 的边缘证书几天就轮换，
结果是「昨天能用今天全 401」，用户只会当成网络故障。反过来，公共 CA 校验通过后
若不再校验主机名，任何持有合法证书的站点都能冒充你的域名 —— 两个方向都得堵。

服务器端怎么配见宿主仓库的 `docs/MOBILE-PAIRING.md`。

## 已验证 / 未验证

**安卓端（本机真跑过）**

- `:app:assembleDebug` **BUILD SUCCESSFUL**，产出 20.5 MB 可安装 APK。
- `:app:assembleRelease` **BUILD SUCCESSFUL**，R8 混淆 + 资源压缩到 2.44 MB —— 这一步是真检验：
  混淆规则漏了 `kotlinx.serialization` / OkHttp 的话会在这里暴露。
- `:app:testDebugUnitTest`：**12 条全通过** —— 配对串解析 8 条（含「分享文本里夹 URI」、
  手输三行、非法输入、`a` 参数多入口、主地址重复要去重、老服务端不带 `a` 仍可用）
  + 本机记录 4 条（升级后旧 JSON 仍可读、未知字段不炸、高风险必须回源会话）。
- `aapt2 dump badging`：包名 `com.pilotv.app`、v0.1.0、minSdk 26 / targetSdk 35；
  权限仅 INTERNET / ACCESS_NETWORK_STATE / CAMERA / POST_NOTIFICATIONS / 前台服务 / WAKE_LOCK。
- 相机已显式标 `required="false"`：不这么做，`CAMERA` 权限会让系统推断「必须有摄像头」，
  没摄像头的平板直接装不上（只能靠粘贴/手输配对）。
- `apksigner verify` 通过：release 包签名为 `CN=PilotV Test Sign`，SHA-256
  `d02fa6a679b24bc8b48186747065cac880b101c4e4c883373dfdb056944aeae2`。

**宿主端（本机跑过）**

- `pilotv-pair.test.js`（19 条：状态机 + 备用入口收集与 URI 生成）
  + `pilotv-pair.routes.test.js`（9 条真起 HTTP 全链路，含"公网入口随兑换下发"），
  共 **28 条**通过。
- 网关回归 `node --test service/pilotv_gateway.test.mjs`：55 条通过（新增 `/pair` 没碰坏转发）。
- **公网入口实测**：`https://pilotv.victlink.com/pair` 从本机直连 Cloudflare 边缘
  （`104.21.38.42`）返回 200；未登录调 `POST /api/pilotv/pair/new` 正确返回 401；
  WebSocket 升级请求返回 401 而非 5xx —— 说明 Upgrade 头穿过了隧道、同源校验也过了。
- 二维码用独立解码器 `jsQR` 反解，回读串与写入完全一致（45×45，v7-M）。

**仍未验证（需要真机/真宿主）**

- 真机扫码：编码正确性已验证，但相机对焦、屏幕反光、暗光这些实机因素没测。
- 端到端配对：需要一台跑着 pilotv 的机器 + 已登录的浏览器会话。
- 国内 ROM 的后台存活：`START_STICKY` + 前台服务是标准做法，但 MIUI/EMUI 的省电策略
  差异很大，锁屏 30 分钟的自动重连要实测。
- 平板双栏只在原型里看过，没在真平板跑过。

## 目录

```
PilotV-Android/
├─ prototype/pilotv-android-prototype.html   可交互原型（先看这个）
├─ docs/01-调研-双平台安装与自动更新.md
├─ docs/02-客户端架构与协议.md
├─ dist/                                     已编译 APK（debug / unsigned / testsign）
└─ android/                                  Android Studio 直接打开
   ├─ .gitignore  settings.gradle.kts  build.gradle.kts  gradle.properties
   ├─ app/src/main/java/com/pilotv/app/
   │  ├─ MainActivity.kt  PilotVApp.kt
   │  ├─ data/  Models PairUri Trust Net EventSocket PilotVRepository HostStore
   │  ├─ service/ EventService Notifier NotificationActionReceiver
   │  └─ ui/    Theme Components HomeScreen ChatScreen ApprovalsScreen ArtifactsScreen SettingsScreen PairScreen QrScanner
   └─ app/src/test/java/com/pilotv/app/data/  PairUriTest  HostBookTest
```
