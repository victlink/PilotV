# Qwen4-35B-A3B 部署方案（jx88 + leo-mac 双源）

> 更新时间：2026-11-17
> 状态：已上线运行，含完整排障记录与接入配置

---

## 1. 总体架构

```mermaid
flowchart LR
    subgraph jx88["jx88 一体机 (Tailscale: ai-jx88 / 100.108.86.109)"]
        G["llm-gateway :9013"]
        L["llama-server :8807<br/>Qwen4-35B-A3B abliterated<br/>UD-Q3_K_XL, ctx 65536"]
        G -->|managed_process| L
    end
    subgraph leomac["leo-mac (Tailscale: leos-mac-studio / 100.117.103.34)"]
        O["oMLX :7996<br/>Qwen4-35B heretic (MLX)"]
    end
    W1["Windows WorkBuddy"] -->|http://ai-jx88:9013/v1| G
    W2["leo-mac WorkBuddy"] -->|http://100.108.86.109:9013/v1 + 本机 127.0.0.1:7996| G
    W3["pilotv"] -->|可直连网关或经 WorkBuddy| G
```

两个来源、两个模型，务必区分：

| 来源 | 版本 | 推理后端 | 入口 |
|---|---|---|---|
| jx88 | Qwen4-35B-A3B **abliterated**（UD-Q3_K_XL GGUF） | llama.cpp b7eeced2, CUDA 13 | `http://ai-jx88:9013/v1`（llm-gateway）→ llama-server :8807 |
| leo-mac | Qwen4-35B **heretic**（MLX） | oMLX | `http://127.0.0.1:7996/v1` |

---

## 2. jx88 侧部署详情

### 2.1 模型与文件

| 项目 | 值 |
|---|---|
| 模型路径 | `/opt/llm/models/qwen4-35b-abliterated/`（GGUF 两个分片 `-00001-of-00002`） |
| 量化 | UD-Q3_K_XL，约 30.9 GB |
| 启动脚本 | `/opt/llm/start-qwen4-35b.sh` |
| llama.cpp | `/opt/llama.cpp/build/bin/llama-server`，commit `b7eeced2`（支持 `qwen4_moe` / `qwen4exp`） |

### 2.2 实际运行参数

```bash
/opt/llama.cpp/build/bin/llama-server \
  --model /opt/llm/models/qwen4-35b-abliterated/Qwen4-35B-A3B-UD-Q3_K_XL-00001-of-00002.gguf \
  --alias qwen4-35b-bliterated --host 127.0.0.1 --port 8807 \
  --ctx-size 65536 --parallel 1 \
  --n-gpu-layers 99 --cache-type-k q8_0 --cache-type-v q8_0 \
  --flash-attn on --lazy-mode on --cont-batching --jinja \
  --reasoning-budget 128
```

关键调整记录：
- **ctx-size 从 32768 → 65536**：修复 WorkBuddy 报 `400 request (37947 tokens) exceeds the available context size (32768)`。改法：`sed -i 's/CTX_SIZE:-32768/CTX_SIZE:-65536/' /opt/llm/start-qwen4-35b.sh`，然后重启网关让脚本重新拉起。
- **GPU 布局**：Qwen4（约 31 GB）跑在 GPU0/GPU2（RTX 3090 ×2，各 24 GB），`--n-gpu-layers 99` 全量卸载；GPU1/GPU3 留给其他服务（当前 GPU1 used ~17.5G、GPU3 used ~18.9G）。

### 2.3 llm-gateway（:9013）

- 模型注册表：`/home/jx88/llm-gateway/models.json`，Qwen4 条目键名 `qwen4-35b-abliterated`，`n_ctx=65536` 已生效。
- 运行模式：`managed_process` + `auto_unload=true` + `idle_ttl_seconds=600` —— 空闲 10 分钟自动卸载模型释放显存，下次请求自动重新加载（首次响应会慢 1~2 分钟，属正常）。
- 端点：`/v1/models`、`/v1/chat/completions`、`/health`。无独立启动 API，首次请求触发加载。
- 健康检查：

```bash
ssh jx88 "curl -s http://127.0.0.1:9013/health"
# 关注 qwen4-35b-abliterated.ok / upstream / gpu.free_gb
```

---

## 3. leo-mac 侧部署详情（oMLX heretic 版）

| 项目 | 值 |
|---|---|
| 模型 | Qwen4-35BA3B-128K-Heretic-BF16（MLX 格式） |
| 服务 | oMLX，端口 `7996`，入口 `http://127.0.0.1:7996/v1/chat/completions` |
| WorkBuddy 条目 | `/Users/leo/.workbuddy/models.json` 中 `omlx-qwen4` |

oMLX 由 leo-mac 本机自管，与 jx88 网关互不影响。leo-mac WorkBuddy 同时挂了两个来源：本机 oMLX（heretic）+ jx88 网关（abliterated）。

---

## 4. WorkBuddy 接入配置

### 4.1 Windows 本机 `C:\Users\music\.workbuddy\models.json`

两个自定义条目（id → url）：

```jsonc
{ "id": "Qwen4",                  "name": "Qwen4 · leo-mac oMLX (35B-A3B heretic)",        "url": "https://leos-mac-studio.tail2b98e5.ts.net:7996/v1" },
{ "id": "qwen4-35b-abliterated",  "name": "Qwen4 · jx88 一体机 (35B-A3B abliterated)",       "url": "http://ai-jx88:9013/v1",  "maxInputTokens": 65536 }
```

要点：`maxInputTokens` 必须 ≥ 65536，与 jx88 侧 ctx-size 对齐，否则会触发上下文超限 400。

### 4.2 leo-mac `/Users/leo/.workbuddy/models.json`

三个条目：`omlx-qwen4`（本机 oMLX）、`pro`、`qwen4-35b-abliterated`（指向 `http://100.108.86.109:9013/v1`）。

> 注意：leo-mac 上 jx88 条目历史上曾用 Tailscale 名 `ai-jx88:9013`，若 DNS 解析不稳可回退到 IP `100.108.86.109:9013`（当前生效值）。

---

## 5. 排障记录（历史踩坑）

### 5.1 上下文超限 400
**现象**：WorkBuddy 报 `400 request (37947 tokens) exceeds the available context size (32768 tokens), try increasing it`。
**根因**：llama-server ctx-size（32768）小于 WorkBuddy maxInputTokens。
**修复**：jx88 ctx-size → 65536，且 Windows 侧 maxInputTokens 同步 → 65536。两侧必须一致。

### 5.2 leo-mac → jx88 调用 404
**现象**：leo-mac WorkBuddy 选 Qwen4 报 404。
**排查方向**：① models.json 里 id/modelId 与网关 `/v1/models` 返回的键名不一致；② URL 用了 Tailscale MagicDNS 但解析失败；③ WorkBuddy sidecar 以 `custom-local:<id>` 传模型名，需与网关注册名匹配。
**修复要点**：统一 modelId、URL 回退 IP、核对 reasoning 配置。

---

## 6. 验证命令速查

```bash
# jx88 健康状态（模型 ok / GPU 余量）
ssh jx88 "curl -s http://127.0.0.1:9013/health"

# jx88 Qwen4 直连 llama-server
ssh jx88 "curl -s http://127.0.1:8807/v1/models"

# 端到端流式测速（在能通 Tailscale 的机器上）
curl -N http://ai-jx88:9013/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{"model":"qwen4-35b-abliterated","messages":[{"role":"user","content":"你好"}],"stream":true}'

# leo-mac oMLX
ssh -i ~/.ssh/id_ed25519_leomac leo@100.117.103.34 \
  "curl -s http://127.0.0.1:7996/v1/models"
```

---

## 7. 待办 / 注意事项

- [ ] jx88 auto_unload=true：空闲 600s 卸载，冷启动慢，若需常驻可临时调大 `idle_ttl_seconds`。
- [ ] GPU1/GPU3 已被其他服务占用较多，扩容前先看 `/health` 的 gpu.free_gb。
- [ ] pilotv 接入时建议直连网关 `http://ai-jx88:9013/v1`（而非经 WorkBuddy sidecar），模型名用 `qwen4-35b-abliterated`。
- [ ] 区分两源输出风格差异：abliterated（jx88）与 heretic（leo-mac）去审查方式不同，回答倾向可能不一致，属正常。