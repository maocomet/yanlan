package im.maomao.yanlan

import android.app.NotificationManager
import android.content.Intent
import android.os.SystemClock
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import okhttp3.*
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.ResponseBody.Companion.toResponseBody
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import java.util.concurrent.atomic.AtomicInteger

@RunWith(AndroidJUnit4::class)
class CallLifecycleTest {
    private fun waitFor(label:String, predicate:()->Boolean) {
        val deadline=SystemClock.elapsedRealtime()+15000
        while(!predicate() && SystemClock.elapsedRealtime()<deadline) SystemClock.sleep(100)
        assertTrue(label,predicate())
    }
    @Test fun foregroundCallSurvivesHomeAndSleepAndNotificationEndsIt() {
        val instrument=InstrumentationRegistry.getInstrumentation()
        val app=instrument.targetContext
        val ui=instrument.uiAutomation
        fun shell(command:String) { ui.executeShellCommand(command).use { fd ->
            android.os.ParcelFileDescriptor.AutoCloseInputStream(fd).readBytes()
        } }
        ui.grantRuntimePermission(app.packageName,android.Manifest.permission.RECORD_AUDIO)
        ui.grantRuntimePermission(app.packageName,android.Manifest.permission.POST_NOTIFICATIONS)
        val polls=AtomicInteger()
        val ends=AtomicInteger()
        val http=OkHttpClient.Builder().addInterceptor { chain->
            val path=chain.request().url.encodedPath
            require(path.startsWith("/api/v1/calls/fixture"))
            if(path.endsWith("/hangup")) ends.incrementAndGet() else polls.incrementAndGet()
            Response.Builder().request(chain.request()).protocol(Protocol.HTTP_1_1).code(200).message("fixture")
                .body("""{"call":{"status":"active"}}""".toResponseBody("application/json".toMediaType())).build()
        }.build()
        shell("input keyevent KEYCODE_WAKEUP"); shell("wm dismiss-keyguard")
        val launch = Intent(app, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        val activity = instrument.startActivitySync(launch)
        val manager=app.getSystemService(NotificationManager::class.java)
        try {
            instrument.runOnMainSync {
                CallService.session=CallTransport("fixture","chat","fixture=local",System.currentTimeMillis(),http)
                activity.startForegroundService(Intent(activity,CallService::class.java))
            }
            waitFor("native service polls") { polls.get()>=2 }
            val notice=manager.activeNotifications.single { it.id==703 }.notification
            shell("input keyevent KEYCODE_HOME"); shell("input keyevent KEYCODE_SLEEP")
            val initial=polls.get()
            waitFor("network loop survives screen off") { polls.get()>=initial+3 }
            shell("input keyevent KEYCODE_WAKEUP"); shell("wm dismiss-keyguard")
            notice.contentIntent.send()
            assertEquals("fixture",CallService.session?.id)
            notice.actions.single { it.title=="挂断" }.actionIntent.send()
            waitFor("one server hangup") { ends.get()==1 }
            waitFor("microphone service and notification released") { CallService.session==null && manager.activeNotifications.none { it.id==703 } }
        } finally {
            shell("input keyevent KEYCODE_WAKEUP"); shell("wm dismiss-keyguard")
            app.stopService(Intent(app,CallService::class.java))
            instrument.runOnMainSync { activity.finishAndRemoveTask() }
        }
    }
}
