package im.maomao.yanlan

/** Locked content and background previews stay protected independently of user preference. */
object ScreenshotPolicy {
 fun blocked(unlocked:Boolean,background:Boolean,sensitive:Boolean,userBlocked:Boolean)=!unlocked||background||sensitive||userBlocked
}
