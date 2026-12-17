---
name: video-generation
version: 1.0.0
display_name: 视频生成技能
display_name_en: Video Generation Skill
description: "调用 leo-mac 上的 AI 模型生成图片和视频。支持 Z-Image-Turbo（图片生成）、LTX-2.5 MLX（视频生成）、MOSS-TTS（语音合成）、ACE-Step（音乐生成）。当用户说「生成图片」「制作视频」「配音」「生成 BGM」或需要多模态内容生成时使用。"
description_zh: "调用 leo-mac 上的 AI 模型生成图片和视频。支持 Z-Image-Turbo（图片生成）、LTX-2.5 MLX（视频生成）、MOSS-TTS（语音合成）、ACE-Step（音乐生成）。当用户说「生成图片」「制作视频」「配音」「生成 BGM」或需要多模态内容生成时使用。"
description_en: "Call AI models on leo-mac to generate images and videos. Supports Z-Image-Turbo (image generation), LTX-2.5 MLX (video generation), MOSS-TTS (text-to-speech), ACE-Step (music generation). Use when the user says 'generate image', 'make video', 'voiceover', 'generate BGM' or needs multimodal content generation."
---

# 视频生成技能

本技能通过 SSH 调用 leo-mac 上的 AI 模型服务，生成图片、视频、语音和音乐。

## 可用模型

| 模型 | 用途 | 端口 | 调用方式 |
|---|---|---|---|
| Z-Image-Turbo | 图片生成 | - | `/Users/leo/.local/bin/zimage run` |
| LTX-2.5 MLX | 视频生成（A2V） | - | `uv run --project /Users/leo/ai-services/ltx-2-mlx ltx-2-mlx a2v` |
| MOSS-TTS | 语音合成 | 9901 | `http://127.0.0.1:9901/v1/tts/file` |
| ACE-Step | 音乐生成 | 9902 | `http://127.0.0.1:9902/v1/music/file` |

## 硬规则

1. **所有模型调用必须通过 SSH 在 leo-mac 上执行**。本地不安装模型，只通过远程调用。
2. **图片生成使用 Z-Image-Turbo**，默认分辨率 576x1024（9:16 竖屏），8 步采样。
3. **视频生成使用 LTX-2.5 MLX 的 A2V 模式**，音频驱动视频，实现口型同步。
4. **TTS 和 BGM 通过 HTTP API 调用**，端口分别是 9901 和 9902。
5. **生成结果保存到本地**，通过 SCP 从 leo-mac 复制回来。

## 标准流程

### 1. 生成关键帧图片

```bash
ssh -i ~/.ssh/id_ed25519_leomac leo@100.117.103.34 << 'EOF'
cd /Users/leo/WorkBuddy/2026-12-14-07-05-30/hardwater
mkdir -p shots out logs

# 定义角色和风格
XIA="a 28-year-old Chinese woman with shoulder-length black hair tied in a low ponytail, fair skin, light natural makeup, wearing a simple beige cotton loungewear set"
ZHOU="a calm trustworthy 40-year-old Chinese man with short black hair and light stubble, wearing a plain light-gray work jacket over a white tee"
STYLE="vertical 9:16 composition, warm cozy Chinese living room, soft tungsten lighting, photorealistic documentary cinematography, natural skin tones, shallow depth of field, no text, no watermark"
NEG="blurry, lowres, deformed hands, extra fingers, extra limbs, disfigured face, cartoon, anime, oversaturated, harsh shadows, text, watermark, logo, cropped head, duplicate person"

# 生成任务清单
cat > shots/kf_jobs.jsonl << 'JSONL'
{"id": "ep1_kf01", "prompt": "YOUR PROMPT HERE"}
JSONL

# 添加负向提示词和种子
python3 - <<'PYEOF'
import json
neg = "blurry, lowres, deformed hands, extra fingers, extra limbs, disfigured face, cartoon, anime, oversaturated, harsh shadows, text, watermark, logo, cropped head"
with open("shots/kf_jobs.jsonl") as f:
    jobs = [json.loads(l) for l in f if l.strip()]
with open("shots/kf_jobs_full.jsonl", "w") as f:
    for i, j in enumerate(jobs):
        j["negative"] = neg
        j["seed"] = 20261214 + i
        f.write(json.dumps(j, ensure_ascii=False) + "\n")
print(f"{len(jobs)} jobs written")
PYEOF

# 调用 Z-Image-Turbo 生成
/Users/leo/.local/bin/zimage run --jobs shots/kf_jobs_full.jsonl \
  --width 576 --height 1024 --steps 8 \
  --out shots/keyframes > logs/zimage_keyframes.log 2>&1

tail -20 logs/zimage_keyframes.log
EOF
```

### 2. 生成 TTS 语音

```bash
ssh -i ~/.ssh/id_ed25519_leomac leo@100.117.103.34 << 'EOF'
cd /Users/leo/WorkBuddy/2026-12-14-07-05-30/hardwater
mkdir -p tts/wav logs

# 定义角色语音配置
python3 - <<'PYEOF'
import json

VOICE = {
    "XIA":  {"instruction": "年轻女性，自然口语化，带一点吐槽和不解的语气，生活感强", "scene": "居家日常对话"},
    "ZHOU": {"instruction": "中年男性，沉稳接地气，语速稍慢，像老师傅耐心讲解", "scene": "科普讲解"},
}

# 读取台本文件
lines = []
for ep in ["ep1", "ep2", "ep3", "ep4"]:
    p = pathlib.Path(f"tts/script_{ep}.txt")
    for raw in p.read_text(encoding="utf-8").splitlines():
        m = re.match(r"^(E\d-\d+)\|([A-Z]+)\|(\d+)s\|(.+)$", raw.strip())
        if not m:
            continue
        lid, role, dur, text = m.groups()
        v = VOICE[role]
        lines.append({
            "id": lid.lower(), "text": text, "role": role,
            "language": "Chinese",
            "instruction": v["instruction"], "scene": v["scene"],
            "filename": f"{lid.lower()}.wav",
        })

pathlib.Path("tts/tts_jobs.json").write_text(json.dumps(lines, ensure_ascii=False, indent=1), encoding="utf-8")
print(f"{len(lines)} TTS jobs queued")
PYEOF

# 调用 MOSS-TTS 合成
python3 - <<'PYEOF'
import json, urllib.request, time, pathlib
jobs = json.load(open("tts/tts_jobs.json"))
outdir = pathlib.Path.home() / "ai-services/outputs/tts"
ok, fail = 0, []
for j in jobs:
    body = json.dumps({k: j[k] for k in ("text","language","instruction","scene","filename")}).encode()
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
print(f"\nDone: {ok} ok, {len(fail)} failed: {fail}")
PYEOF

# 归集到项目目录
cp ~/ai-services/outputs/tts/e[1-4]-*.wav tts/wav/ 2>/dev/null
ls -la tts/wav/ | head -30
EOF
```

### 3. 生成 BGM

```bash
ssh -i ~/.ssh/id_ed25519_leomac leo@100.117.103.34 << 'EOF'
cd /Users/leo/WorkBuddy/2026-12-14-07-05-30/hardwater
mkdir -p audio logs

gen() { # $1=name $2=tags $3=duration $4=seed
  curl -s -m 900 http://127.0.0.1:9902/v1/music/file \
    -H 'Content-Type: application/json' \
    -d "{\"prompt\": \"$2\", \"lyrics\": \"[inst]\", \"duration\": $3, \"seed\": $4, \"filename\": \"$1\"}" \
    -o logs/bgm_$1.json -w "[$1] HTTP %{http_code} in %{time_total}s\n"
  cat logs/bgm_$1.json; echo
}

# 生成 BGM
gen bgm_ep1 "acoustic guitar, light percussion, cozy home vlog background music, warm, playful, instrumental, no vocals" 60 101
gen bgm_ep2 "soft piano and marimba, curious gentle documentary underscore, clean minimal, instrumental, no vocals" 65 102
gen bgm_ep3 "bright ukulele and glockenspiel, fresh cheerful domestic vibe, light and airy, instrumental, no vocals" 65 103
gen bgm_ep4 "warm acoustic strumming with soft strings, uplifting resolved ending, feel-good summary mood, instrumental, no vocals" 75 104

# 归集
mkdir -p audio/bgm
cp ~/ai-services/outputs/music/bgm_ep*.wav audio/bgm/ 2>/dev/null
ls -la audio/bgm/
EOF
```

### 4. 生成 A2V 视频（音频驱动视频）

```bash
ssh -i ~/.ssh/id_ed25519_leomac leo@100.117.103.34 << 'EOF'
cd /Users/leo/WorkBuddy/2026-12-14-07-05-30/hardwater
mkdir -p redo/video logs

# 读取 A2V manifest
python3 - <<'PY' > /tmp/a2v_queue.tsv
import json, sys
d = json.load(open("a2v_manifest.json"))
for m in d["shots"]:
    sid = m["id"]
    p = m["prompt"].replace("\t"," ").replace("\n"," ")
    print("\t".join([sid, m["wav"], m["kf"], str(m["frames"]), str(m["seed"]), p]))
PY

total=$(wc -l < /tmp/a2v_queue.tsv | tr -d ' ')
echo "[queue] $total 句待生成"
i=0
while IFS=$'\t' read -r id wav kf frames seed prompt; do
  [ -z "$id" ] && continue
  i=$((i+1))
  out="redo/video/${id}_a2v.mp4"
  if [ -f "$out" ]; then
    echo "[$i/$total] [SKIP] $id 已存在"
    continue
  fi
  echo "[$i/$total] [START] $id  frames=$frames"
  t0=$(date +%s)
  uv run --project /Users/leo/ai-services/ltx-2-mlx ltx-2-mlx a2v \
    --prompt "$prompt" \
    --audio "$wav" \
    --image "$kf" 0 1.0 replace \
    --output "${out}.tmp.mp4" \
    --model /Users/leo/ai-services/models/ltx-2.5-mlx-q8 \
    --width 576 --height 1024 \
    --frame-rate 24 \
    --frames "$frames" \
    --seed "$seed" \
    --distilled \
    > "logs/a2v_${id}.log" 2>&1
  rc=$?
  t1=$(date +%s)
  if [ $rc -eq 0 ] && [ -f "${out}.tmp.mp4" ]; then
    mv "${out}.tmp.mp4" "$out"
    d=$(ffprobe -v error -select_streams v:0 -show_entries stream=nb_frames -of csv=p=0 "$out" 2>/dev/null)
    echo "[$i/$total] [OK] $id  ${d}帧  用时$((t1-t0))s"
  else
    echo "[$i/$total] [FAIL] $id rc=$rc 用时$((t1-t0))s  — 见 logs/a2v_${id}.log"
    echo "$id rc=$rc" >> logs/batch_a2v_failures.txt
    rm -f "${out}.tmp.mp4"
  fi
done < /tmp/a2v_queue.tsv
echo "[DONE]"
EOF
```

### 5. 复制结果到本地

```bash
# 复制生成的文件到本地
scp -r -i ~/.ssh/id_ed25519_leomac leo@100.117.103.34:~/WorkBuddy/2026-12-14-07-05-30/hardwater/shots/keyframes ~/Videos/hardwater-softwater/shots/
scp -r -i ~/.ssh/id_ed25519_leomac leo@100.117.103.34:~/WorkBuddy/2026-12-14-07-05-30/hardwater/tts/wav ~/Videos/hardwater-softwater/tts/
scp -r -i ~/.ssh/id_ed25519_leomac leo@100.117.103.34:~/WorkBuddy/2026-12-14-07-05-30/hardwater/audio/bgm ~/Videos/hardwater-softwater/audio/
scp -r -i ~/.ssh/id_ed25519_leomac leo@100.117.103.34:~/WorkBuddy/2026-12-14-07-05-30/hardwater/redo/video ~/Videos/hardwater-softwater/redo/
```

## 失败处理

| 现象 | 你该做的 |
|---|---|
| SSH 连接失败 | 检查网络和 SSH 密钥，确认 leo-mac 在线 |
| 模型服务未启动 | 在 leo-mac 上启动对应服务（Z-Image-Turbo、MOSS-TTS、ACE-Step） |
| 生成超时 | 增加超时时间，或减少批量大小 |
| 文件复制失败 | 重试 SCP，或检查磁盘空间 |

## 边界

- 本技能只负责调用模型生成内容，不负责后期合成（字幕、混音等）。
- 生成结果需要人工审核，不符合要求的需要重新生成。
- 大量生成任务建议在 leo-mac 上后台运行，避免 SSH 超时。