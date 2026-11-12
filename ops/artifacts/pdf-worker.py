#!/usr/bin/env python3
"""No-JS PDF renderer. MUST run inside the sealed non-root mount/net sandbox.
The UNIX listener has no account credentials. HTML never becomes a filename/argv.
"""
import json,logging,os,re,resource,signal,socket,socketserver,stat,subprocess,sys,threading,tempfile
from html.parser import HTMLParser
from http.server import BaseHTTPRequestHandler
MAX_SOURCE=524288
MAX_REQUEST=2*MAX_SOURCE+8192
MAX_OUTPUT=10*1024*1024
logging.disable(logging.CRITICAL)
def inaccessible_systemd_placeholder(path):
    # ProtectHome can synthesize an unreadable mount in an otherwise empty rootfs.
    # Recognize only the kernel-observed systemd sentinel, never a real home dir.
    if path not in ('/root','/home'):return False
    try:
        s=os.stat(path,follow_symlinks=False)
        if not stat.S_ISDIR(s.st_mode) or s.st_uid!=0 or stat.S_IMODE(s.st_mode)!=0:return False
        with open('/proc/self/mountinfo') as f:
            rows=[line.split() for line in f]
        exact=False
        for fields in rows:
            if len(fields)<10 or fields[3]!='/systemd/inaccessible/dir' or fields[4]!=path:continue
            separator=fields.index('-')
            if fields[separator+1]=='tmpfs' and {'ro','nosuid','nodev','noexec'}.issubset(set(fields[5].split(','))):exact=True
        if not exact:return False
        try:os.listdir(path)
        except PermissionError:return True
        return False
    except (OSError,ValueError,IndexError):return False
def sealed():
    if os.geteuid()==0: return False
    status=open('/proc/self/status').read()
    if 'NoNewPrivs:\t1' not in status or int(status.split('CapEff:\t')[1].splitlines()[0],16):return False
    if any(os.path.exists(p) and not inaccessible_systemd_placeholder(p) for p in ['/etc/passwd','/root','/home','/etc/yanlan-v03','/var/lib/yanlan-v03']):return False
    if any(name!='lo' for _,name in socket.if_nameindex()):return False
    if len(open('/proc/net/route').read().splitlines())>1:return False
    return bool(os.environ.get('FONTCONFIG_FILE')) and os.path.isfile('/fonts/NotoSansCJK-Regular.ttc')
def validate_source(html):
    # Independent defense at the renderer boundary as well as the TypeScript validator.
    allowed=set('html head meta title body style main article section aside address figure figcaption header footer div span p h1 h2 h3 h4 h5 h6 ul ol li dl dt dd strong b em i small sub sup mark s u blockquote pre code br hr table thead tbody tfoot tr th td colgroup col svg g defs path rect circle ellipse line polyline polygon text tspan lineargradient radialgradient stop clippath'.split())
    class Source(HTMLParser):
        nodes=0
        def handle_starttag(self,tag,attrs):
            self.nodes+=1
            if tag not in allowed or self.nodes>4000:raise ValueError('invalid_source')
            if tag=='meta' and (len(attrs)!=1 or attrs[0][0]!='charset' or str(attrs[0][1]).lower().replace('-','')!='utf8'):raise ValueError('invalid_source')
            for key,value in attrs:
                if key.startswith('on') or key in ['href','xlink:href','src','srcset','action','formaction','poster','xml:base']:raise ValueError('invalid_source')
                if value and re.search(r'url\s*\(|(?:https?|file|data|javascript):|\\',value,re.I) and not (key=='xmlns' and value=='http://www.w3.org/2000/svg'):raise ValueError('invalid_source')
        def handle_startendtag(self,tag,attrs):self.handle_starttag(tag,attrs)
        def handle_decl(self,decl):
            if re.search(r'\b(?:PUBLIC|SYSTEM)\b',decl,re.I):raise ValueError('invalid_source')
    Source().feed(html)
    for css in re.findall(r'<style\b[^>]*>([\s\S]*?)</style\s*>',html,re.I):
        css=re.sub(r'/\*[\s\S]*?\*/','',css)
        if re.search(r'\\|url\s*\(|@(import|font-face|namespace)|expression\s*\(',css,re.I):raise ValueError('invalid_source')
def child():
    if not sealed():raise RuntimeError('sandbox_required')
    resource.setrlimit(resource.RLIMIT_CPU,(8,10));resource.setrlimit(resource.RLIMIT_AS,(512*1024*1024,512*1024*1024));resource.setrlimit(resource.RLIMIT_NOFILE,(48,48));resource.setrlimit(resource.RLIMIT_FSIZE,(MAX_OUTPUT,MAX_OUTPUT));resource.setrlimit(resource.RLIMIT_CORE,(0,0))
    from weasyprint import HTML,CSS
    value=json.loads(sys.stdin.buffer.read(MAX_REQUEST))
    html=value['html'];page=value.get('page_size','A4')
    if not isinstance(html,str) or not html.strip() or re.search(r'[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]',html) or len(html.encode())>MAX_SOURCE or page not in ['A4','A5','Letter']:raise RuntimeError('invalid_source')
    validate_source(html)
    denied=[]
    def no_resources(url,*args,**kwargs):
        denied.append(True)
        raise ValueError('external_resources_forbidden')
    doc=HTML(string=html,url_fetcher=no_resources).render(stylesheets=[CSS(string='@page {size:'+page+';} body {font-family:"Noto Sans CJK SC",sans-serif;}')])
    if denied or not 1<=len(doc.pages)<=30:raise RuntimeError('render_limit')
    pdf=doc.write_pdf()
    if denied or len(pdf)>MAX_OUTPUT or not pdf.startswith(b'%PDF-'):raise RuntimeError('render_limit')
    sys.stdout.buffer.write(pdf)
class Server(socketserver.ThreadingMixIn,socketserver.UnixStreamServer):
    daemon_threads=True;request_queue_size=4
    connections=threading.BoundedSemaphore(8)
    def get_request(self):
        request,address=super().get_request();request.settimeout(3);return request,address
    def process_request(self,request,address):
        if not self.connections.acquire(blocking=False):request.close();return
        try:super().process_request(request,address)
        except Exception:self.connections.release();raise
    def process_request_thread(self,request,address):
        try:super().process_request_thread(request,address)
        finally:self.connections.release()
class Handler(BaseHTTPRequestHandler):
    protocol_version='HTTP/1.1'
    def log_message(self,*args):pass
    def finish_response(self,status,body,mime='application/json'):
        self.send_response(status);self.send_header('Content-Type',mime);self.send_header('Content-Length',str(len(body)));self.send_header('Cache-Control','no-store');self.end_headers();self.wfile.write(body)
    def do_GET(self):
        if self.path!='/healthz':return self.finish_response(404,b'{}')
        return self.finish_response(200,json.dumps({'protocol':'yanlan-pdf-v1','isolated':sealed(),'cjk_font':os.path.isfile('/fonts/NotoSansCJK-Regular.ttc')}).encode())
    def do_POST(self):
        if self.path!='/v1/render':return self.finish_response(404,b'{}')
        if not slots.acquire(blocking=False):return self.finish_response(429,b'{"error":"renderer_busy"}')
        try:
            self.connection.settimeout(3);n=int(self.headers.get('Content-Length','0'))
            if not 0<n<=MAX_REQUEST:return self.finish_response(413,b'{}')
            body=self.rfile.read(n)
            if len(body)!=n:return self.finish_response(400,b'{}')
            value=json.loads(body)
            if not isinstance(value,dict) or set(value)-{'html','page_size'}:return self.finish_response(400,b'{}')
            # Fixed executable/argv; source travels through stdin only. A new process group is bounded and killed on timeout.
            with tempfile.TemporaryFile() as output:
                # A regular, private tmpfs file makes RLIMIT_FSIZE effective and bounds parent memory.
                process=subprocess.Popen([sys.executable,__file__,'--worker'],stdin=subprocess.PIPE,stdout=output,stderr=subprocess.DEVNULL,start_new_session=True,env=os.environ.copy())
                try:process.communicate(body,timeout=20)
                except subprocess.TimeoutExpired:
                    os.killpg(process.pid,signal.SIGKILL);process.communicate();return self.finish_response(504,b'{"error":"render_timeout"}')
                output.seek(0);out=output.read(MAX_OUTPUT+1)
                if process.returncode or len(out)>MAX_OUTPUT:return self.finish_response(422,b'{"error":"render_failed"}')
            return self.finish_response(200,out,'application/pdf')
        except (ValueError,KeyError,OSError):
            try:self.finish_response(400,b'{"error":"invalid_request"}')
            except OSError:pass
        finally:slots.release()
if __name__=='__main__':
    if '--worker' in sys.argv:
        try:child()
        except Exception:sys.exit(2)
    else:
        if not sealed():raise SystemExit('sandbox_required')
        resource.setrlimit(resource.RLIMIT_AS,(512*1024*1024,512*1024*1024))
        try:
            from weasyprint import HTML,CSS
            import fontTools.subset
        except Exception:raise SystemExit('render_dependencies_unavailable')
        path='/run/renderer/pdf.sock';os.umask(0o007);slots=threading.BoundedSemaphore(1)
        if os.environ.get('LISTEN_FDS')=='1' and os.environ.get('LISTEN_PID')==str(os.getpid()):
            server=Server(path,Handler,bind_and_activate=False)
            server.socket.close();server.socket=socket.socket(fileno=3)
        else:
            server=Server(path,Handler);os.chmod(path,0o660)
        with server:server.serve_forever()
