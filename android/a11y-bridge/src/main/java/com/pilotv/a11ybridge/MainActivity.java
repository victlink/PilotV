package com.pilotv.a11ybridge;

import android.app.Activity;
import android.content.Intent;
import android.os.Bundle;
import android.provider.Settings;
import android.view.ViewGroup;
import android.widget.Button;
import android.widget.TextView;

import java.io.File;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;

/** 极简入口页：一键打开无障碍设置，并显示最近的采集状态（便于真机自查）。 */
public class MainActivity extends Activity {

    private TextView statusView;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        int pad = 48;
        android.widget.LinearLayout root = new android.widget.LinearLayout(this);
        root.setOrientation(android.widget.LinearLayout.VERTICAL);
        root.setPadding(pad, pad * 2, pad, pad);

        TextView title = new TextView(this);
        title.setText("PilotV A11y Bridge");
        title.setTextSize(20);
        root.addView(title);

        TextView hint = new TextView(this);
        hint.setText("开启无障碍服务后，PilotV 就能稳定读取 Gemini/ChatGPT 的回复。\n"
                + "本 App 不联网，数据只写在设备本地。\n\n"
                + "配置由 PilotV 后端通过 adb 广播下发，无需在此手动设置。");
        hint.setTextSize(14);
        root.addView(hint);

        Button btn = new Button(this);
        btn.setText(R.string.open_settings);
        btn.setOnClickListener(v -> startActivity(
                new Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS)));
        root.addView(btn);

        statusView = new TextView(this);
        statusView.setTextSize(13);
        root.addView(statusView);

        setContentView(root);
    }

    @Override
    protected void onResume() {
        super.onResume();
        refreshStatus();
    }

    private void refreshStatus() {
        boolean enabled = isServiceEnabled();
        String file = readStatusFile();
        statusView.setText(getString(R.string.status_label)
                + (enabled ? "已开启" : "未开启") + "\n"
                + (file == null ? "（还没有状态文件）" : file));
    }

    private boolean isServiceEnabled() {
        try {
            String flat = Settings.Secure.getString(getContentResolver(),
                    Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES);
            if (flat == null) return false;
            String key = getPackageName() + "/" + PilotvA11yService.class.getName();
            return flat.contains(key) || flat.toLowerCase().contains(
                    (getPackageName() + "/" + PilotvA11yService.class.getName()).toLowerCase());
        } catch (Exception e) {
            return false;
        }
    }

    private String readStatusFile() {
        try {
            File dir = new File(getExternalFilesDir(null), "pilotv_a11y");
            File f = new File(dir, "status.json");
            if (!f.exists()) return null;
            return new String(Files.readAllBytes(f.toPath()), StandardCharsets.UTF_8);
        } catch (Exception e) {
            return "读取状态失败: " + e.getMessage();
        }
    }
}
