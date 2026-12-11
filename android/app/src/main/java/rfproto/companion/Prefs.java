package rfproto.companion;

import android.content.Context;
import android.content.SharedPreferences;

/**
 * App settings. The PC record holds the pairing key, so it stays in private
 * storage and is excluded from backups (see the manifest).
 */
final class Prefs {
    static final String MODE_SHIZUKU = "shizuku";
    static final String MODE_ROOT = "root";

    private final SharedPreferences sp;

    Prefs(Context context) {
        sp = context.getSharedPreferences("rfproto", Context.MODE_PRIVATE);
    }

    /** This phone's stable identity, created on first use. */
    synchronized String deviceId() throws Exception {
        String id = sp.getString("deviceId", null);
        if (id == null) {
            id = rfphone.Rfphone.newDeviceID();
            sp.edit().putString("deviceId", id).apply();
        }
        return id;
    }

    String record() {
        return sp.getString("record", "");
    }

    void setRecord(String record) {
        sp.edit().putString("record", record).apply();
    }

    void clearRecord() {
        sp.edit().remove("record").apply();
    }

    String mode() {
        return sp.getString("mode", MODE_SHIZUKU);
    }

    void setMode(String mode) {
        sp.edit().putString("mode", mode).apply();
    }

    /** Whether phone sound is sent to the PC (which mutes media on the phone meanwhile). */
    boolean pcAudio() {
        return sp.getBoolean("pcAudio", true);
    }

    void setPcAudio(boolean on) {
        sp.edit().putBoolean("pcAudio", on).apply();
    }
}
