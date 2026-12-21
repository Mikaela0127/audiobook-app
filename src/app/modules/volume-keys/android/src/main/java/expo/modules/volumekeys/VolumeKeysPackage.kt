// Registers the activity's key handler (found by Expo's autolinking: a *Package class that
// implements expo.modules.core.interfaces.Package).
package expo.modules.volumekeys

import android.content.Context
import expo.modules.core.interfaces.Package
import expo.modules.core.interfaces.ReactActivityHandler

class VolumeKeysPackage : Package {
  override fun createReactActivityHandlers(activityContext: Context): List<ReactActivityHandler> =
    listOf(VolumeKeysHandler())
}
