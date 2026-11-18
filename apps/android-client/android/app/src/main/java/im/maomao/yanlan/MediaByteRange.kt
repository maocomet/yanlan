package im.maomao.yanlan

/** Bounded private media playback, no network or Android framework dependency. */
data class MediaByteRange(val start:Int,val end:Int,val partial:Boolean) {
    companion object {
        fun parse(header:String?,size:Int):MediaByteRange? {
            if(size<=0)return null
            if(header==null)return MediaByteRange(0,size-1,false)
            val match=Regex("bytes=(\\d*)-(\\d*)").matchEntire(header)?:return null
            val first=match.groupValues[1];val last=match.groupValues[2]
            if(first.isEmpty()&&last.isEmpty())return null
            val start:Long;val end:Long
            if(first.isEmpty()) {val suffix=last.toLongOrNull()?:return null;if(suffix<=0)return null;start=maxOf(0,size.toLong()-suffix);end=size.toLong()-1}
            else {start=first.toLongOrNull()?:return null;end=if(last.isEmpty())size.toLong()-1 else minOf(last.toLongOrNull()?:return null,size.toLong()-1)}
            if(start<0||start>=size||end<start)return null
            return MediaByteRange(start.toInt(),end.toInt(),true)
        }
    }
}
