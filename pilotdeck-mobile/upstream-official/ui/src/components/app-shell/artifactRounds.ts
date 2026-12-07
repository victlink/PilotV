import { compareGroup, type Artifact } from './artifactsMedia';

/**
 * 成果列表默认只给看每轮的最终结果，中间过程直接收起来（不是加开关藏起来）。
 *
 * 「一轮」在数据里就是同一秒的发布：成果台的 ts 只有秒级精度，一个 agent
 * 收尾时一口气发的那几份（草稿、预览、切片、成品）都落在同一秒。
 *
 * 依赖服务端的一个真实契约：/api/artifacts/workspace 走 artifacts_store.list()，
 * 那里的 SQL 是 `ORDER BY ts DESC, rowid DESC`。rowid 随插入递增，所以同一秒里
 * **最后发布的那份排在最前面**。因此每批只留「第一个遇到的」才是最后发布的那份 ——
 * 留最后一个等于留草稿。（改动 artifacts_store.py 的排序时要回来同步这里。）
 *
 * ⚠️ 折叠必须按「成果身份」分组（改过，别改回去）。
 *   早先只按 `run_id + ts` 分批，同一秒发的 model3d / drawing / image / doc 被当成
 *   同一个「轮次」，只留排第一的那份 —— 实测 400 条成果里 175 条被这样吃掉，
 *   model3d 从 180 掉到 72，drawing 在含模型的那一轮里整类消失。
 *   用户看到的就是「只能看到一部分三维模型，图纸和图片、文本类内容看不到」。
 *
 *   只加 kind 还不够。真实数据里一个 CAD 会话会在同一秒发布多个**不同零件**：
 *   `rot.step` / `plate.step` / `cyl.step` / `cube.step`，或者
 *   `C_概念方案_车顶架.stl` / `C_概念方案_车尾架.step` / `D_深化方案_车尾帐.stl`。
 *   这些是并列的成果，不是「草稿→成品」的阶段 —— 按 kind 折叠仍然会把它们吃掉。
 *
 *   所以分组键必须带上文件名：只有**同一个文件**在同一秒被重复发布才算重复。
 *   宁可多显示一份，也不能少显示一份：少显示的代价是用户认为成果丢了。
 *
 * 两种例外：
 *   - 发布时声明了同一个 compare_group：这是刻意做的多结果对比（几个 logo 方向、
 *     三套配色），收成一份等于把对比抹掉，所以整组都留着，跨批次也算一组。
 *   - 没有 ts 的老成果：无法判断批次，宁可留着，也不让它凭空消失。
 */
export function finalArtifacts(items: readonly Artifact[]): Artifact[] {
  const seenBatch = new Set<string>();
  const keep = new Set<string>();

  for (const item of items) {
    if (compareGroup(item) || !item.ts) {
      keep.add(item.id);
      continue;
    }
    // 分组键 = 会话 + 秒 + 类别 + 文件名。
    // 少一项就会把并行的真成果当成同一件的中间态收掉。
    const identity = item.file_name || item.title || item.id;
    const batch = `${item.run_id || ''}^@${item.ts}^#${item.kind || ''}^%${identity}`;
    if (seenBatch.has(batch)) continue;   // 同一份东西同轮里更早遇到的才是最后发布的那份
    seenBatch.add(batch);
    keep.add(item.id);
  }
  return items.filter(item => keep.has(item.id));
}
