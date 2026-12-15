package com.pilotv.a11ybridge;

import android.accessibilityservice.AccessibilityService;
import android.accessibilityservice.AccessibilityServiceInfo;
import android.content.Intent;
import android.content.SharedPreferences;
import android.os.Build;
import android.os.Bundle;
import android.util.Log;
import android.view.accessibility.AccessibilityEvent;
import android.view.accessibility.AccessibilityNodeInfo;
import android.view.accessibility.AccessibilityWindowInfo;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.File;
import java.io.FileOutputStream;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Set;
import java.util.concurrent.atomic.AtomicLong;

/**
 * PilotV A11y Bridge —— 把目标 AI App 的回复正文通过无障碍树稳定读出，
 * 写到共享文件供 PilotV 后端（ADB）读取，替代脆弱的 uiautomator dump + 文本 diff。
 *
 * 通信协议（全部走 adb shell，无需 App 间权限）：
 *   - 结果文件：/sdcard/Android/data/com.pilotv.a11ybridge/files/pilotv_a11y/reply.json
 *     {"seq":<CLEAR 时的序号>,"reply":"...","ts":<毫秒>,"source":"<包名>","status":"idle|streaming|done"}
 *   - 广播 CLEAR：adb shell am broadcast -a pilotv.a11y.CLEAR --es token <密钥>
 *       清空上一轮 reply，开始新一轮采集；token 校验（见 PREF_TOKEN）。
 *   - 广播 STATUS：无参，服务把自身状态写 status.json。
 *   - 配置（目标包名/回复节点 id/DONE 标记）通过广播 CONFIG 或随 CLEAR 的 extra 传入，
 *     存在 SharedPreferences，避免每次改配置都重装 APK。
 */
public class PilotvA11yService extends AccessibilityService {

    public static final String TAG = "PilotvA11y";

    // 广播 action
    public static final String ACT_CLEAR = "pilotv.a11y.CLEAR";
    public static final String ACT_STATUS = "pilotv.a11y.STATUS";
    public static final String ACT_CONFIG = "pilotv.a11y.CONFIG";
    public static final String ACT_PING = "pilotv.a11y.PING";

    // extra key
    public static final String EXTRA_TOKEN = "token";
    public static final String EXTRA_TARGET = "target";       // 目标 App 包名
    public static final String EXTRA_REPLY_IDS = "reply_ids"; // 逗号分隔的 resource-id 片段
    public static final String EXTRA_DONE_MARKERS = "done";   // 逗号分隔的生成完毕标记
    public static final String EXTRA_MIN_CHARS = "min_chars";

    // SharedPreferences
    private static final String PREF = "pilotv_a11y_prefs";
    private static final String PREF_TOKEN = "token";
    private static final String PREF_TARGET = "target";
    private static final String PREF_REPLY_IDS = "reply_ids";
    private static final String PREF_DONE = "done";
    private static final String PREF_MIN = "min_chars";

    // 默认配置（Gemini 实测值；PilotV 后端可广播覆盖）
    private static final String DEF_REPLY_IDS =
            "assistant_robin_text,response_text,markdown_view";
    private static final String DEF_DONE = "Gemini 是一款 AI 工具,回答未必正确无误";
    private static final int DEF_MIN = 4;

    private final AtomicLong seq = new AtomicLong(0);
    private volatile long currentSeq = 0;
    private volatile StringBuilder currentReply = new StringBuilder();
    private volatile boolean done = false;
    private volatile String lastSource = "";

    @Override
    protected void onServiceConnected() {
        super.onServiceConnected();
        AccessibilityServiceInfo info = getServiceInfo();
        if (info != null) {
            info.eventTypes = AccessibilityEvent.TYPE_WINDOW_CONTENT_CHANGED
                    | AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED;
            info.feedbackType = AccessibilityServiceInfo.FEEDBACK_GENERIC;
            info.notificationTimeout = 100;
            setServiceInfo(info);
        }
        log("onServiceConnected");
        writeStatus("running");
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        handleIntent(intent);
        return START_STICKY;
    }

    @Override
    public void onAccessibilityEvent(AccessibilityEvent event) {
        String pkg = event.getPackageName() == null ? "" : event.getPackageName().toString();
        String target = prefs().getString(PREF_TARGET, "");
        // 没配目标包名 → 采集所有 App（宽松模式）；配了就只认目标及其常见注入源。
        if (!target.isEmpty() && !isTargetRelated(pkg, target)) {
            return;
        }
        if (!isOurEvent(event)) {
            return;
        }

        List<AccessibilityNodeInfo> found = collectReplyNodes(getRootInActiveWindow());
        String doneMarkers = prefs().getString(PREF_DONE, DEF_DONE);
        String joined = joinTexts(found);
        boolean sawDone = containsAny(joined, split(doneMarkers));

        if (!found.isEmpty()) {
            String text = joined.trim();
            if (!text.isEmpty()) {
                currentReply = new StringBuilder(text);
                lastSource = pkg;
                done = sawDone;
                writeResult(done ? "done" : "streaming");
            }
        } else if (sawDone && currentReply.length() > 0) {
            // 免责声明出现但正文节点被回收：标记为完成，保留已抓到的正文。
            done = true;
            writeResult("done");
        }
    }

    @Override
    public void onInterrupt() {
        log("onInterrupt");
    }

    @Override
    public void onDestroy() {
        super.onDestroy();
        writeStatus("stopped");
    }

    /** 处理 adb 广播。 */
    private void handleIntent(Intent intent) {
        if (intent == null || intent.getAction() == null) return;
        String action = intent.getAction();
        Bundle extras = intent.getExtras();
        log("handleIntent " + action);

        if (ACT_CLEAR.equals(action)) {
            String token = extras == null ? null : extras.getString(EXTRA_TOKEN);
            String wantToken = prefs().getString(PREF_TOKEN, "");
            if (!wantToken.isEmpty() && !wantToken.equals(token)) {
                log("CLEAR rejected: bad token");
                return;
            }
            currentSeq = seq.incrementAndGet();
            currentReply = new StringBuilder();
            done = false;
            lastSource = "";
            // CLEAR 可带配置一起下发，省一次广播。
            applyConfigExtras(extras);
            writeResult("idle");
        } else if (ACT_CONFIG.equals(action)) {
            applyConfigExtras(extras);
            writeStatus("configured");
        } else if (ACT_STATUS.equals(action) || ACT_PING.equals(action)) {
            writeStatus("running");
        }
    }

    private void applyConfigExtras(Bundle extras) {
        if (extras == null) return;
        SharedPreferences.Editor e = prefs().edit();
        boolean changed = false;
        String token = extras.getString(EXTRA_TOKEN);
        if (token != null && !token.isEmpty()) { e.putString(PREF_TOKEN, token); changed = true; }
        String target = extras.getString(EXTRA_TARGET);
        if (target != null) { e.putString(PREF_TARGET, target); changed = true; }
        String replyIds = extras.getString(EXTRA_REPLY_IDS);
        if (replyIds != null) { e.putString(PREF_REPLY_IDS, replyIds); changed = true; }
        String done = extras.getString(EXTRA_DONE_MARKERS);
        if (done != null) { e.putString(PREF_DONE, done); changed = true; }
        String min = extras.getString(EXTRA_MIN_CHARS);
        if (min != null) {
            try { e.putInt(PREF_MIN, Integer.parseInt(min)); changed = true; } catch (NumberFormatException ignored) {}
        }
        if (changed) e.apply();
    }

    /** 目标 App 或其注入源（Google 搜索框/Gboard）算相关。 */
    private boolean isTargetRelated(String pkg, String target) {
        if (pkg.equals(target)) return true;
        return pkg.contains("googlequicksearchbox") || pkg.contains("inputmethod");
    }

    private boolean isOurEvent(AccessibilityEvent event) {
        int type = event.getEventType();
        return type == AccessibilityEvent.TYPE_WINDOW_CONTENT_CHANGED
                || type == AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED;
    }

    /** 递归遍历节点树，找 resource-id 命中回复节点片段的节点。 */
    private List<AccessibilityNodeInfo> collectReplyNodes(AccessibilityNodeInfo root) {
        List<AccessibilityNodeInfo> out = new ArrayList<>();
        if (root == null) return out;
        String idsCfg = prefs().getString(PREF_REPLY_IDS, DEF_REPLY_IDS);
        String[] ids = split(idsCfg);
        walk(root, ids, out, 0);
        return out;
    }

    private void walk(AccessibilityNodeInfo node, String[] ids,
                      List<AccessibilityNodeInfo> out, int depth) {
        if (node == null || depth > 30 || out.size() > 50) return;
        String rid = node.getViewIdResourceName();
        CharSequence txt = node.getText();
        if (rid != null && txt != null && txt.length() > 0 && containsAny(rid.toString(), ids)) {
            out.add(node);
        }
        int count = node.getChildCount();
        for (int i = 0; i < count; i++) {
            AccessibilityNodeInfo child = node.getChild(i);
            if (child != null) {
                walk(child, ids, out, depth + 1);
                child.recycle();
            }
        }
    }

    private String joinTexts(List<AccessibilityNodeInfo> nodes) {
        StringBuilder sb = new StringBuilder();
        for (AccessibilityNodeInfo n : nodes) {
            CharSequence t = n.getText();
            if (t == null) continue;
            if (sb.length() > 0) sb.append('\n');
            sb.append(t);
        }
        return sb.toString();
    }

    private static String[] split(String s) {
        if (s == null || s.trim().isEmpty()) return new String[0];
        String[] parts = s.split(",");
        List<String> out = new ArrayList<>();
        for (String p : parts) {
            String v = p.trim();
            if (!v.isEmpty()) out.add(v);
        }
        return out.toArray(new String[0]);
    }

    private static boolean containsAny(String haystack, String[] needles) {
        if (haystack == null) return false;
        for (String n : needles) {
            if (!n.isEmpty() && haystack.contains(n)) return true;
        }
        return false;
    }

    /** 写 reply.json（结果文件）。 */
    private void writeResult(String status) {
        try {
            int min = prefs().getInt(PREF_MIN, DEF_MIN);
            String reply = currentReply.toString().trim();
            if (!status.equals("done") && reply.length() < min) status = "streaming";
            JSONObject o = new JSONObject();
            o.put("seq", currentSeq);
            o.put("reply", reply);
            o.put("ts", System.currentTimeMillis());
            o.put("source", lastSource);
            o.put("status", status);
            writeFile("reply.json", o.toString());
        } catch (Exception e) {
            log("writeResult failed: " + e.getMessage());
        }
    }

    private void writeStatus(String status) {
        try {
            JSONObject o = new JSONObject();
            o.put("status", status);
            o.put("target", prefs().getString(PREF_TARGET, ""));
            o.put("ts", System.currentTimeMillis());
            o.put("version", 1);
            writeFile("status.json", o.toString());
        } catch (Exception e) {
            log("writeStatus failed: " + e.getMessage());
        }
    }

    private void writeFile(String name, String content) {
        File dir = new File(getExternalFilesDir(null), "pilotv_a11y");
        if (!dir.exists()) dir.mkdirs();
        File f = new File(dir, name);
        try (FileOutputStream fos = new FileOutputStream(f, false)) {
            fos.write(content.getBytes(StandardCharsets.UTF_8));
        } catch (Exception e) {
            log("writeFile " + name + " failed: " + e.getMessage());
        }
    }

    private SharedPreferences prefs() {
        return getSharedPreferences(PREF, MODE_PRIVATE);
    }

    private static void log(String msg) {
        Log.i(TAG, msg);
    }
}
