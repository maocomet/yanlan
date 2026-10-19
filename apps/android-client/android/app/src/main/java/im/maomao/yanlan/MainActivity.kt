package im.maomao.yanlan

import android.os.Bundle
import android.view.WindowManager
import androidx.activity.OnBackPressedCallback
import com.getcapacitor.BridgeActivity

class MainActivity: BridgeActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        registerPlugin(YanlanNativePlugin::class.java)
        super.onCreate(savedInstanceState)
        val plugin = bridge.getPlugin("YanlanNative").instance as YanlanNativePlugin
        bridge.webView.webViewClient = PrivateMediaClient(bridge, plugin)
        window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
        window.setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE)
        onBackPressedDispatcher.addCallback(this,object: OnBackPressedCallback(true){
            override fun handleOnBackPressed(){
                bridge.webView.evaluateJavascript("(function(){const d=document.querySelector('dialog[open]');if(d){d.close();return 'closed'};if(location.hash && location.hash!=='#home'){history.back();return 'back'};return 'exit'})()") { result -> if(result=="\"exit\"")moveTaskToBack(true) }
            }
        })
    }
}
