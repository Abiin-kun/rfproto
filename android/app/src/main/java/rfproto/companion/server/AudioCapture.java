package rfproto.companion.server;

import android.annotation.SuppressLint;
import android.annotation.TargetApi;
import android.content.Context;
import android.media.AudioFormat;
import android.media.AudioRecord;
import android.media.MediaCodec;
import android.media.MediaCodecList;
import android.media.MediaFormat;
import android.media.MediaRecorder;
import android.os.Build;

import java.io.IOException;
import java.nio.ByteBuffer;

/**
 * Captures what the phone plays (REMOTE_SUBMIX, which also silences the
 * phone's own speaker while it runs) and encodes it as 48 kHz stereo Opus.
 */
final class AudioCapture {
    private static final int RATE = 48000;
    private static final int CHANNELS = 2;
    private static final int CHUNK = RATE / 50 * CHANNELS * 2; // 20 ms of 16-bit PCM

    interface Sink {
        void packet(byte[] data, int len) throws IOException;

        void failed(String message);
    }

    /** null if audio can be captured here, else why not. */
    static String unavailableReason() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) {
            return "streaming phone audio needs Android 12 or newer";
        }
        MediaFormat f = MediaFormat.createAudioFormat(MediaFormat.MIMETYPE_AUDIO_OPUS, RATE, CHANNELS);
        if (new MediaCodecList(MediaCodecList.REGULAR_CODECS).findEncoderForFormat(f) == null) {
            return "this phone has no Opus encoder";
        }
        return null;
    }

    private final Context attribution;
    private final Sink sink;
    private volatile boolean running;
    private Thread thread;

    /** attribution must name a uid and package allowed to capture audio output. */
    AudioCapture(Context attribution, Sink sink) {
        this.attribution = attribution;
        this.sink = sink;
    }

    void start() {
        running = true;
        thread = new Thread(this::run, "rf-audio");
        thread.start();
    }

    void stop() {
        running = false;
        if (thread != null) {
            try {
                thread.join(1000);
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
            }
        }
    }

    // Runs only in the privileged server, which holds RECORD_AUDIO and
    // CAPTURE_AUDIO_OUTPUT (REMOTE_SUBMIX needs the latter); only started on
    // Android 12+ (see unavailableReason).
    @TargetApi(Build.VERSION_CODES.S)
    @SuppressLint({"MissingPermission", "WrongConstant"})
    private void run() {
        AudioRecord record = null;
        MediaCodec codec = null;
        try {
            AudioFormat format = new AudioFormat.Builder()
                    .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                    .setSampleRate(RATE)
                    .setChannelMask(AudioFormat.CHANNEL_IN_STEREO)
                    .build();
            int min = AudioRecord.getMinBufferSize(RATE, AudioFormat.CHANNEL_IN_STEREO,
                    AudioFormat.ENCODING_PCM_16BIT);
            record = new AudioRecord.Builder()
                    .setAudioSource(MediaRecorder.AudioSource.REMOTE_SUBMIX)
                    .setAudioFormat(format)
                    .setBufferSizeInBytes(Math.max(min, 0) + CHUNK * 8)
                    .setContext(attribution)
                    .build();
            if (record.getState() != AudioRecord.STATE_INITIALIZED) {
                throw new IllegalStateException("the audio recorder did not initialize");
            }
            MediaFormat opus = MediaFormat.createAudioFormat(MediaFormat.MIMETYPE_AUDIO_OPUS, RATE,
                    CHANNELS);
            opus.setInteger(MediaFormat.KEY_BIT_RATE, 128_000);
            String name = new MediaCodecList(MediaCodecList.REGULAR_CODECS).findEncoderForFormat(opus);
            if (name == null) {
                throw new IllegalStateException("this phone has no Opus encoder");
            }
            codec = MediaCodec.createByCodecName(name);
            codec.configure(opus, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE);
            codec.start();
            record.startRecording();
            if (record.getRecordingState() != AudioRecord.RECORDSTATE_RECORDING) {
                throw new IllegalStateException("audio capture did not start");
            }
            loop(record, codec);
        } catch (IOException e) {
            // The app is gone; nothing to report to.
        } catch (RuntimeException e) {
            if (running) {
                sink.failed("phone audio capture failed: " + e.getMessage());
            }
        } finally {
            running = false;
            if (record != null) {
                try {
                    record.stop();
                } catch (IllegalStateException ignored) {
                    // Never started.
                }
                record.release();
            }
            if (codec != null) {
                try {
                    codec.stop();
                } catch (IllegalStateException ignored) {
                    // Never started.
                }
                codec.release();
            }
        }
    }

    private void loop(AudioRecord record, MediaCodec codec) throws IOException {
        byte[] pcm = new byte[CHUNK];
        byte[] out = new byte[4096];
        MediaCodec.BufferInfo info = new MediaCodec.BufferInfo();
        long frames = 0;
        while (running) {
            int n = 0;
            while (n < CHUNK && running) {
                int r = record.read(pcm, n, CHUNK - n);
                if (r < 0) {
                    throw new IllegalStateException("audio read error " + r);
                }
                n += r;
            }
            int off = 0;
            while (off < n && running) {
                int in = codec.dequeueInputBuffer(10_000);
                if (in >= 0) {
                    ByteBuffer buf = codec.getInputBuffer(in);
                    int len = Math.min(n - off, buf.capacity());
                    buf.clear();
                    buf.put(pcm, off, len);
                    codec.queueInputBuffer(in, 0, len, frames * 1_000_000L / RATE, 0);
                    frames += len / (CHANNELS * 2);
                    off += len;
                }
                out = drain(codec, info, out);
            }
        }
    }

    private byte[] drain(MediaCodec codec, MediaCodec.BufferInfo info, byte[] out) throws IOException {
        for (;;) {
            int index = codec.dequeueOutputBuffer(info, 0);
            if (index < 0) {
                return out;
            }
            ByteBuffer buf = codec.getOutputBuffer(index);
            // Codec config (OpusHead and pre-skip) is not an audio packet.
            if (buf != null && info.size > 0 && (info.flags & MediaCodec.BUFFER_FLAG_CODEC_CONFIG) == 0) {
                if (out.length < info.size) {
                    out = new byte[info.size];
                }
                buf.position(info.offset).limit(info.offset + info.size);
                buf.get(out, 0, info.size);
                sink.packet(out, info.size);
            }
            codec.releaseOutputBuffer(index, false);
        }
    }
}
