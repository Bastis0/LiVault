package de.mertinkat.livault.plugin

import android.app.Activity
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.hardware.biometrics.BiometricManager
import android.hardware.biometrics.BiometricPrompt
import android.net.Uri
import android.os.CancellationSignal
import android.os.Environment
import android.provider.MediaStore
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyPermanentlyInvalidatedException
import android.security.keystore.KeyProperties
import android.util.Base64
import androidx.activity.result.ActivityResult
import app.tauri.annotation.ActivityCallback
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import java.io.File
import java.io.InputStream
import java.io.OutputStream
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

@InvokeArg
class KeyArgs {
    lateinit var key: String
}

@InvokeArg
class SaveArgs {
    lateinit var filename: String
    lateinit var bodyB64: String
}

@InvokeArg
class ExportDocArgs {
    lateinit var displayName: String
    lateinit var sourcePath: String
}

@InvokeArg
class UrlArgs {
    lateinit var url: String
}

@InvokeArg
class HttpArgs {
    lateinit var method: String
    lateinit var url: String
    // JSON array of [name, value] pairs (kept as text: simplest to parse reliably).
    lateinit var headersJson: String
    var bodyB64: String? = null
    var timeoutMs: Long = 20000
}

@InvokeArg
class ValueArgs {
    lateinit var value: String
}

@InvokeArg
class EnabledArgs {
    var enabled: Boolean = false
}

@InvokeArg
class SetArgs {
    lateinit var key: String
    lateinit var value: String
}

/**
 * Android helpers for LiVault: Keystore-backed secret storage, saving files to the
 * public Downloads folder and SAF document export/restore for backups.
 *
 * Secret storage: every value is encrypted with an AES-256-GCM key that
 * lives in the Android Keystore (hardware backed where the device has it) and stored
 * as base64(iv + ciphertext) in app-private SharedPreferences. The key never leaves
 * the Keystore; the device lock state is not required, like the desktop keyrings.
 */
@TauriPlugin
class LiVaultPlugin(private val activity: Activity) : Plugin(activity) {

    private val prefs by lazy {
        activity.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
    }

    private fun masterKey(): SecretKey {
        val store = KeyStore.getInstance(ANDROID_KEYSTORE).apply { load(null) }
        (store.getKey(KEY_ALIAS, null) as? SecretKey)?.let { return it }
        val generator =
            KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, ANDROID_KEYSTORE)
        generator.init(
            KeyGenParameterSpec.Builder(
                KEY_ALIAS,
                KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT
            )
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .build()
        )
        return generator.generateKey()
    }

    private fun encrypt(plain: String, aad: String): String {
        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(Cipher.ENCRYPT_MODE, masterKey())
        // Bind the ciphertext to its key name so values cannot be swapped.
        cipher.updateAAD(aad.toByteArray(Charsets.UTF_8))
        val out = cipher.doFinal(plain.toByteArray(Charsets.UTF_8))
        return Base64.encodeToString(cipher.iv + out, Base64.NO_WRAP)
    }

    private fun decrypt(stored: String, aad: String): String {
        val raw = Base64.decode(stored, Base64.NO_WRAP)
        val iv = raw.copyOfRange(0, GCM_IV_BYTES)
        val data = raw.copyOfRange(GCM_IV_BYTES, raw.size)
        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(Cipher.DECRYPT_MODE, masterKey(), GCMParameterSpec(GCM_TAG_BITS, iv))
        cipher.updateAAD(aad.toByteArray(Charsets.UTF_8))
        return String(cipher.doFinal(data), Charsets.UTF_8)
    }

    @Command
    fun secretGet(invoke: Invoke) {
        try {
            val args = invoke.parseArgs(KeyArgs::class.java)
            val stored = prefs.getString(args.key, null)
            val ret = JSObject()
            if (stored != null) ret.put("value", decrypt(stored, args.key))
            invoke.resolve(ret)
        } catch (e: Exception) {
            // Never put secret material into the message.
            invoke.reject("secretGet failed: ${e.javaClass.simpleName}")
        }
    }

    @Command
    fun secretSet(invoke: Invoke) {
        try {
            val args = invoke.parseArgs(SetArgs::class.java)
            // commit() (not apply()) so the value is on disk before we report success:
            // a database key that is lost after a crash would make the data unreadable.
            val ok = prefs.edit().putString(args.key, encrypt(args.value, args.key)).commit()
            if (!ok) {
                invoke.reject("secretSet failed: could not persist")
                return
            }
            invoke.resolve()
        } catch (e: Exception) {
            invoke.reject("secretSet failed: ${e.javaClass.simpleName}")
        }
    }

    @Command
    fun secretDelete(invoke: Invoke) {
        try {
            val args = invoke.parseArgs(KeyArgs::class.java)
            prefs.edit().remove(args.key).commit()
            invoke.resolve()
        } catch (e: Exception) {
            invoke.reject("secretDelete failed: ${e.javaClass.simpleName}")
        }
    }

    // -- Fingerprint --
    //
    // The app password is encrypted with a Keystore key that only works right after a strong
    // biometric check (bound through the CryptoObject, so a faked callback decrypts nothing).
    // Newly enrolled fingers make the key invalid for good.

    @Command
    fun biometricStatus(invoke: Invoke) {
        try {
            val manager = activity.getSystemService(BiometricManager::class.java)
            val can = when {
                manager == null -> BiometricManager.BIOMETRIC_ERROR_NO_HARDWARE
                else -> manager.canAuthenticate(BiometricManager.Authenticators.BIOMETRIC_STRONG)
            }
            val status = when (can) {
                BiometricManager.BIOMETRIC_SUCCESS ->
                    if (prefs.contains(BIOMETRIC_ENTRY)) "on" else "off"
                BiometricManager.BIOMETRIC_ERROR_NONE_ENROLLED -> "none_enrolled"
                else -> "unavailable"
            }
            invoke.resolve(JSObject().apply { put("value", status) })
        } catch (e: Exception) {
            invoke.reject("biometricStatus failed: ${e.javaClass.simpleName}")
        }
    }

    @Command
    fun biometricStore(invoke: Invoke) {
        try {
            val value = invoke.parseArgs(ValueArgs::class.java).value
            forgetBiometric()
            val spec = KeyGenParameterSpec.Builder(
                BIOMETRIC_ALIAS,
                KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT
            )
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .setUserAuthenticationRequired(true)
                .setInvalidatedByBiometricEnrollment(true)
                // Without a validity time every use needs its own check.
                .setUserAuthenticationParameters(0, KeyProperties.AUTH_BIOMETRIC_STRONG)
                .build()
            val generator =
                KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, ANDROID_KEYSTORE)
            generator.init(spec)
            val cipher = Cipher.getInstance(TRANSFORMATION)
            cipher.init(Cipher.ENCRYPT_MODE, generator.generateKey())
            askFinger(invoke, "Fingerabdruck einrichten", "Abbrechen", cipher) { unlocked ->
                unlocked.updateAAD(BIOMETRIC_ENTRY.toByteArray(Charsets.UTF_8))
                val out = unlocked.doFinal(value.toByteArray(Charsets.UTF_8))
                val stored = Base64.encodeToString(unlocked.iv + out, Base64.NO_WRAP)
                if (prefs.edit().putString(BIOMETRIC_ENTRY, stored).commit()) {
                    invoke.resolve()
                } else {
                    invoke.reject("biometricStore failed: could not persist")
                }
            }
        } catch (e: Exception) {
            invoke.reject("biometricStore failed: ${e.javaClass.simpleName}")
        }
    }

    @Command
    fun biometricLoad(invoke: Invoke) {
        try {
            val stored = prefs.getString(BIOMETRIC_ENTRY, null)
            val key = KeyStore.getInstance(ANDROID_KEYSTORE).apply { load(null) }
                .getKey(BIOMETRIC_ALIAS, null) as? SecretKey
            if (stored == null || key == null) {
                forgetBiometric()
                invoke.reject(BIOMETRIC_INVALIDATED)
                return
            }
            val raw = Base64.decode(stored, Base64.NO_WRAP)
            val cipher = Cipher.getInstance(TRANSFORMATION)
            cipher.init(
                Cipher.DECRYPT_MODE,
                key,
                GCMParameterSpec(GCM_TAG_BITS, raw.copyOfRange(0, GCM_IV_BYTES))
            )
            askFinger(invoke, "LiVault entsperren", "Kennwort eingeben", cipher) { unlocked ->
                unlocked.updateAAD(BIOMETRIC_ENTRY.toByteArray(Charsets.UTF_8))
                val plain = unlocked.doFinal(raw.copyOfRange(GCM_IV_BYTES, raw.size))
                invoke.resolve(JSObject().apply { put("value", String(plain, Charsets.UTF_8)) })
            }
        } catch (e: KeyPermanentlyInvalidatedException) {
            forgetBiometric()
            invoke.reject(BIOMETRIC_INVALIDATED)
        } catch (e: Exception) {
            invoke.reject("biometricLoad failed: ${e.javaClass.simpleName}")
        }
    }

    @Command
    fun biometricClear(invoke: Invoke) {
        try {
            forgetBiometric()
            invoke.resolve()
        } catch (e: Exception) {
            invoke.reject("biometricClear failed: ${e.javaClass.simpleName}")
        }
    }

    /** Hides the content of the app in the overview of recent apps. */
    @Command
    fun setPrivacy(invoke: Invoke) {
        val enabled = invoke.parseArgs(EnabledArgs::class.java).enabled
        activity.runOnUiThread {
            activity.setRecentsScreenshotEnabled(!enabled)
            invoke.resolve()
        }
    }

    private fun forgetBiometric() {
        prefs.edit().remove(BIOMETRIC_ENTRY).commit()
        KeyStore.getInstance(ANDROID_KEYSTORE).apply { load(null) }.deleteEntry(BIOMETRIC_ALIAS)
    }

    /** Shows the system prompt; `use` gets the cipher once a finger was accepted. */
    private fun askFinger(
        invoke: Invoke,
        title: String,
        cancelLabel: String,
        cipher: Cipher,
        use: (Cipher) -> Unit
    ) {
        activity.runOnUiThread {
            try {
                val executor = activity.mainExecutor
                val prompt = BiometricPrompt.Builder(activity)
                    .setTitle(title)
                    .setNegativeButton(cancelLabel, executor) { _, _ ->
                        invoke.reject(BIOMETRIC_CANCELLED)
                    }
                    .setAllowedAuthenticators(BiometricManager.Authenticators.BIOMETRIC_STRONG)
                    .build()
                val callback = object : BiometricPrompt.AuthenticationCallback() {
                    override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) {
                        try {
                            use(result.cryptoObject.cipher ?: throw IllegalStateException("no cipher"))
                        } catch (e: Exception) {
                            invoke.reject("biometric use failed: ${e.javaClass.simpleName}")
                        }
                    }

                    override fun onAuthenticationError(code: Int, message: CharSequence?) {
                        invoke.reject(
                            when (code) {
                                BiometricPrompt.BIOMETRIC_ERROR_LOCKOUT,
                                BiometricPrompt.BIOMETRIC_ERROR_LOCKOUT_PERMANENT -> BIOMETRIC_LOCKOUT
                                BiometricPrompt.BIOMETRIC_ERROR_USER_CANCELED,
                                BiometricPrompt.BIOMETRIC_ERROR_CANCELED,
                                BiometricPrompt.BIOMETRIC_ERROR_TIMEOUT -> BIOMETRIC_CANCELLED
                                else -> "biometric prompt failed: $code"
                            }
                        )
                    }
                }
                prompt.authenticate(
                    BiometricPrompt.CryptoObject(cipher), CancellationSignal(), executor, callback
                )
            } catch (e: Exception) {
                invoke.reject("biometric prompt failed: ${e.javaClass.simpleName}")
            }
        }
    }

    /**
     * Saves attachment bytes into the public Downloads folder through MediaStore (no
     * storage permission needed on Android 10+). MediaStore keeps existing files and
     * appends a counter to the name, so nothing is ever overwritten.
     */
    @Command
    fun saveToDownloads(invoke: Invoke) {
        try {
            val args = invoke.parseArgs(SaveArgs::class.java)
            val bytes = Base64.decode(args.bodyB64, Base64.DEFAULT)
            val resolver = activity.contentResolver
            val values = ContentValues().apply {
                put(MediaStore.MediaColumns.DISPLAY_NAME, args.filename)
                put(MediaStore.MediaColumns.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS)
                put(MediaStore.MediaColumns.IS_PENDING, 1)
            }
            val uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
                ?: throw IllegalStateException("insert failed")
            try {
                resolver.openOutputStream(uri)?.use { it.write(bytes) }
                    ?: throw IllegalStateException("no output stream")
                val done = ContentValues().apply { put(MediaStore.MediaColumns.IS_PENDING, 0) }
                resolver.update(uri, done, null, null)
            } catch (e: Exception) {
                resolver.delete(uri, null, null)
                throw e
            }
            // Read the final name back (it may carry a counter).
            var shownName = args.filename
            resolver.query(uri, arrayOf(MediaStore.MediaColumns.DISPLAY_NAME), null, null, null)
                ?.use { if (it.moveToFirst()) shownName = it.getString(0) }
            val ret = JSObject()
            ret.put("path", "Download/$shownName")
            invoke.resolve(ret)
        } catch (e: Exception) {
            invoke.reject("saveToDownloads failed: ${e.javaClass.simpleName}")
        }
    }

    // -- SAF document routes (backup export/restore) --
    //
    // Both routes use the tauri plugin API's activity-result path:
    // `startActivityForResult` parks the Invoke, the annotated callback
    // receives the ActivityResult and resolves/rejects it, which is exactly
    // the moment the blocking `run_mobile_plugin` on the Rust side returns.

    /** Source file of the pending [exportDocument] call (one at a time: the
     *  Rust side calls this plugin synchronously, blocked until resolution). */
    @Volatile
    private var pendingExportSource: String? = null

    /**
     * Opens the system "create document" picker (Storage Access Framework, no
     * storage permission needed) with the suggested name and, once the user
     * confirmed, copies the given source file buffered into the resulting
     * document. Resolves with the document's Uri.
     */
    @Command
    fun exportDocument(invoke: Invoke) {
        try {
            val args = invoke.parseArgs(ExportDocArgs::class.java)
            pendingExportSource = args.sourcePath
            val intent = Intent(Intent.ACTION_CREATE_DOCUMENT).apply {
                addCategory(Intent.CATEGORY_OPENABLE)
                type = "application/octet-stream"
                putExtra(Intent.EXTRA_TITLE, args.displayName)
            }
            startActivityForResult(invoke, intent, "exportDocumentResult")
        } catch (e: Exception) {
            pendingExportSource = null
            invoke.reject("exportDocument failed: ${e.javaClass.simpleName}")
        }
    }

    @ActivityCallback
    fun exportDocumentResult(invoke: Invoke, result: ActivityResult) {
        val uri = result.data?.data
        if (result.resultCode != Activity.RESULT_OK || uri == null) {
            pendingExportSource = null
            invoke.reject("exportDocument cancelled: user cancelled")
            return
        }
        val sourcePath = pendingExportSource
        pendingExportSource = null
        if (sourcePath == null) {
            invoke.reject("exportDocument failed: no source pending")
            return
        }
        // Copy off the main thread; resolve/reject are safe from any thread.
        Thread {
            try {
                val resolver = activity.contentResolver
                resolver.openOutputStream(uri)?.use { out ->
                    File(sourcePath).inputStream().use { inp ->
                        copyStream(inp, out)
                    }
                } ?: throw IllegalStateException("no output stream for document")
                val ret = JSObject()
                ret.put("uri", uri.toString())
                invoke.resolve(ret)
            } catch (e: Exception) {
                invoke.reject("exportDocument copy failed: ${e.javaClass.simpleName}")
            }
        }.start()
    }

    /**
     * Opens the system "open document" picker and copies the chosen file
     * buffered into the app cache directory under a fixed name (a SAF Uri is
     * not readable from the Rust side, so the import reads a local path).
     * Resolves with the absolute path of the local copy.
     */
    @Command
    fun openDocument(invoke: Invoke) {
        try {
            val intent = Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
                addCategory(Intent.CATEGORY_OPENABLE)
                type = "application/octet-stream"
            }
            startActivityForResult(invoke, intent, "openDocumentResult")
        } catch (e: Exception) {
            invoke.reject("openDocument failed: ${e.javaClass.simpleName}")
        }
    }

    @ActivityCallback
    fun openDocumentResult(invoke: Invoke, result: ActivityResult) {
        val uri = result.data?.data
        if (result.resultCode != Activity.RESULT_OK || uri == null) {
            invoke.reject("openDocument cancelled: user cancelled")
            return
        }
        Thread {
            try {
                val copy = File(activity.cacheDir, IMPORT_FILENAME).apply {
                    parentFile?.mkdirs()
                    delete() // stale copy from an earlier import must not leak bytes in
                }
                val resolver = activity.contentResolver
                resolver.openInputStream(uri)?.use { inp ->
                    copy.outputStream().use { out ->
                        copyStream(inp, out)
                    }
                } ?: throw IllegalStateException("no input stream for document")
                val ret = JSObject()
                ret.put("path", copy.absolutePath)
                invoke.resolve(ret)
            } catch (e: Exception) {
                invoke.reject("openDocument copy failed: ${e.javaClass.simpleName}")
            }
        }.start()
    }

    /**
     * Opens an https link in the system browser (used for the APK download link in
     * Settings > Update). Only https is accepted; the Rust side additionally limits
     * the address to the LiVault download folder.
     */
    @Command
    fun openUrl(invoke: Invoke) {
        try {
            val args = invoke.parseArgs(UrlArgs::class.java)
            val uri = Uri.parse(args.url)
            if (uri.scheme != "https") {
                invoke.reject("openUrl failed: only https links are allowed")
                return
            }
            activity.startActivity(Intent(Intent.ACTION_VIEW, uri))
            invoke.resolve()
        } catch (e: Exception) {
            invoke.reject("openUrl failed: ${e.javaClass.simpleName}")
        }
    }

    /**
     * Reads a small text document over https with the system trust store (used for the
     * update manifest). reqwest/rustls cannot verify certificates on Android without
     * extra JNI setup, so the platform HTTP stack does this. Only https, at most
     * 256 KiB, 20 s timeouts; runs on its own thread.
     */
    @Command
    fun fetchText(invoke: Invoke) {
        val args = try {
            invoke.parseArgs(UrlArgs::class.java)
        } catch (e: Exception) {
            invoke.reject("fetchText failed: bad arguments")
            return
        }
        Thread {
            var conn: java.net.HttpURLConnection? = null
            try {
                val url = java.net.URL(args.url)
                if (url.protocol != "https") {
                    invoke.reject("fetchText failed: only https is allowed")
                    return@Thread
                }
                conn = (url.openConnection() as java.net.HttpURLConnection).apply {
                    connectTimeout = 20_000
                    readTimeout = 20_000
                    instanceFollowRedirects = false
                    requestMethod = "GET"
                }
                val code = conn.responseCode
                if (code != 200) {
                    invoke.reject("fetchText failed: HTTP $code")
                    return@Thread
                }
                val out = java.io.ByteArrayOutputStream()
                conn.inputStream.use { inp ->
                    val buffer = ByteArray(8192)
                    while (true) {
                        val read = inp.read(buffer)
                        if (read <= 0) break
                        out.write(buffer, 0, read)
                        if (out.size() > MAX_TEXT_BYTES) {
                            invoke.reject("fetchText failed: response too large")
                            return@Thread
                        }
                    }
                }
                val ret = JSObject()
                ret.put("body", out.toString("UTF-8"))
                invoke.resolve(ret)
            } catch (e: Exception) {
                invoke.reject("fetchText failed: ${e.javaClass.simpleName}")
            } finally {
                conn?.disconnect()
            }
        }.start()
    }

    /**
     * HTTPS request through the platform HTTP stack (system certificate store).
     * reqwest/rustls cannot verify certificates on Android without extra JNI setup and
     * panics there, so the Rust side routes every https request here; plain http keeps
     * using reqwest. Result: status, headers (JSON pairs, names lower-cased) and the
     * body as base64. Rejection messages carry only the exception class, never headers
     * or the URL query (both can hold tokens).
     */
    @Command
    fun httpRequest(invoke: Invoke) {
        val args = try {
            invoke.parseArgs(HttpArgs::class.java)
        } catch (e: Exception) {
            invoke.reject("httpRequest failed: bad arguments")
            return
        }
        Thread {
            var conn: java.net.HttpURLConnection? = null
            try {
                val url = java.net.URL(args.url)
                if (url.protocol != "https") {
                    invoke.reject("httpRequest failed: only https is handled here")
                    return@Thread
                }
                conn = (url.openConnection() as java.net.HttpURLConnection).apply {
                    connectTimeout = args.timeoutMs.toInt()
                    readTimeout = args.timeoutMs.toInt()
                    instanceFollowRedirects = true
                    requestMethod = args.method
                }
                val headers = org.json.JSONArray(args.headersJson)
                for (i in 0 until headers.length()) {
                    val pair = headers.getJSONArray(i)
                    conn.addRequestProperty(pair.getString(0), pair.getString(1))
                }
                val body = args.bodyB64?.let { Base64.decode(it, Base64.DEFAULT) }
                if (body != null) {
                    conn.doOutput = true
                    conn.setFixedLengthStreamingMode(body.size)
                    conn.outputStream.use { it.write(body) }
                }
                val code = conn.responseCode
                val out = org.json.JSONArray()
                for ((name, values) in conn.headerFields) {
                    if (name == null) continue
                    for (v in values) {
                        out.put(org.json.JSONArray().put(name.lowercase()).put(v))
                    }
                }
                val stream = if (code >= 400) conn.errorStream else conn.inputStream
                val bytes = stream?.use { it.readBytes() } ?: ByteArray(0)
                val ret = JSObject()
                ret.put("status", code)
                ret.put("headersJson", out.toString())
                ret.put("bodyB64", Base64.encodeToString(bytes, Base64.NO_WRAP))
                invoke.resolve(ret)
            } catch (e: Exception) {
                invoke.reject("httpRequest failed: ${e.javaClass.simpleName}")
            } finally {
                conn?.disconnect()
            }
        }.start()
    }

    /** Buffered plain copy with a moderate buffer (64 KiB). */
    private fun copyStream(src: InputStream, out: OutputStream) {
        val buffer = ByteArray(COPY_BUFFER_BYTES)
        while (true) {
            val read = src.read(buffer)
            if (read <= 0) break
            out.write(buffer, 0, read)
        }
        out.flush()
    }

    companion object {
        private const val ANDROID_KEYSTORE = "AndroidKeyStore"
        private const val KEY_ALIAS = "livault_secrets_v1"
        private const val PREFS = "livault_secrets"
        private const val BIOMETRIC_ALIAS = "livault_biometric_v1"
        private const val BIOMETRIC_ENTRY = "biometric_password"
        // The Rust side looks for these texts.
        private const val BIOMETRIC_CANCELLED = "biometric:cancelled"
        private const val BIOMETRIC_INVALIDATED = "biometric:invalidated"
        private const val BIOMETRIC_LOCKOUT = "biometric:lockout"
        private const val TRANSFORMATION = "AES/GCM/NoPadding"
        private const val GCM_IV_BYTES = 12
        private const val GCM_TAG_BITS = 128
        private const val COPY_BUFFER_BYTES = 64 * 1024
        private const val MAX_TEXT_BYTES = 256 * 1024
        private const val IMPORT_FILENAME = "livault-backup-import.db"
    }
}
