package com.zenconnect.android.phone

import android.content.Context
import android.media.AudioAttributes
import android.media.AudioManager
import android.media.Ringtone
import android.media.RingtoneManager
import android.media.ToneGenerator
import android.os.Build
import android.os.VibrationEffect
import android.os.Vibrator
import android.os.VibratorManager

/** Ringtone + vibration for incoming calls, ringback while the other side rings, keypad tones. */
class Ringer(private val ctx: Context) {
    private var ringtone: Ringtone? = null
    private var ringback: ToneGenerator? = null
    private var dtmf: ToneGenerator? = null
    private val vibrator: Vibrator? = if (Build.VERSION.SDK_INT >= 31) ctx.getSystemService(VibratorManager::class.java)?.defaultVibrator else @Suppress("DEPRECATION") ctx.getSystemService(Vibrator::class.java)
    private val audio = ctx.getSystemService(AudioManager::class.java)

    fun ring() {
        stop()
        val mode = audio?.ringerMode ?: AudioManager.RINGER_MODE_NORMAL
        if (mode == AudioManager.RINGER_MODE_NORMAL) {
            try {
                val uri = RingtoneManager.getActualDefaultRingtoneUri(ctx, RingtoneManager.TYPE_RINGTONE)
                    ?: RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE)
                ringtone = RingtoneManager.getRingtone(ctx, uri)?.apply {
                    audioAttributes = AudioAttributes.Builder()
                        .setUsage(AudioAttributes.USAGE_NOTIFICATION_RINGTONE)
                        .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                        .build()
                    if (Build.VERSION.SDK_INT >= 28) isLooping = true
                    play()
                }
            } catch (_: Exception) {
            }
        }
        if (mode != AudioManager.RINGER_MODE_SILENT) {
            try {
                vibrator?.vibrate(VibrationEffect.createWaveform(longArrayOf(0, 800, 1200), 0))
            } catch (_: Exception) {
            }
        }
    }

    fun ringback() {
        if (ringback != null) return
        try {
            ringback = ToneGenerator(AudioManager.STREAM_VOICE_CALL, 60).apply { startTone(ToneGenerator.TONE_SUP_RINGTONE) }
        } catch (_: Exception) {
        }
    }

    fun dtmfTone(d: Char) {
        val tone = when (d) {
            in '0'..'9' -> ToneGenerator.TONE_DTMF_0 + (d - '0')
            '*' -> ToneGenerator.TONE_DTMF_S
            '#' -> ToneGenerator.TONE_DTMF_P
            else -> return
        }
        try {
            if (dtmf == null) dtmf = ToneGenerator(AudioManager.STREAM_VOICE_CALL, 40)
            dtmf?.startTone(tone, 120)
        } catch (_: Exception) {
        }
    }

    fun stop() {
        try { ringtone?.stop() } catch (_: Exception) {}
        ringtone = null
        try { ringback?.stopTone(); ringback?.release() } catch (_: Exception) {}
        ringback = null
        try { vibrator?.cancel() } catch (_: Exception) {}
    }
}

object AudioRoutes {
    /** Speaker on/off when Telecom is not routing audio for us. */
    fun setSpeaker(audio: AudioManager?, on: Boolean) {
        audio ?: return
        if (Build.VERSION.SDK_INT >= 31) {
            if (on) {
                audio.availableCommunicationDevices.firstOrNull { it.type == android.media.AudioDeviceInfo.TYPE_BUILTIN_SPEAKER }
                    ?.let { audio.setCommunicationDevice(it) }
            } else audio.clearCommunicationDevice()
        } else {
            @Suppress("DEPRECATION")
            audio.isSpeakerphoneOn = on
        }
    }
}
