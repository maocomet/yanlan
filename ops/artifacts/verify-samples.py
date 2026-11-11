#!/usr/bin/env python3
"""Inspect only fictional generated acceptance samples, never arbitrary private PDFs."""
import hashlib,json,pathlib,sys
root=pathlib.Path(__file__).resolve().parents[2]
sys.path[:0]=[str(root/'.artifact-runtime/test-site-packages'),str(root/'.artifact-runtime/site-packages')]
from pypdf import PdfReader,__version__
samples=root/'reports/artifact-creation-v1-20261111/samples'
evidence=[]
for name,pages in [('single-page-chinese.pdf',1),('designed-chinese.pdf',2)]:
    path=samples/name;r=PdfReader(path);assert len(r.pages)==pages
    assert '猫猫' in r.pages[0].extract_text()
    assert all(len(p.extract_text().strip())>5 and p['/Resources'].get('/Font') for p in r.pages)
    for page in r.pages:
        for ref in page['/Resources']['/Font'].values():
            font=ref.get_object();descendants=font.get('/DescendantFonts',[font]);desc=descendants[0].get_object().get('/FontDescriptor');assert desc and any(k in desc.get_object() for k in ['/FontFile','/FontFile2','/FontFile3'])
    assert not r.trailer['/Root'].get('/OpenAction') and not r.trailer['/Root'].get('/Names')
    if pages==2:assert '第二页' in r.pages[1].extract_text()
    evidence.append(dict(filename=name,pages=pages,size_bytes=path.stat().st_size,sha256=hashlib.sha256(path.read_bytes()).hexdigest(),chinese_text=True,embedded_fonts=True))
for name in ['chinese.txt','chinese.md']:
    path=samples/name;text=path.read_text(encoding='utf-8');assert '虚构' in text or '中文内容' in text
    evidence.append(dict(filename=name,utf8=True,size_bytes=path.stat().st_size,sha256=hashlib.sha256(path.read_bytes()).hexdigest()))
(root/'reports/artifact-creation-v1-20261111/sample-checks.json').write_text(json.dumps(dict(parser='pypdf',parser_version=__version__,samples=evidence),indent=2,ensure_ascii=False))
print('PASS real single/multi-page PDF parsing, Chinese text, embedded fonts, no PDF actions, UTF-8 MD/TXT and SHA-256')
