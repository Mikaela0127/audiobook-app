// The volume keys as page turns, for the reader. The reader turns it on only while it may
// take the keys (nothing playing, no menu or sheet open, the app in front) and off again
// otherwise; while it is off the keys change the volume as usual.
//
// The keys are taken through Expo's ReactActivityHandler (see VolumeKeysPackage): the
// activity's onKeyDown and onKeyUp ask every handler first, and a handler that answers
// true consumes the event before the activity, React Native or the system's volume
// control sees it. Only KEYCODE_VOLUME_UP and KEYCODE_VOLUME_DOWN are taken, and only
// while enabled; a key held down sends one event, its repeats are consumed silently.
package expo.modules.volumekeys

import android.view.KeyEvent
import expo.modules.core.interfaces.ReactActivityHandler
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.lang.ref.WeakReference

/** Shared between the module (JavaScript's side) and the activity's key handler. */
internal object VolumeKeysState {
  @Volatile
  var enabled = false

  @Volatile
  var module: WeakReference<VolumeKeysModule>? = null
}

private fun keyName(keyCode: Int): String? = when (keyCode) {
  KeyEvent.KEYCODE_VOLUME_DOWN -> "down"
  KeyEvent.KEYCODE_VOLUME_UP -> "up"
  else -> null
}

internal class VolumeKeysHandler : ReactActivityHandler {
  override fun onKeyDown(keyCode: Int, event: KeyEvent?): Boolean {
    val key = keyName(keyCode) ?: return false
    if (!VolumeKeysState.enabled) return false
    if (event == null || event.repeatCount == 0) {
      VolumeKeysState.module?.get()?.emit(key)
    }
    return true
  }

  override fun onKeyUp(keyCode: Int, event: KeyEvent): Boolean {
    return keyName(keyCode) != null && VolumeKeysState.enabled
  }
}

class VolumeKeysModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("VolumeKeys")

    Events("onVolumeKey")

    OnCreate {
      VolumeKeysState.module = WeakReference(this@VolumeKeysModule)
    }

    OnDestroy {
      if (VolumeKeysState.module?.get() === this@VolumeKeysModule) {
        VolumeKeysState.enabled = false
        VolumeKeysState.module = null
      }
    }

    // The JavaScript side turns it off itself when the app leaves the front; this makes sure.
    OnActivityEntersBackground {
      VolumeKeysState.enabled = false
    }

    Function("enable") { on: Boolean ->
      VolumeKeysState.enabled = on
    }
  }

  internal fun emit(key: String) {
    try {
      sendEvent("onVolumeKey", mapOf("key" to key))
    } catch (_: Throwable) {
      // The JavaScript side is not there (reloading): the key is simply dropped.
    }
  }
}
