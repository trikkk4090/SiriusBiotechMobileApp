package ru.sirius.biotech

import android.content.Context
import android.content.ClipData
import android.content.Intent
import android.graphics.BitmapFactory
import android.media.AudioAttributes
import android.media.MediaPlayer
import android.net.Uri
import android.view.SurfaceHolder
import android.view.SurfaceView
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.AudioFile
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.Image
import androidx.compose.material.icons.filled.VideoFile
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.core.content.FileProvider
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext
import java.io.File
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.util.UUID

private const val CHAT_MEDIA_LIMIT = 10_000_000L

internal enum class ChatMediaKind(val label: String, val extensions: Map<String, String>) {
    Photo("Фото", mapOf("image/jpeg" to "jpg", "image/png" to "png", "image/webp" to "webp")),
    Video("Видео", mapOf("video/mp4" to "mp4", "video/webm" to "webm")),
    Audio("Аудио", mapOf(
        "audio/mpeg" to "mp3", "audio/mp4" to "m4a", "audio/aac" to "aac",
        "audio/ogg" to "ogg", "audio/wav" to "wav", "audio/webm" to "webm",
    ));

    companion object {
        fun fromMimeType(mimeType: String?) = mimeType?.let { type -> entries.firstOrNull { type in it.extensions } }
        val acceptedMimeTypes = entries.flatMap { it.extensions.keys }.toTypedArray()
    }
}

internal data class ChatUpload(val file: File, val mimeType: String)
internal class ChatMediaException(message: String) : IOException(message)

internal fun ChatMessage.attachmentName(): String {
    val extension = mediaType?.let { ChatMediaKind.fromMimeType(it)?.extensions?.get(it) } ?: "bin"
    return "sirius-$id.$extension"
}

internal suspend fun openChatAudio(context: Context, repository: ChatRepository, message: ChatMessage) {
    val mimeType = checkNotNull(message.mediaType)
    val dir = File(context.cacheDir, "chat-share")
    val share = File(dir, UUID.randomUUID().toString())
    val file = File(share, message.attachmentName())
    try {
        withContext(Dispatchers.IO) {
            if (!dir.isDirectory && !dir.mkdirs()) throw IOException("Cannot create share cache")
            val expiry = System.currentTimeMillis() - 24 * 60 * 60 * 1000L
            dir.listFiles()?.filter { it.lastModified() < expiry }?.forEach { expired ->
                expired.listFiles()?.forEach { it.delete() }
                expired.delete()
            }
            if (!share.mkdir()) throw IOException("Cannot prepare shared audio")
            repository.downloadMedia(message.id, mimeType, file)
        }
        val uri = FileProvider.getUriForFile(context, "${context.packageName}.chatfiles", file)
        val view = Intent(Intent.ACTION_VIEW).apply {
            setDataAndType(uri, mimeType)
            clipData = ClipData.newRawUri(message.attachmentName(), uri)
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        }
        context.startActivity(Intent.createChooser(view, "Открыть с помощью…"))
    } catch (error: Exception) {
        file.delete()
        share.delete()
        throw error
    }
}

internal suspend fun InputStream.copyChatMediaTo(output: OutputStream) {
    val buffer = ByteArray(DEFAULT_BUFFER_SIZE)
    var total = 0L
    while (true) {
        currentCoroutineContext().ensureActive()
        val count = read(buffer)
        if (count < 0) break
        total += count
        if (total > CHAT_MEDIA_LIMIT) throw ChatMediaException("Размер файла превышает 10 МБ.")
        output.write(buffer, 0, count)
    }
    if (total == 0L) throw ChatMediaException("Файл пуст.")
}

internal suspend fun prepareChatUpload(context: Context, uri: Uri): ChatUpload {
    val file = File(context.cacheDir, "chat-upload-${UUID.randomUUID()}")
    try {
        return withContext(Dispatchers.IO) {
            val resolver = context.contentResolver
            val mimeType = resolver.getType(uri)?.lowercase()
            if (mimeType == null || ChatMediaKind.fromMimeType(mimeType) == null) {
                throw ChatMediaException("Этот формат файла не поддерживается.")
            }
            val input = resolver.openInputStream(uri) ?: throw IOException("Cannot open attachment")
            input.use { file.outputStream().use { output -> input.copyChatMediaTo(output) } }
            ChatUpload(file, mimeType)
        }
    } catch (error: Exception) {
        file.delete()
        throw error
    }
}

@Composable
internal fun ChatMediaIcon(kind: ChatMediaKind, tint: Color) {
    val icon = when (kind) {
        ChatMediaKind.Photo -> Icons.Default.Image
        ChatMediaKind.Video -> Icons.Default.VideoFile
        ChatMediaKind.Audio -> Icons.Default.AudioFile
    }
    Icon(icon, contentDescription = null, tint = tint)
}

@Composable
internal fun ChatMediaDialog(
    message: ChatMessage,
    kind: ChatMediaKind,
    repository: ChatRepository,
    onClose: () -> Unit,
    onSave: () -> Unit,
    onSessionExpired: () -> Unit,
) {
    val context = LocalContext.current
    val file = remember(message.id) { File(context.cacheDir, "chat-view-${UUID.randomUUID()}") }
    var loaded by remember(file) { mutableStateOf(false) }
    var image by remember(file) { mutableStateOf<ImageBitmap?>(null) }
    var loadError by remember(file) { mutableStateOf<String?>(null) }
    var playbackError by remember(file) { mutableStateOf(false) }
    var attempt by remember(file) { mutableIntStateOf(0) }
    DisposableEffect(file) { onDispose { file.delete() } }
    LaunchedEffect(file, attempt) {
        try {
            repository.downloadMedia(message.id, checkNotNull(message.mediaType), file)
            if (kind == ChatMediaKind.Photo) image = withContext(Dispatchers.IO) { decodeChatImage(file) }
            loaded = true
        } catch (error: CancellationException) {
            file.delete()
            throw error
        } catch (error: Exception) {
            if ((error as? ApiException)?.status == 401) onSessionExpired()
            else loadError = "Не удалось открыть вложение."
        }
    }

    Dialog(onDismissRequest = onClose, properties = DialogProperties(usePlatformDefaultWidth = false)) {
        Column(Modifier.fillMaxSize().background(Canvas).safeDrawingPadding()) {
            Row(
                Modifier.fillMaxWidth().padding(start = 20.dp, end = 8.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(kind.label, Modifier.weight(1f), style = MaterialTheme.typography.titleLarge, color = Ink)
                TextButton(onClick = onSave) { Text("Скачать") }
                IconButton(onClick = onClose) { Icon(Icons.Default.Close, "Закрыть вложение", tint = Ink) }
            }
            Box(Modifier.fillMaxWidth().weight(1f).padding(12.dp), contentAlignment = Alignment.Center) {
                when {
                    loadError != null -> Column(horizontalAlignment = Alignment.CenterHorizontally) {
                        Text(loadError.orEmpty(), color = Ink)
                        TextButton(onClick = { loadError = null; attempt++ }) { Text("Повторить") }
                    }
                    playbackError -> Text("Устройство не может воспроизвести этот файл.", color = Ink)
                    !loaded -> CircularProgressIndicator(color = Teal)
                    kind == ChatMediaKind.Photo -> image?.let {
                        Image(it, "Вложенное фото", Modifier.fillMaxSize(), contentScale = ContentScale.Fit)
                    }
                    kind == ChatMediaKind.Video -> ChatVideo(file) { playbackError = true }
                    else -> Unit
                }
            }
        }
    }
}

internal fun decodeChatImage(file: File, maxSide: Int = 2048): ImageBitmap {
    val options = BitmapFactory.Options().apply { inJustDecodeBounds = true }
    BitmapFactory.decodeFile(file.path, options)
    options.inJustDecodeBounds = false
    options.inSampleSize = 1
    while (maxOf(options.outWidth, options.outHeight) / options.inSampleSize > maxSide) options.inSampleSize *= 2
    return BitmapFactory.decodeFile(file.path, options)?.asImageBitmap()
        ?: throw IOException("Cannot decode attachment")
}

@Composable
internal fun ChatPhotoThumbnail(message: ChatMessage, repository: ChatRepository, onOpen: () -> Unit) {
    var bitmap by remember(message.id) { mutableStateOf<ImageBitmap?>(null) }
    var failed by remember(message.id) { mutableStateOf(false) }
    var attempt by remember(message.id) { mutableIntStateOf(0) }
    LaunchedEffect(message.id, repository, attempt) {
        try {
            bitmap = repository.thumbnail(message)
        } catch (error: CancellationException) {
            throw error
        } catch (_: Exception) {
            failed = true
        }
    }
    val preview = bitmap
    if (preview == null) {
        Box(Modifier.width(232.dp).height(150.dp).background(Canvas), contentAlignment = Alignment.Center) {
            if (failed) TextButton(onClick = { failed = false; attempt++ }) { Text("Загрузить фото") }
            else CircularProgressIndicator(Modifier.size(24.dp), color = Teal, strokeWidth = 2.dp)
        }
    } else {
        val ratio = (preview.width.toFloat() / preview.height).coerceIn(0.8f, 2f)
        Image(
            preview, "Фото в чате",
            Modifier.width(232.dp).aspectRatio(ratio).clickable(onClickLabel = "Открыть фото", onClick = onOpen),
            contentScale = ContentScale.Fit,
        )
    }
}

@Composable
private fun ChatVideo(file: File, onError: () -> Unit) {
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    var engine by remember(file) { mutableStateOf<MediaPlayer?>(null) }
    var surface by remember(file) { mutableStateOf<SurfaceHolder?>(null) }
    var ready by remember(file) { mutableStateOf(false) }
    var playing by remember(file) { mutableStateOf(false) }
    var started by remember(file) { mutableStateOf(false) }
    var aspect by remember(file) { mutableFloatStateOf(16f / 9f) }
    var duration by remember(file) { mutableIntStateOf(0) }
    var position by remember(file) { mutableIntStateOf(0) }
    var scrub by remember(file) { mutableStateOf<Float?>(null) }
    val reportError by rememberUpdatedState(onError)

    DisposableEffect(file, lifecycle) {
        val player = MediaPlayer()
        engine = player
        player.setAudioAttributes(AudioAttributes.Builder()
            .setUsage(AudioAttributes.USAGE_MEDIA).setContentType(AudioAttributes.CONTENT_TYPE_MOVIE).build())
        player.setOnVideoSizeChangedListener { _, width, height ->
            if (width > 0 && height > 0) aspect = width.toFloat() / height
        }
        player.setOnPreparedListener {
            duration = it.duration
            ready = true
        }
        player.setOnCompletionListener {
            position = duration
            playing = false
        }
        player.setOnErrorListener { _, _, _ -> reportError(); true }
        val observer = LifecycleEventObserver { _, event ->
            if (event == Lifecycle.Event.ON_STOP && playing) {
                player.pause()
                playing = false
            }
        }
        lifecycle.addObserver(observer)
        try {
            player.setDataSource(file.absolutePath)
            player.prepareAsync()
        } catch (_: Exception) {
            reportError()
        }
        onDispose {
            lifecycle.removeObserver(observer)
            player.release()
        }
    }
    LaunchedEffect(engine, surface, ready) {
        val player = engine ?: return@LaunchedEffect
        player.setDisplay(surface)
        if (surface != null && ready && !started && lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED)) {
            player.start()
            started = true
            playing = true
        }
    }
    LaunchedEffect(engine, playing) {
        while (playing) {
            position = engine?.currentPosition ?: break
            delay(250)
        }
    }

    Column(Modifier.fillMaxSize(), horizontalAlignment = Alignment.CenterHorizontally) {
        BoxWithConstraints(
            Modifier.weight(1f).fillMaxWidth().background(Color.Black),
            contentAlignment = Alignment.Center,
        ) {
            val width = minOf(maxWidth, maxHeight * aspect)
            AndroidView(
                modifier = Modifier.size(width, width / aspect),
                factory = { context ->
                    SurfaceView(context).apply {
                        holder.addCallback(object : SurfaceHolder.Callback {
                            override fun surfaceCreated(holder: SurfaceHolder) { surface = holder }
                            override fun surfaceChanged(holder: SurfaceHolder, format: Int, width: Int, height: Int) = Unit
                            override fun surfaceDestroyed(holder: SurfaceHolder) { if (surface === holder) surface = null }
                        })
                    }
                },
            )
            if (!ready) CircularProgressIndicator(color = Mint)
        }
        if (ready && duration > 0) {
            Slider(
                value = scrub ?: position.toFloat().coerceIn(0f, duration.toFloat()),
                onValueChange = { scrub = it },
                onValueChangeFinished = {
                    scrub?.let { engine?.seekTo(it.toInt()); position = it.toInt() }
                    scrub = null
                },
                valueRange = 0f..duration.toFloat(),
                modifier = Modifier.fillMaxWidth().padding(horizontal = 8.dp),
            )
        }
        Button(enabled = ready, onClick = {
            val player = engine ?: return@Button
            if (playing) player.pause() else player.start()
            started = true
            playing = !playing
        }, modifier = Modifier.padding(vertical = 8.dp)) {
            Text(if (playing) "Пауза" else "Воспроизвести")
        }
    }
}
