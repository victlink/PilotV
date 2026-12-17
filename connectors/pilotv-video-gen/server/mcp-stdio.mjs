#!/usr/bin/env node
/**
 * PilotV 视频生成 MCP 服务器
 * 通过 SSH 调用 leo-mac 上的 AI 模型服务
 */

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { exec } from 'child_process';
import { promisify } from 'util';
import { writeFileSync, readFileSync, existsSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';

const execAsync = promisify(exec);

// 配置
const LEO_MAC_HOST = process.env.LEO_MAC_HOST || '100.117.103.34';
const LEO_MAC_USER = process.env.LEO_MAC_USER || 'leo';
const LEO_MAC_SSH_KEY = process.env.LEO_MAC_SSH_KEY || '~/.ssh/id_ed25519_leomac';
const WORK_DIR = '/Users/leo/WorkBuddy/2026-12-14-07-05-30/hardwater';

// 创建 MCP 服务器
const server = new Server(
  {
    name: 'pilotv-video-gen',
    version: '1.0.0',
  },
  {
    capabilities: {
      tools: {},
    },
  }
);

// 工具定义
server.setRequestHandler(ListToolsRequestSchema, async () => {
  return {
    tools: [
      {
        name: 'generate_keyframes',
        description: '使用 Z-Image-Turbo 生成关键帧图片',
        inputSchema: {
          type: 'object',
          properties: {
            jobs: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  id: { type: 'string' },
                  prompt: { type: 'string' },
                },
                required: ['id', 'prompt'],
              },
            },
            width: { type: 'number', default: 576 },
            height: { type: 'number', default: 1024 },
            steps: { type: 'number', default: 8 },
          },
          required: ['jobs'],
        },
      },
      {
        name: 'generate_tts',
        description: '使用 MOSS-TTS 生成语音',
        inputSchema: {
          type: 'object',
          properties: {
            jobs: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  id: { type: 'string' },
                  text: { type: 'string' },
                  role: { type: 'string', enum: ['XIA', 'ZHOU'] },
                  language: { type: 'string', default: 'Chinese' },
                },
                required: ['id', 'text', 'role'],
              },
            },
          },
          required: ['jobs'],
        },
      },
      {
        name: 'generate_bgm',
        description: '使用 ACE-Step 生成背景音乐',
        inputSchema: {
          type: 'object',
          properties: {
            jobs: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  name: { type: 'string' },
                  prompt: { type: 'string' },
                  duration: { type: 'number' },
                  seed: { type: 'number' },
                },
                required: ['name', 'prompt', 'duration'],
              },
            },
          },
          required: ['jobs'],
        },
      },
      {
        name: 'generate_a2v',
        description: '使用 LTX-2.5 MLX 生成 A2V 视频（音频驱动视频）',
        inputSchema: {
          type: 'object',
          properties: {
            jobs: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  id: { type: 'string' },
                  prompt: { type: 'string' },
                  audio: { type: 'string' },
                  image: { type: 'string' },
                  frames: { type: 'number' },
                  seed: { type: 'number' },
                },
                required: ['id', 'prompt', 'audio', 'image', 'frames'],
              },
            },
            width: { type: 'number', default: 576 },
            height: { type: 'number', default: 1024 },
            frameRate: { type: 'number', default: 24 },
          },
          required: ['jobs'],
        },
      },
      {
        name: 'copy_results',
        description: '从 leo-mac 复制生成结果到本地',
        inputSchema: {
          type: 'object',
          properties: {
            source: { type: 'string', description: '源目录（leo-mac 上的相对路径）' },
            destination: { type: 'string', description: '目标目录（本地路径）' },
          },
          required: ['source', 'destination'],
        },
      },
    ],
  };
});

// 工具处理
server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args } = request.params;

  try {
    switch (name) {
      case 'generate_keyframes':
        return await handleGenerateKeyframes(args);
      case 'generate_tts':
        return await handleGenerateTTS(args);
      case 'generate_bgm':
        return await handleGenerateBGM(args);
      case 'generate_a2v':
        return await handleGenerateA2V(args);
      case 'copy_results':
        return await handleCopyResults(args);
      default:
        throw new Error(`Unknown tool: ${name}`);
    }
  } catch (error) {
    return {
      content: [
        {
          type: 'text',
          text: `Error: ${error.message}`,
        },
      ],
      isError: true,
    };
  }
});

// 工具实现
async function handleGenerateKeyframes(args) {
  const { jobs, width = 576, height = 1024, steps = 8 } = args;

  // 生成任务清单
  const jobsJsonl = jobs.map(j => JSON.stringify(j)).join('\n');
  const script = `
cd ${WORK_DIR}
mkdir -p shots out logs

cat > shots/kf_jobs.jsonl << 'JSONL'
${jobsJsonl}
JSONL

python3 - <<'PYEOF'
import json
neg = "blurry, lowres, deformed hands, extra fingers, extra limbs, disfigured face, cartoon, anime, oversaturated, harsh shadows, text, watermark, logo, cropped head"
with open("shots/kf_jobs.jsonl") as f:
    jobs = [json.loads(l) for l in f if l.strip()]
with open("shots/kf_jobs_full.jsonl", "w") as f:
    for i, j in enumerate(jobs):
        j["negative"] = neg
        j["seed"] = 20261214 + i
        f.write(json.dumps(j, ensure_ascii=False) + "\\n")
print(f"{len(jobs)} jobs written")
PYEOF

/Users/leo/.local/bin/zimage run --jobs shots/kf_jobs_full.jsonl \\
  --width ${width} --height ${height} --steps ${steps} \\
  --out shots/keyframes > logs/zimage_keyframes.log 2>&1

tail -20 logs/zimage_keyframes.log
`;

  const { stdout, stderr } = await execAsync(
    `ssh -i ${LEO_MAC_SSH_KEY} ${LEO_MAC_USER}@${LEO_MAC_HOST} '${script.replace(/'/g, "'\\''")}'`,
    { timeout: 600000 }
  );

  return {
    content: [
      {
        type: 'text',
        text: `Keyframes generated successfully.\n\n${stdout}\n${stderr}`,
      },
    ],
  };
}

async function handleGenerateTTS(args) {
  const { jobs } = args;

  const script = `
cd ${WORK_DIR}
mkdir -p tts/wav logs

python3 - <<'PYEOF'
import json, urllib.request, time, pathlib

VOICE = {
    "XIA":  {"instruction": "年轻女性，自然口语化，带一点吐槽和不解的语气，生活感强", "scene": "居家日常对话"},
    "ZHOU": {"instruction": "中年男性，沉稳接地气，语速稍慢，像老师傅耐心讲解", "scene": "科普讲解"},
}

jobs = ${JSON.stringify(jobs)}
ok, fail = 0, []
for j in jobs:
    role = j.get("role", "XIA")
    v = VOICE[role]
    body = json.dumps({
        "text": j["text"],
        "language": j.get("language", "Chinese"),
        "instruction": v["instruction"],
        "scene": v["scene"],
        "filename": f"{j['id']}.wav"
    }).encode()
    req = urllib.request.Request("http://127.0.0.1:9901/v1/tts/file", data=body, headers={"Content-Type":"application/json"})
    t0 = time.time()
    try:
        with urllib.request.urlopen(req, timeout=600) as r:
            res = json.loads(r.read())
        ok += 1
        print(f"[OK] {j['id']} {res['audio_seconds']}s audio, gen {res['generation_seconds']}s", flush=True)
    except Exception as e:
        fail.append(j["id"])
        print(f"[FAIL] {j['id']}: {e}", flush=True)
print(f"\\nDone: {ok} ok, {len(fail)} failed: {fail}")
PYEOF

cp ~/ai-services/outputs/tts/*.wav tts/wav/ 2>/dev/null
ls -la tts/wav/ | head -30
`;

  const { stdout, stderr } = await execAsync(
    `ssh -i ${LEO_MAC_SSH_KEY} ${LEO_MAC_USER}@${LEO_MAC_HOST} '${script.replace(/'/g, "'\\''")}'`,
    { timeout: 600000 }
  );

  return {
    content: [
      {
        type: 'text',
        text: `TTS generated successfully.\n\n${stdout}\n${stderr}`,
      },
    ],
  };
}

async function handleGenerateBGM(args) {
  const { jobs } = args;

  let script = `
cd ${WORK_DIR}
mkdir -p audio logs

gen() {
  curl -s -m 900 http://127.0.0.1:9902/v1/music/file \\
    -H 'Content-Type: application/json' \\
    -d "{\\"prompt\\": \\"$2\\", \\"lyrics\\": \\"[inst]\\", \\"duration\\": $3, \\"seed\\": $4, \\"filename\\": \\"$1\\"}" \\
    -o logs/bgm_$1.json -w "[$1] HTTP %{http_code} in %{time_total}s\\n"
  cat logs/bgm_$1.json; echo
}
`;

  for (const job of jobs) {
    script += `
gen ${job.name} "${job.prompt}" ${job.duration} ${job.seed || 101}
`;
  }

  script += `
mkdir -p audio/bgm
cp ~/ai-services/outputs/music/bgm_*.wav audio/bgm/ 2>/dev/null
ls -la audio/bgm/
`;

  const { stdout, stderr } = await execAsync(
    `ssh -i ${LEO_MAC_SSH_KEY} ${LEO_MAC_USER}@${LEO_MAC_HOST} '${script.replace(/'/g, "'\\''")}'`,
    { timeout: 600000 }
  );

  return {
    content: [
      {
        type: 'text',
        text: `BGM generated successfully.\n\n${stdout}\n${stderr}`,
      },
    ],
  };
}

async function handleGenerateA2V(args) {
  const { jobs, width = 576, height = 1024, frameRate = 24 } = args;

  let script = `
cd ${WORK_DIR}
mkdir -p redo/video logs
`;

  for (const job of jobs) {
    script += `
out="redo/video/${job.id}_a2v.mp4"
if [ ! -f "$out" ]; then
  uv run --project /Users/leo/ai-services/ltx-2-mlx ltx-2-mlx a2v \\
    --prompt "${job.prompt}" \\
    --audio "${job.audio}" \\
    --image "${job.image}" 0 1.0 replace \\
    --output "\${out}.tmp.mp4" \\
    --model /Users/leo/ai-services/models/ltx-2.5-mlx-q8 \\
    --width ${width} --height ${height} \\
    --frame-rate ${frameRate} \\
    --frames ${job.frames} \\
    --seed ${job.seed || 42} \\
    --distilled \\
    > "logs/a2v_${job.id}.log" 2>&1
  rc=$?
  if [ $rc -eq 0 ] && [ -f "\${out}.tmp.mp4" ]; then
    mv "\${out}.tmp.mp4" "$out"
    echo "[OK] ${job.id}"
  else
    echo "[FAIL] ${job.id} rc=$rc"
    rm -f "\${out}.tmp.mp4"
  fi
fi
`;
  }

  script += `
ls -lh redo/video/
`;

  const { stdout, stderr } = await execAsync(
    `ssh -i ${LEO_MAC_SSH_KEY} ${LEO_MAC_USER}@${LEO_MAC_HOST} '${script.replace(/'/g, "'\\''")}'`,
    { timeout: 1800000 }
  );

  return {
    content: [
      {
        type: 'text',
        text: `A2V videos generated successfully.\n\n${stdout}\n${stderr}`,
      },
    ],
  };
}

async function handleCopyResults(args) {
  const { source, destination } = args;

  const { stdout, stderr } = await execAsync(
    `scp -r -i ${LEO_MAC_SSH_KEY} ${LEO_MAC_USER}@${LEO_MAC_HOST}:${WORK_DIR}/${source} ${destination}`,
    { timeout: 600000 }
  );

  return {
    content: [
      {
        type: 'text',
        text: `Files copied successfully.\n\n${stdout}\n${stderr}`,
      },
    ],
  };
}

// 启动服务器
async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error('PilotV Video Generation MCP server running on stdio');
}

main().catch((error) => {
  console.error('Server error:', error);
  process.exit(1);
});