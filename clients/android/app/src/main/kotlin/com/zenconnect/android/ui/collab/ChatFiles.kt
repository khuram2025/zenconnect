package com.zenconnect.android.ui.collab

import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.net.Uri
import android.provider.OpenableColumns
import android.util.LruCache
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.size
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.unit.dp
import androidx.core.content.FileProvider
import com.zenconnect.core.ApiException
import com.zenconnect.core.collab.Attachment
import com.zenconnect.core.collab.ChatFile
import com.zenconnect.core.collab.CollabStore
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.io.File

const val MAX_FILE_BYTES = 10 * 1024 * 1024

/** Decoded chat images, by file id (downscaled; about 32 MB at most). */
private object ImageCache {
    val cache = object : LruCache<String, ImageBitmap>(32 * 1024 * 1024) {
        override fun sizeOf(key: String, value: ImageBitmap) = value.width * value.height * 4
    }
}

fun decodeScaled(bytes: ByteArray, maxSide: Int): Bitmap? {
    val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
    BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
    if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return null
    var sample = 1
    while (maxOf(bounds.outWidth, bounds.outHeight) / (sample * 2) >= maxSide) sample *= 2
    return BitmapFactory.decodeByteArray(bytes, 0, bytes.size, BitmapFactory.Options().apply { inSampleSize = sample })
}

/** A chat image, fetched with the app's sign-in and cached. */
@Composable
fun ChatImage(store: CollabStore, conversationId: String, file: ChatFile, modifier: Modifier = Modifier) {
    var bmp by remember(file.id) { mutableStateOf(ImageCache.cache.get(file.id)) }
    var failed by remember(file.id) { mutableStateOf(false) }
    LaunchedEffect(file.id) {
        if (bmp != null) return@LaunchedEffect
        val b = withContext(Dispatchers.IO) {
            runCatching { decodeScaled(store.api.download(conversationId, file.id), 1280)?.asImageBitmap() }.getOrNull()
        }
        if (b != null) {
            ImageCache.cache.put(file.id, b)
            bmp = b
        } else {
            failed = true
        }
    }
    val ratio = if ((file.width ?: 0) > 0 && (file.height ?: 0) > 0) (file.width!!.toFloat() / file.height!!).coerceIn(0.5f, 2.5f) else 4f / 3f
    val b = bmp
    if (b != null) {
        Image(b, file.filename, contentScale = ContentScale.Crop, modifier = modifier.aspectRatio((b.width.toFloat() / b.height).coerceIn(0.5f, 2.5f)))
    } else {
        Box(modifier.aspectRatio(ratio).background(MaterialTheme.colorScheme.surfaceVariant), contentAlignment = Alignment.Center) {
            if (!failed) CircularProgressIndicator(Modifier.size(24.dp), strokeWidth = 2.dp)
        }
    }
}

/** Downloads a chat file and opens it in another app. Returns a sentence when that fails. */
suspend fun openChatFile(ctx: Context, store: CollabStore, conversationId: String, f: ChatFile): String? {
    val bytes = try {
        store.api.download(conversationId, f.id)
    } catch (e: ApiException) {
        return e.message ?: "Download failed"
    }
    val out = withContext(Dispatchers.IO) {
        val dir = File(ctx.cacheDir, "chat/${f.id}").apply { mkdirs() }
        File(dir, f.filename.replace(Regex("[\\\\/:*?\"<>|\\x00-\\x1f]"), "_").take(120).ifBlank { "file" }).apply { writeBytes(bytes) }
    }
    val uri = FileProvider.getUriForFile(ctx, "${ctx.packageName}.files", out)
    val view = Intent(Intent.ACTION_VIEW).setDataAndType(uri, f.contentType).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
    return try {
        ctx.startActivity(Intent.createChooser(view, "Open ${f.filename}").addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_GRANT_READ_URI_PERMISSION))
        null
    } catch (e: ActivityNotFoundException) {
        "No app on this phone can open ${f.filename}."
    }
}

/** Reads a file the user picked; refuses files over 10 MB (the server's limit). */
suspend fun readPicked(ctx: Context, uri: Uri): Result<Attachment> = withContext(Dispatchers.IO) {
    runCatching {
        val cr = ctx.contentResolver
        var name = "file"
        var size = -1L
        cr.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE), null, null, null)?.use { c ->
            if (c.moveToFirst()) {
                c.getString(0)?.let { name = it }
                if (!c.isNull(1)) size = c.getLong(1)
            }
        }
        if (size > MAX_FILE_BYTES) error("$name is larger than 10 MB.")
        val bytes = cr.openInputStream(uri)?.use { input ->
            val buf = java.io.ByteArrayOutputStream()
            val chunk = ByteArray(64 * 1024)
            while (true) {
                val n = input.read(chunk)
                if (n < 0) break
                buf.write(chunk, 0, n)
                if (buf.size() > MAX_FILE_BYTES) error("$name is larger than 10 MB.")
            }
            buf.toByteArray()
        } ?: error("Could not read $name.")
        Attachment(name, cr.getType(uri), bytes)
    }
}
