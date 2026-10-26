package im.maomao.yanlan

/** Platform-free policy, tested on JVM. Identifiers route through authenticated server lookup. */
object PushPolicy {
 fun validId(id:String)=Regex("^[0-9A-HJKMNP-TV-Z]{26}$").matches(id)
 fun action(enabled:Boolean,registeredDevice:String,payloadDevice:String,foreground:Boolean,currentConversation:String?,targetConversation:String?):String {
  if(!enabled||registeredDevice.isEmpty()||registeredDevice!=payloadDevice)return "ignore"
  if(foreground)return if(currentConversation!=null&&currentConversation==targetConversation)"suppress" else "in_app"
  return "system"
 }
}
