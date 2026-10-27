#!/usr/bin/env python3
"""Secure server-local credential transfer. Never prints or returns the credential."""
import os,pathlib,re
if os.geteuid()!=0:raise SystemExit('root required')
if pathlib.Path('/opt/yanlan-v03/OWNED_BY_TASK').read_text().strip()!='yanlan-v03-20261016':raise SystemExit('unknown deployment ownership')
target=pathlib.Path('/etc/yanlan-v03/worker-oauth.env')
if target.exists():raise SystemExit('preserve existing private credential file')
value=os.environ.get('CLAUDE_CODE_OAUTH_TOKEN','')
if not value or len(value)>20000 or re.fullmatch(r'[A-Za-z0-9._~+/=-]+',value) is None:raise SystemExit('credential unavailable or unsupported format; no changes')
fd=os.open(target,os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o600)
with os.fdopen(fd,'w') as stream:stream.write('CLAUDE_CODE_OAUTH_TOKEN='+value+'\n')
print('Yanlan worker credential isolated server-locally; credential not displayed.')
