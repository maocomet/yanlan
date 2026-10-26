package im.maomao.yanlan

import android.os.Bundle
import android.view.WindowManager
import androidx.activity.OnBackPressedCallback
import com.getcapacitor.BridgeActivity

class MainActivity: BridgeActivity() {
    override fun onResume(){super.onResume();PushVisibility.foreground=true}
    override fun onPause(){PushVisibility.foreground=false;super.onPause()}
    var shareReceiptId=java.util.UUID.randomUUID().toString()
    override fun onSaveInstanceState(outState:Bundle){outState.putString("yanlan.share.receipt",shareReceiptId);super.onSaveInstanceState(outState)}
    override fun onNewIntent(intent:android.content.Intent){super.onNewIntent(intent);setIntent(intent);shareReceiptId=java.util.UUID.randomUUID().toString()}
    override fun onCreate(savedInstanceState: Bundle?) {
        registerPlugin(YanlanNativePlugin::class.java)
        super.onCreate(savedInstanceState)
        shareReceiptId=savedInstanceState?.getString("yanlan.share.receipt")?:java.util.UUID.randomUUID().toString()
        androidx.core.view.WindowCompat.getInsetsController(window,bridge.webView).apply{isAppearanceLightStatusBars=true;isAppearanceLightNavigationBars=true}
        androidx.core.view.ViewCompat.setOnApplyWindowInsetsListener(bridge.webView){view,insets->
            val bars=insets.getInsets(androidx.core.view.WindowInsetsCompat.Type.systemBars())
            val ime=insets.getInsets(androidx.core.view.WindowInsetsCompat.Type.ime())
            view.setPadding(bars.left,bars.top,bars.right,kotlin.math.max(bars.bottom,ime.bottom));insets
        }
        val plugin = bridge.getPlugin("YanlanNative").instance as YanlanNativePlugin
        bridge.webView.webViewClient = PrivateMediaClient(bridge, plugin)
        window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
        window.setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE)
        onBackPressedDispatcher.addCallback(this,object: OnBackPressedCallback(true){
            override fun handleOnBackPressed(){
                bridge.webView.evaluateJavascript("(function(){const d=document.querySelector('dialog[open]');if(d){d.close();return 'closed'};if(window.YanlanDiaryLive?.nativeBack()){return 'back'};return 'exit'})()") { result -> if(result=="\"exit\"")moveTaskToBack(true) }
            }
        })
    }
}
