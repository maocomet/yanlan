package im.maomao.yanlan

/** Preserve aborts that arrive before an executor has constructed its HTTP call. */
class CancellationRegistry {
    private val pending=LinkedHashSet<String>()
    private val active=mutableMapOf<String,()->Unit>()
    @Synchronized fun track(id: String, cancel: ()->Unit) {
        active[id]=cancel
        if(pending.remove(id))cancel()
    }
    @Synchronized fun cancel(id: String) {
        val action=active[id]
        if(action!=null)action() else {
            pending.add(id)
            if(pending.size>1024)pending.remove(pending.first())
        }
    }
    @Synchronized fun finish(id: String){active.remove(id);pending.remove(id)}
    @Synchronized fun clear(){active.values.forEach{it()};active.clear();pending.clear()}
}
