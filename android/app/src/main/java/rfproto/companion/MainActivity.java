package rfproto.companion;

import android.Manifest;
import android.app.Activity;
import android.app.AlertDialog;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.os.Build;
import android.os.Bundle;
import android.text.InputType;
import android.view.View;
import android.widget.Button;
import android.widget.EditText;
import android.widget.RadioGroup;
import android.widget.ScrollView;
import android.widget.Switch;
import android.widget.TextView;
import android.widget.Toast;

import com.google.zxing.client.android.Intents;
import com.journeyapps.barcodescanner.ScanIntentResult;
import com.journeyapps.barcodescanner.ScanOptions;

import org.json.JSONObject;

import rfphone.Rfphone;
import rikka.shizuku.Shizuku;

/** Pairing, the privilege mode, connect/disconnect and the log. */
public final class MainActivity extends Activity {
    private static final int REQ_SHIZUKU = 7;
    private static final int REQ_NOTIFICATIONS = 8;
    private static final int REQ_SCAN = 9;

    private Prefs prefs;
    private TextView pcInfo;
    private TextView state;
    private TextView detail;
    private TextView log;
    private ScrollView scroll;
    private Button connect;
    private final Runnable refresh = this::refresh;

    private final Shizuku.OnRequestPermissionResultListener shizukuResult = (code, result) -> {
        if (code != REQ_SHIZUKU) {
            return;
        }
        if (result == PackageManager.PERMISSION_GRANTED) {
            startConnection();
        } else {
            toast(R.string.shizuku_denied);
        }
    };

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        setContentView(R.layout.activity_main);
        prefs = new Prefs(this);
        pcInfo = findViewById(R.id.pc_info);
        this.state = findViewById(R.id.state);
        detail = findViewById(R.id.detail);
        log = findViewById(R.id.log);
        scroll = findViewById(R.id.scroll);
        connect = findViewById(R.id.connect);

        findViewById(R.id.scan).setOnClickListener(v -> scan());
        findViewById(R.id.paste).setOnClickListener(v -> pasteDialog());
        findViewById(R.id.forget).setOnClickListener(v -> forgetDialog());
        connect.setOnClickListener(v -> toggleConnection());

        RadioGroup mode = findViewById(R.id.mode);
        mode.check(Prefs.MODE_ROOT.equals(prefs.mode()) ? R.id.mode_root : R.id.mode_shizuku);
        mode.setOnCheckedChangeListener((g, id) ->
                prefs.setMode(id == R.id.mode_root ? Prefs.MODE_ROOT : Prefs.MODE_SHIZUKU));

        Switch pcAudio = findViewById(R.id.pc_audio);
        pcAudio.setChecked(prefs.pcAudio());
        pcAudio.setOnCheckedChangeListener((b, on) -> prefs.setPcAudio(on));

        Shizuku.addRequestPermissionResultListener(shizukuResult);
    }

    @Override
    protected void onDestroy() {
        Shizuku.removeRequestPermissionResultListener(shizukuResult);
        super.onDestroy();
    }

    @Override
    protected void onResume() {
        super.onResume();
        Status.INSTANCE.listen(refresh);
        refresh();
    }

    @Override
    protected void onPause() {
        Status.INSTANCE.unlisten(refresh);
        super.onPause();
    }

    private void refresh() {
        String record = prefs.record();
        if (record.isEmpty()) {
            pcInfo.setText(R.string.no_pc);
        } else {
            try {
                JSONObject info = new JSONObject(Rfphone.recordInfo(record));
                pcInfo.setText(getString(info.optBoolean("paired") ? R.string.pc_paired : R.string.pc_unpaired,
                        info.optString("pcName")));
            } catch (Exception e) {
                pcInfo.setText(R.string.no_pc);
            }
        }
        Status st = Status.INSTANCE;
        state.setText(getString(R.string.state_label, st.state()));
        detail.setText(st.detail());
        detail.setVisibility(st.detail().isEmpty() ? View.GONE : View.VISIBLE);
        log.setText(st.log());
        scroll.post(() -> scroll.fullScroll(View.FOCUS_DOWN));
        connect.setText(CompanionService.isRunning() ? R.string.disconnect : R.string.connect);
    }

    // ---- pairing ----

    private void scan() {
        ScanOptions scan = new ScanOptions()
                .setDesiredBarcodeFormats(ScanOptions.QR_CODE)
                .setBeepEnabled(false)
                .setOrientationLocked(false);
        scan.setPrompt(getString(R.string.scan_prompt));
        startActivityForResult(scan.createScanIntent(this), REQ_SCAN);
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        if (requestCode != REQ_SCAN) {
            super.onActivityResult(requestCode, resultCode, data);
            return;
        }
        String text = ScanIntentResult.parseActivityResult(resultCode, data).getContents();
        if (text != null) {
            importInvite(text);
        } else if (data != null && data.getBooleanExtra(Intents.Scan.MISSING_CAMERA_PERMISSION, false)) {
            Toast.makeText(this, R.string.camera_denied, Toast.LENGTH_LONG).show();
        }
    }

    private void pasteDialog() {
        EditText input = new EditText(this);
        input.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_MULTI_LINE
                | InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS);
        input.setHint(R.string.paste_hint);
        new AlertDialog.Builder(this)
                .setTitle(R.string.paste_title)
                .setView(input)
                .setPositiveButton(android.R.string.ok, (d, w) -> importInvite(input.getText().toString()))
                .setNegativeButton(android.R.string.cancel, null)
                .show();
    }

    private void importInvite(String text) {
        try {
            String invite = Rfphone.parseInvite(text.trim());
            // Re-pairing with the same PC must keep this phone's key.
            prefs.setRecord(Rfphone.mergeRecord(invite, prefs.record()));
            toast(CompanionService.isRunning() ? R.string.paired_reconnect : R.string.paired_saved);
            refresh();
        } catch (Exception e) {
            new AlertDialog.Builder(this)
                    .setTitle(R.string.invalid_code)
                    .setMessage(e.getMessage())
                    .setPositiveButton(android.R.string.ok, null)
                    .show();
        }
    }

    private void forgetDialog() {
        if (prefs.record().isEmpty()) {
            return;
        }
        new AlertDialog.Builder(this)
                .setMessage(R.string.forget_confirm)
                .setPositiveButton(R.string.forget, (d, w) -> {
                    if (CompanionService.isRunning()) {
                        sendService(CompanionService.ACTION_STOP);
                    }
                    prefs.clearRecord();
                    refresh();
                })
                .setNegativeButton(android.R.string.cancel, null)
                .show();
    }

    // ---- connecting ----

    private void toggleConnection() {
        if (CompanionService.isRunning()) {
            sendService(CompanionService.ACTION_STOP);
            return;
        }
        if (prefs.record().isEmpty()) {
            toast(R.string.error_not_paired);
            return;
        }
        if (Build.VERSION.SDK_INT >= 33
                && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS)
                        != PackageManager.PERMISSION_GRANTED) {
            // Optional: without it the connection runs without a visible notification.
            requestPermissions(new String[] {Manifest.permission.POST_NOTIFICATIONS}, REQ_NOTIFICATIONS);
        }
        if (Prefs.MODE_SHIZUKU.equals(prefs.mode())) {
            boolean running;
            try {
                running = Shizuku.pingBinder() && !Shizuku.isPreV11();
            } catch (RuntimeException e) {
                running = false;
            }
            if (running && Shizuku.checkSelfPermission() != PackageManager.PERMISSION_GRANTED) {
                if (Shizuku.shouldShowRequestPermissionRationale()) {
                    toast(R.string.shizuku_denied);
                } else {
                    Shizuku.requestPermission(REQ_SHIZUKU);
                }
                return;
            }
            String problem = ServerLink.shizukuProblem();
            if (problem != null) {
                Toast.makeText(this, problem, Toast.LENGTH_LONG).show();
                return;
            }
        }
        startConnection();
    }

    private void startConnection() {
        Status.INSTANCE.set("starting", "");
        startForegroundService(new Intent(this, CompanionService.class)
                .setAction(CompanionService.ACTION_START));
        connect.setText(R.string.disconnect);
    }

    private void sendService(String action) {
        startService(new Intent(this, CompanionService.class).setAction(action));
    }

    private void toast(int text) {
        Toast.makeText(this, text, Toast.LENGTH_LONG).show();
    }
}
