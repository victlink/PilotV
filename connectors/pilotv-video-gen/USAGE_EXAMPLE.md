# PilotV 视频生成连接器 - 使用示例

## 快速开始

### 1. 生成一集完整的视频

以下是一个完整的示例，展示如何使用MCP工具生成一集视频：

```javascript
// 步骤 1: 生成关键帧
const keyframesResult = await callTool('generate_keyframes', {
  jobs: [
    {
      id: 'ep1_s1',
      prompt: '年轻女性站在厨房水槽前，看着水壶里的水垢，表情困惑。现代厨房，自然光，写实风格'
    },
    {
      id: 'ep1_s2',
      prompt: '中年男性专家在厨房讲解，背景有净水器和各种水质检测工具。专业但亲切的氛围'
    },
    {
      id: 'ep1_s3',
      prompt: '对比画面：左边是硬水（水垢覆盖的水壶），右边是软水（清澈的水）。简洁的信息图风格'
    }
  ],
  width: 576,
  height: 1024,
  steps: 8
});

// 步骤 2: 生成TTS语音
const ttsResult = await callTool('generate_tts', {
  jobs: [
    {
      id: 'ep1_s1_xia',
      text: '这水怎么这么硬啊？烧水壶里面全是白色的垢。',
      role: 'XIA'
    },
    {
      id: 'ep1_s2_zhou',
      text: '这是因为水里含有大量的钙和镁离子。硬水虽然可以饮用，但会带来一些问题。',
      role: 'ZHOU'
    },
    {
      id: 'ep1_s3_xia',
      text: '那软水是不是就更好呢？',
      role: 'XIA'
    }
  ]
});

// 步骤 3: 生成BGM
const bgmResult = await callTool('generate_bgm', {
  jobs: [
    {
      name: 'bgm_ep1',
      prompt: '轻快的日常背景音乐，适合科普讲解，温馨家居氛围',
      duration: 90,
      seed: 101
    }
  ]
});

// 步骤 4: 生成A2V视频
const a2vResult = await callTool('generate_a2v', {
  jobs: [
    {
      id: 'ep1_s1',
      prompt: '年轻女性在厨房看着水壶，表情从困惑转为思考',
      audio: '/Users/leo/WorkBuddy/2026-12-14-07-05-30/hardwater/tts/wav/ep1_s1_xia.wav',
      image: '/Users/leo/WorkBuddy/2026-12-14-07-05-30/hardwater/shots/keyframes/ep1_s1.png',
      frames: 120,
      seed: 42
    },
    {
      id: 'ep1_s2',
      prompt: '中年男性专家在讲解，手势自然，表情专业',
      audio: '/Users/leo/WorkBuddy/2026-12-14-07-05-30/hardwater/tts/wav/ep1_s2_zhou.wav',
      image: '/Users/leo/WorkBuddy/2026-12-14-07-05-30/hardwater/shots/keyframes/ep1_s2.png',
      frames: 150,
      seed: 43
    }
  ],
  width: 576,
  height: 1024,
  frameRate: 24
});

// 步骤 5: 复制结果到本地
const copyResult = await callTool('copy_results', {
  source: 'redo/video',
  destination: 'C:/Users/music/Videos/hardwater-softwater/redo/video'
});
```

### 2. 批量生成多集视频

```javascript
// 为4集视频批量生成关键帧
const allKeyframes = [];

for (let ep = 1; ep <= 4; ep++) {
  for (let scene = 1; scene <= 6; scene++) {
    allKeyframes.push({
      id: `ep${ep}_s${scene}`,
      prompt: `第${ep}集场景${scene}的描述...`
    });
  }
}

const result = await callTool('generate_keyframes', {
  jobs: allKeyframes,
  width: 576,
  height: 1024,
  steps: 8
});
```

### 3. 使用不同的角色和语气

```javascript
// 小夏（XIA）- 年轻女性，自然口语化
await callTool('generate_tts', {
  jobs: [{
    id: 'xia_dialogue',
    text: '哇，原来软水有这么多好处啊！',
    role: 'XIA'
  }]
});

// 老周（ZHOU）- 中年男性，沉稳接地气
await callTool('generate_tts', {
  jobs: [{
    id: 'zhou_explanation',
    text: '软水经过处理后，钙镁离子含量降低，可以减少水垢的形成。',
    role: 'ZHOU'
  }]
});
```

### 4. 自定义视频参数

```javascript
// 生成不同分辨率的视频
await callTool('generate_a2v', {
  jobs: [{
    id: 'custom_video',
    prompt: '自定义视频描述',
    audio: '/path/to/audio.wav',
    image: '/path/to/image.png',
    frames: 180  // 7.5秒 @ 24fps
  }],
  width: 1080,    // 高清
  height: 1920,
  frameRate: 30   // 30fps
});
```

## 最佳实践

### 提示词编写

1. **关键帧提示词**:
   - 包含角色外观描述
   - 描述场景和背景
   - 指定风格和氛围
   - 示例: "年轻女性，25岁左右，长发，穿休闲装，站在现代厨房中，自然光，写实风格"

2. **A2V视频提示词**:
   - 描述动作和表情变化
   - 保持与关键帧的一致性
   - 示例: "年轻女性看着水壶，表情从困惑转为思考，微微点头"

3. **BGM提示词**:
   - 描述音乐风格和情感
   - 指定时长
   - 示例: "轻快的日常背景音乐，温馨家居氛围，适合科普讲解"

### 角色一致性

为了保持角色一致性，建议在每个提示词中都包含角色的关键特征：

```javascript
const XIA_DESCRIPTION = "年轻女性，25岁左右，长发，穿休闲装";
const ZHOU_DESCRIPTION = "中年男性，45岁左右，戴眼镜，穿商务休闲装";

// 在关键帧提示词中使用
{
  id: 'ep1_s1',
  prompt: `${XIA_DESCRIPTION}站在厨房水槽前，看着水壶里的水垢，表情困惑`
}
```

### 错误处理

```javascript
try {
  const result = await callTool('generate_keyframes', {
    jobs: [/* ... */]
  });

  if (result.isError) {
    console.error('生成失败:', result.content[0].text);
    // 重试或记录错误
  } else {
    console.log('生成成功:', result.content[0].text);
  }
} catch (error) {
  console.error('调用异常:', error.message);
}
```

## 故障排查

### SSH连接失败

```bash
# 检查SSH密钥
ls -la ~/.ssh/id_ed25519_leomac

# 测试SSH连接
ssh -i ~/.ssh/id_ed25519_leomac leo@100.117.103.34 "echo OK"

# 检查Tailscale状态
tailscale status
```

### 服务未响应

```bash
# 检查TTS服务
curl http://100.117.103.34:9901/health

# 检查BGM服务
curl http://100.117.103.34:9902/health

# 重启服务（在leo-mac上）
ssh -i ~/.ssh/id_ed25519_leomac leo@100.117.103.34
cd ~/ai-services/moss-tts
source .venv/bin/activate
python tts_server.py
```

### 磁盘空间不足

```bash
# 检查leo-mac磁盘空间
ssh -i ~/.ssh/id_ed25519_leomac leo@100.117.103.34 "df -h"

# 清理旧文件
ssh -i ~/.ssh/id_ed25519_leomac leo@100.117.103.34 "cd ~/WorkBuddy/2026-12-14-07-05-30/hardwater && ./cleanup.sh"
```

## 性能优化

1. **批量处理**: 尽量批量生成，减少SSH连接开销
2. **并行生成**: 可以同时调用多个工具（关键帧、TTS、BGM可以并行）
3. **断点续跑**: A2V生成支持断点续跑，失败的任务会自动重试
4. **缓存复用**: 已生成的文件会自动跳过，避免重复生成

## 示例项目

查看 `C:\Users\music\Videos\hardwater-softwater\` 目录中的完整项目：
- `deliver_v1/` 和 `deliver_v2/` - 最终交付视频
- `shots/keyframes/` - 所有关键帧图片
- `tts/wav/` - 所有TTS语音文件
- `audio/bgm/` - 所有BGM文件
- `prompts/` - 提示词配置文件
- `logs/` - 生成日志

这些文件展示了完整的视频生成流程和最终效果。