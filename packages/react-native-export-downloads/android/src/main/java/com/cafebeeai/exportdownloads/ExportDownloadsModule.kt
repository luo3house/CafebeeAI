package com.cafebeeai.exportdownloads

import android.Manifest
import android.content.ContentUris
import android.content.ContentValues
import android.content.pm.PackageManager
import android.media.MediaScannerConnection
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.provider.MediaStore
import android.util.Log
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import org.json.JSONObject
import java.io.File

/**
 * Copy a file from the app sandbox into the device's public Download directory.
 *
 * Two write paths, chosen by API level:
 * - Android 10+ (API 29+, scoped storage): MediaStore.Downloads. Insert with IS_PENDING=1, stream the bytes,
 *   clear IS_PENDING. Needs NO permission at all.
 * - Android 8/9 (API 26-28): plain file copy into Environment.DIRECTORY_DOWNLOADS, which needs the legacy
 *   WRITE_EXTERNAL_STORAGE permission (requested JS-side; the manifest caps it at maxSdkVersion 28), then
 *   MediaScannerConnection registers the file so the system Downloads app sees it.
 *
 * Name conflicts are resolved HERE, not by the caller, because MediaStore's own uniquifying is opaque:
 * - "overwrite": delete existing same-name entries in the Download ROOT first, then write.
 *   On Android 10+ this only works for entries this app owns; deleting another app's entry throws
 *   SecurityException, which is reported as a plain error (the UI already offers "Keep both" as the way out).
 * - "keepBoth": pick the first free "name (n).ext" and write under that name.
 *
 * Only the Download ROOT is used (no subfolders): that keeps hasFile/overwrite/keepBoth a single flat namespace.
 * Every rejection message is en-US (rule 14): our own throws carry crafted copy, and anything unexpected is
 * reported with a fixed generic message (raw OS messages may be localized).
 */
class ExportDownloadsModule(reactContext: ReactApplicationContext) : NativeExportDownloadsSpec(reactContext) {

    override fun hasFile(name: String?, promise: Promise?) {
        try {
            promise?.resolve(taken(sanitizeName(name ?: "")))
        } catch (t: Throwable) {
            Log.w(TAG, "hasFile failed", t)
            promise?.resolve(false)
        }
    }

    override fun exportFile(sourcePath: String?, name: String?, mime: String?, mode: String?, promise: Promise?) {
        try {
            val src = File(sourcePath ?: "")
            if (!src.exists() || !src.isFile) {
                promise?.reject(E_NOT_FOUND, "The file no longer exists.")
                return
            }
            val desired = sanitizeName(name ?: src.name)
            if (desired.isEmpty()) {
                promise?.reject(E_INVALID, "The file name is empty.")
                return
            }
            val type = if (mime.isNullOrEmpty()) "application/octet-stream" else mime
            val overwrite = mode == "overwrite"

            val result = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                writeViaMediaStore(src, desired, type, overwrite)
            } else {
                writeViaFile(src, desired, type, overwrite)
            }
            promise?.resolve(result.toString())
        } catch (t: IllegalStateException) {
            // Our own failures, already en-US ("The system could not create the download entry." etc.)
            promise?.reject(E_FAILED, t.message ?: GENERIC_FAILURE)
        } catch (t: SecurityException) {
            // Our own denials (permission missing / target write-protected / foreign entry), all en-US
            Log.w(TAG, "exportFile denied", t)
            promise?.reject(E_DENIED, t.message ?: GENERIC_DENIED)
        } catch (t: Throwable) {
            Log.e(TAG, "exportFile failed", t)
            promise?.reject(E_FAILED, GENERIC_FAILURE)
        }
    }

    // ---- Android 10+ : MediaStore ----

    private fun writeViaMediaStore(src: File, desired: String, mime: String, overwrite: Boolean): JSONObject {
        val resolver = reactApplicationContext.contentResolver
        val collection = MediaStore.Downloads.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY)
        val finalName = if (overwrite) {
            deleteRootEntries(desired)
            desired
        } else {
            freeName(desired)
        }

        val values = ContentValues().apply {
            put(MediaStore.MediaColumns.DISPLAY_NAME, finalName)
            put(MediaStore.MediaColumns.MIME_TYPE, mime)
            put(MediaStore.MediaColumns.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS)
            put(MediaStore.MediaColumns.IS_PENDING, 1)
        }
        val uri = resolver.insert(collection, values)
            ?: throw IllegalStateException("The system could not create the download entry.")
        try {
            val out = resolver.openOutputStream(uri, "w")
                ?: throw IllegalStateException("The system refused to open the download for writing.")
            out.use { stream -> src.inputStream().use { input -> input.copyTo(stream) } }
            val done = ContentValues().apply { put(MediaStore.MediaColumns.IS_PENDING, 0) }
            resolver.update(uri, done, null, null)
        } catch (t: Throwable) {
            // Never leave a half-written pending row behind.
            try {
                resolver.delete(uri, null, null)
            } catch (ignored: Throwable) {
                // best effort
            }
            throw t
        }
        return JSONObject()
            .put("name", finalName)
            .put("renamed", finalName != desired)
            .put("uri", uri.toString())
    }

    /** _IDs of Download-root rows carrying exactly this display name (empty when none). */
    private fun rootEntries(name: String): List<Long> {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q || name.isEmpty()) return emptyList()
        val resolver = reactApplicationContext.contentResolver
        val collection = MediaStore.Downloads.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY)
        val projection = arrayOf(MediaStore.MediaColumns._ID, MediaStore.MediaColumns.RELATIVE_PATH)
        val ids = mutableListOf<Long>()
        resolver.query(
            collection,
            projection,
            "${MediaStore.MediaColumns.DISPLAY_NAME} = ?",
            arrayOf(name),
            null,
        )?.use { cursor ->
            val idCol = cursor.getColumnIndexOrThrow(MediaStore.MediaColumns._ID)
            val pathCol = cursor.getColumnIndex(MediaStore.MediaColumns.RELATIVE_PATH)
            while (cursor.moveToNext()) {
                val rel = if (pathCol >= 0) cursor.getString(pathCol) else null
                // Root of Download only: "Download" or "Download/" (a subfolder means a different name space)
                val inRoot = rel.isNullOrEmpty() || rel.trimEnd('/') == Environment.DIRECTORY_DOWNLOADS
                if (inRoot) ids.add(cursor.getLong(idCol))
            }
        }
        return ids
    }

    /** Root of Download on API<29 is a plain directory. */
    private fun legacyRoot(): File = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS)

    private fun freeName(desired: String): String {
        var candidate = desired
        var n = 1
        while (taken(candidate)) {
            candidate = suffixed(desired, n)
            n++
            if (n > 9999) throw IllegalStateException("Too many files with this name in Downloads.")
        }
        return candidate
    }

    private fun taken(name: String): Boolean =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) rootEntries(name).isNotEmpty()
        else File(legacyRoot(), name).exists()

    private fun deleteRootEntries(name: String) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            val resolver = reactApplicationContext.contentResolver
            val collection = MediaStore.Downloads.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY)
            for (id in rootEntries(name)) {
                val uri = ContentUris.withAppendedId(collection, id)
                try {
                    resolver.delete(uri, null, null)
                } catch (t: SecurityException) {
                    // Scoped storage: an entry contributed by another app cannot be replaced by us.
                    throw SecurityException(CANNOT_REPLACE_FOREIGN.format(name))
                }
            }
        } else {
            val f = File(legacyRoot(), name)
            if (f.exists() && !f.delete()) throw SecurityException(CANNOT_REPLACE.format(name))
        }
    }

    // ---- Android 8/9 : plain file copy ----

    private fun writeViaFile(src: File, desired: String, mime: String, overwrite: Boolean): JSONObject {
        val ctx = reactApplicationContext
        if (ctx.checkSelfPermission(Manifest.permission.WRITE_EXTERNAL_STORAGE) != PackageManager.PERMISSION_GRANTED) {
            throw SecurityException("Storage permission is required to export to Downloads.")
        }
        val root = legacyRoot()
        if (!root.exists() && !root.mkdirs()) throw IllegalStateException("The Download folder is not available.")
        val finalName = if (overwrite) {
            val existing = File(root, desired)
            if (existing.exists() && !existing.delete()) throw SecurityException(CANNOT_REPLACE.format(desired))
            desired
        } else {
            freeName(desired)
        }
        val dest = File(root, finalName)
        try {
            src.inputStream().use { input -> dest.outputStream().use { out -> input.copyTo(out) } }
        } catch (t: Throwable) {
            // Never leave a half-written file behind.
            try {
                dest.delete()
            } catch (ignored: Throwable) {
                // best effort
            }
            throw t
        }
        // Register with the media scanner so the system Downloads app lists the new file immediately.
        try {
            MediaScannerConnection.scanFile(ctx, arrayOf(dest.absolutePath), arrayOf(mime), null)
        } catch (t: Throwable) {
            Log.w(TAG, "media scan failed (the file is written anyway)", t)
        }
        return JSONObject()
            .put("name", finalName)
            .put("renamed", finalName != desired)
            .put("uri", Uri.fromFile(dest).toString())
    }

    /** Keep MediaStore/FileSystem name policy sane: no path separators, no control chars. */
    private fun sanitizeName(raw: String): String =
        raw.replace('/', '_').replace('\\', '_').replace("\u0000", "").trim()

    /** "report.pdf" + 1 -> "report (1).pdf" */
    private fun suffixed(name: String, n: Int): String {
        val dot = name.lastIndexOf('.')
        return if (dot > 0) name.substring(0, dot) + " ($n)" + name.substring(dot) else "$name ($n)"
    }

    companion object {
        private const val TAG = "ExportDownloads"
        private const val E_NOT_FOUND = "export_source_missing"
        private const val E_INVALID = "export_invalid_name"
        private const val E_DENIED = "export_permission_denied"
        private const val E_FAILED = "export_failed"
        private const val GENERIC_FAILURE = "Export to Downloads failed."
        private const val GENERIC_DENIED = "Cannot replace the existing file. Choose \"Keep both\" instead."
        private const val CANNOT_REPLACE = "Cannot replace \"%s\". Choose \"Keep both\" instead."
        private const val CANNOT_REPLACE_FOREIGN = "Cannot replace \"%s\": it was created by another app. Choose \"Keep both\" instead."
    }
}