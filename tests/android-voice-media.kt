import im.maomao.yanlan.MediaByteRange
fun main(){
 check(MediaByteRange.parse(null,100)==MediaByteRange(0,99,false))
 check(MediaByteRange.parse("bytes=0-9",100)==MediaByteRange(0,9,true))
 check(MediaByteRange.parse("bytes=-10",100)==MediaByteRange(90,99,true))
 check(MediaByteRange.parse("bytes=10-",100)==MediaByteRange(10,99,true))
 check(MediaByteRange.parse("bytes=99-1000",100)==MediaByteRange(99,99,true))
 for(value in listOf("bytes=100-","bytes=5-4","bytes=-0","bytes=-","bytes=0-1,2-3","bytes=999999999999999999999999-"))check(MediaByteRange.parse(value,100)==null)
 println("PASS private audio byte range: 11 assertions")
}
