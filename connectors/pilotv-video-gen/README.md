# PilotV 视频生成连接器

通过 SSH 调用 leo-mac 上的 AI 模型服务，生成图片、视频、语音和音乐。

## 功能

- **图片生成**：使用 Z-Image-Turbo 生成关键帧图片
- **视频生成**：使用 LTX-2.5 MLX 生成 A2V 视频（音频驱动视频）
- **语音合成**：使用 MOSS-TTS 生成语音
- **音乐生成**：使用 ACE-Step 生成背景音乐

## 安装

1. 安装依赖：

```bash
cd connectors/pilotv-video-gen
npm install
```

2. 配置 MCP 服务器：

在 `.workbuddy/mcp.json` 中添加：

```json
{
  "mcpServers": {
    "pilotv-video-gen": {
      "command": "node",
      "args": [
        "C:\\Users\\music\\projects\\pilotv\\connectors\\pilotv-video-gen\\server\\mcp-stdio.mjs"
      ],
      "env": {
        "LEO_MAC_HOST": "100.117.103.34",
        "LEO_MAC_USER": "leo",
        "LEO_MAC_SSH_KEY": "~/.ssh/id_ed25519_leomac",
        "NODE_NO_WARNINGS": "1"
      }
    }
  }
}
```

## 使用方法

### 生成关键帧图片

```javascript
{
  "tool": "generate_keyframes",
  "arguments": {
    "jobs": [
      {
        "id": "ep1_kf01",
        "prompt": "a 28-year-old Chinese woman in a modern bathroom"
      }
    ],
    "width": 576,
    "height": 1024,
    "steps": 8
  }
}
```

### 生成 TTS 语音

```javascript
{
  "tool": "generate_tts",
  "arguments": {
    "jobs": [
      {
        "id": "e1-01",
        "text": "硬水洗澡有什么不好？",
        "role": "XIA"
      }
    ]
  }
}
```

### 生成 BGM

```javascript
{
  "tool": "generate_bgm",
  "arguments": {
    "jobs": [
      {
        "name": "bgm_ep1",
        "prompt": "acoustic guitar, light percussion, cozy home vlog background music",
        "duration": 60,
        "seed": 101
      }
    ]
  }
}
```

### 生成 A2V 视频

```javascript
{
  "tool": "generate_a2v",
  "arguments": {
    "jobs": [
      {
        "id": "e1-01",
        "prompt": "a woman in a bathroom, medium shot",
        "audio": "tts/wav/e1-01.wav",
        "image": "shots/keyframes/ep1_kf01.png",
        "frames": 120,
        "seed": 42
      }
    ],
    "width": 576,
    "height": 1024,
    "frameRate": 24
  }
}
```

### 复制结果到本地

```javascript
{
  "tool": "copy_results",
  "arguments": {
    "source": "shots/keyframes",
    "destination": "~/Videos/hardwater-softwater/shots/"
  }
}
```

## 配置

环境变量：

- `LEO_MAC_HOST`：leo-mac 的 IP 地址（默认：100.117.103.34）
- `LEO_MAC_USER`：SSH 用户名（默认：leo）
- `LEO_MAC_SSH_KEY`：SSH 私钥路径（默认：~/.ssh/id_ed25519_leomac）

## 依赖

- Node.js 18+
- SSH 访问 leo-mac 的权限
- leo-mac 上运行的模型服务：
  - Z-Image-Turbo（图片生成）
  - LTX-2.5 MLX（视频生成）
  - MOSS-TTS（语音合成，端口 9901）
  - ACE-Step（音乐生成，端口 9902）

## 注意事项

- 所有模型调用通过 SSH 在 leo-mac 上执行
- 生成结果需要手动复制到本地
- 大量生成任务建议在 leo-mac 上后台运行
- 确保 leo-mac 在线且模型服务已启动

## 许可

MIT