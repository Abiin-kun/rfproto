package rfproto.companion;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.graphics.drawable.Drawable;
import android.os.Build;
import android.os.Bundle;
import android.view.KeyEvent;
import android.view.View;
import android.view.ViewGroup;
import android.widget.BaseAdapter;
import android.widget.GridView;
import android.widget.ImageView;
import android.widget.TextView;
import android.widget.Toast;
import android.window.OnBackInvokedDispatcher;

import java.util.ArrayList;
import java.util.List;

/**
 * The launcher shown on the PC's desktop display. Apps it starts open on the
 * same display; the privileged server starts them, because an ordinary app may
 * not launch other apps onto a virtual display.
 */
public final class DesktopActivity extends Activity {
    private final List<PhoneInfo.App> apps = new ArrayList<>();
    private final List<Drawable> icons = new ArrayList<>();
    private Adapter adapter;

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        setContentView(R.layout.activity_desktop);
        GridView grid = findViewById(R.id.grid);
        adapter = new Adapter();
        grid.setAdapter(adapter);
        grid.setOnItemClickListener((parent, view, position, id) -> launch(apps.get(position)));
        if (Build.VERSION.SDK_INT >= 33) {
            // The desktop is the bottom of this display; back must not close it.
            getOnBackInvokedDispatcher().registerOnBackInvokedCallback(
                    OnBackInvokedDispatcher.PRIORITY_DEFAULT, () -> { });
        }
    }

    @Override
    protected void onResume() {
        super.onResume();
        new Thread(() -> {
            List<PhoneInfo.App> list = PhoneInfo.apps(this);
            List<Drawable> drawables = new ArrayList<>();
            for (PhoneInfo.App a : list) {
                drawables.add(a.info.getBadgedIcon(0));
            }
            runOnUiThread(() -> {
                apps.clear();
                apps.addAll(list);
                icons.clear();
                icons.addAll(drawables);
                adapter.notifyDataSetChanged();
            });
        }, "rf-desktop-apps").start();
    }

    // Android 11-15 (and apps not opted in to predictive back) still deliver
    // back as a key; Android 16 uses the callback registered in onCreate.
    @SuppressLint("GestureBackNavigation")
    @Override
    public boolean dispatchKeyEvent(KeyEvent event) {
        if (event.getKeyCode() == KeyEvent.KEYCODE_BACK) {
            return true;
        }
        return super.dispatchKeyEvent(event);
    }

    private void launch(PhoneInfo.App app) {
        if (!CompanionService.launchOnDisplay(getDisplay().getDisplayId(), app.cmp, app.userId)) {
            Toast.makeText(this, R.string.desktop_not_connected, Toast.LENGTH_SHORT).show();
        }
    }

    private final class Adapter extends BaseAdapter {
        @Override
        public int getCount() {
            return apps.size();
        }

        @Override
        public Object getItem(int position) {
            return apps.get(position);
        }

        @Override
        public long getItemId(int position) {
            return position;
        }

        @Override
        public View getView(int position, View convert, ViewGroup parent) {
            View v = convert != null ? convert
                    : getLayoutInflater().inflate(R.layout.item_app, parent, false);
            ((ImageView) v.findViewById(R.id.icon)).setImageDrawable(icons.get(position));
            ((TextView) v.findViewById(R.id.label)).setText(apps.get(position).name);
            return v;
        }
    }
}
