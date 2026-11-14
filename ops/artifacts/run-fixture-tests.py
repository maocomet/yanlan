#!/usr/bin/env python3
"""Reproducible local/CI acceptance. Creates only a transient, sealed renderer.
Requires an explicitly isolated loopback PostgreSQL test database and sudo bwrap.
Never reads deployment env files, model credentials or production directories.
"""
import http.client,json,os,pathlib,shutil,socket,subprocess,tempfile,time,urllib.parse
ROOT=pathlib.Path(__file__).resolve().parents[2]
runtime=ROOT/'.artifact-runtime'
url=urllib.parse.urlparse(os.environ.get('TEST_DATABASE_URL',''))
if url.hostname!='127.0.0.1' or not url.path.endswith('_test'):raise SystemExit('explicit_loopback_test_database_required')
if os.geteuid()==0:raise SystemExit('fixture_parent_must_not_be_root')
font=runtime/'native/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc'
if not font.exists():
    font.parent.mkdir(parents=True,exist_ok=True)
    shutil.copyfile('/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc',font)
lib=runtime/'native/usr/lib/x86_64-linux-gnu';lib.mkdir(parents=True,exist_ok=True)
root=pathlib.Path(tempfile.mkdtemp(prefix='yanlan-artifact-acceptance-'));root.chmod(0o711)
shared=root/'socket';shared.mkdir(mode=0o777);shared.chmod(0o777)
public=root/'public';public.mkdir(mode=0o755)
process=None
try:
    shutil.copyfile(ROOT/'ops/artifacts/pdf-worker.py',public/'pdf-worker.py');shutil.copyfile(ROOT/'ops/artifacts/fonts.conf',public/'fonts.conf')
    shutil.copytree(runtime/'site-packages',public/'site-packages',symlinks=True)
    shutil.copytree(lib,public/'native/usr/lib/x86_64-linux-gnu',symlinks=True)
    dest=public/'native/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc';dest.parent.mkdir(parents=True);shutil.copyfile(font,dest)
    args=json.loads(subprocess.check_output(['python3',str(ROOT/'ops/artifacts/test-sandbox.py'),str(shared)],text=True))
    args=[x.replace(str(runtime),str(public)).replace(str(ROOT/'ops/artifacts'),str(public)) for x in args]
    process=subprocess.Popen(['sudo','-n']+args,stdout=subprocess.DEVNULL,stderr=subprocess.PIPE,start_new_session=True)
    sock=shared/'pdf.sock'
    for _ in range(300):
        if process.poll() is not None:raise RuntimeError('sealed_renderer_start_failed')
        if sock.exists():break
        time.sleep(.1)
    else:raise RuntimeError('sealed_renderer_not_ready')
    # The root-created user namespace maps nonzero GIDs to nobody; expose only this fixture socket to this test group.
    subprocess.run(['sudo','-n','chown','65534:'+str(os.getgid()),str(sock)],check=True)
    def request(html):
        c=http.client.HTTPConnection('localhost',timeout=25);c.sock=socket.socket(socket.AF_UNIX);c.sock.settimeout(25);c.sock.connect(str(sock));c.request('POST','/v1/render',json.dumps({'html':html,'page_size':'A4'}),{'Content-Type':'application/json'});r=c.getresponse();status=r.status;r.read();c.close();return status
    rejected=['<script>throw 1</script>','<img src="https://example.com/forbidden">','<a href="file:///etc/passwd">x</a>','<style>@import "https://example.com";</style>','<svg><use href="file:///root/secret"/></svg>','<svg>'+'<circle r="1"/>'.__mul__(4001)+'</svg>']
    for html in rejected:
        if request(html)!=422:raise RuntimeError('renderer_source_boundary_failed')
    if request('<style>section{break-before:page}</style>'+'<section>fictional page</section>'*32)!=422:raise RuntimeError('renderer_page_limit_failed')
    print('PASS sealed renderer independently rejects scripts, remote/local resources, oversized SVG and >30 pages',flush=True)
    env=dict(os.environ,ARTIFACT_TEST_PDF_SOCKET=str(sock))
    subprocess.run(['python3','ops/artifacts/verify-css-samples.py'],cwd=ROOT,env=env,check=True)
    cmd=['node','node_modules/vitest/vitest.mjs','run','tests/artifacts.db.test.ts','tests/artifacts-security.test.ts','tests/artifacts-v11.test.ts','tests/artifact-v11.db.test.ts','--retry=0','--reporter=default','--reporter=json','--outputFile=.artifact-runtime/feature-results.json']
    result=subprocess.run(cmd,cwd=ROOT,env=env)
    raise SystemExit(result.returncode)
finally:
    if process and process.poll() is None:
        subprocess.run(['sudo','-n','kill','-TERM',str(process.pid)],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
        try:process.wait(timeout=5)
        except subprocess.TimeoutExpired:
            subprocess.run(['sudo','-n','kill','-KILL',str(process.pid)],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
    shutil.rmtree(root,ignore_errors=True)
