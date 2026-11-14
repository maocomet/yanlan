#!/usr/bin/env python3
"""Check only fictional samples against the caller's transient isolated renderer."""
import hashlib,http.client,json,os,pathlib,socket,sys,subprocess
root=pathlib.Path(__file__).resolve().parents[2]
sys.path[:0]=[str(root/'.artifact-runtime/test-site-packages'),str(root/'.artifact-runtime/site-packages')]
from pypdf import PdfReader
from io import BytesIO
sock=os.environ.get('ARTIFACT_TEST_PDF_SOCKET','')
if not sock.startswith('/tmp/yanlan-artifact-'):raise SystemExit('temporary_fixture_socket_required')
fixtures=json.loads((root/'tests/fixtures/artifact-css-v11.json').read_text())
out=root/'reports/artifact-v11-20261112';out.mkdir(parents=True,exist_ok=True)
def request(html):
    c=http.client.HTTPConnection('localhost',timeout=25);c.sock=socket.socket(socket.AF_UNIX);c.sock.settimeout(25);c.sock.connect(sock)
    c.request('POST','/v1/render',json.dumps({'html':html,'page_size':'A4'}),{'Content-Type':'application/json'})
    r=c.getresponse();status=r.status;body=r.read();c.close();return status,body
results=[]
for i,html in enumerate(fixtures['allowed']):
    status,pdf=request(html);assert status==200,('allowed',i,status)
    reader=PdfReader(BytesIO(pdf));text=''.join(p.extract_text() for p in reader.pages)
    assert '猫猫' in text,('Chinese text missing',i)
    assert len(reader.pages)==(2 if i==5 else 1),('page count',i)
    red=any(b'1 0 0 rg' in p.get_contents().get_data() for p in reader.pages)
    if i in (0,1,2,3,4):assert red,('red CSS did not apply',i)
    assert not reader.trailer['/Root'].get('/OpenAction')
    name='safe-css-'+str(i)+'.pdf';(out/name).write_bytes(pdf)
    results.append({'sample':name,'pages':len(reader.pages),'chinese_text':True,'red_fill_verified':red,'sha256':hashlib.sha256(pdf).hexdigest()})
for i,html in enumerate(fixtures['denied']):
    status,body=request(html);assert status==422,('unsafe accepted',i)
    assert json.loads(body)['error'] in ('pdf_invalid_css','pdf_invalid_source'),('missing static error category',i)
    assert html.encode() not in body

not_sealed=subprocess.run([sys.executable,str(root/'ops/artifacts/pdf-worker.py'),'--worker'],input=b'{"html":"<p>fictional</p>"}',capture_output=True)
assert not_sealed.returncode!=0 and not not_sealed.stdout
(out/'pdf-evidence.json').write_text(json.dumps({'samples':results,'independent_renderer_rejections':len(fixtures['denied']),'non_sandbox_launch_rejected':True},indent=2))
print('PASS real CSS/page/Chinese/SVG PDF samples, AST security corpus and non-sandbox refusal',flush=True)
