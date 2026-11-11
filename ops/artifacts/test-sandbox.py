#!/usr/bin/env python3
"""Local fixture sandbox command builder, not a production service installer.
Run the printed argument vector via sudo only in an isolated development machine.
No host credentials, environment, home or application data are mounted.
"""
import json,os,pathlib,sys
root=pathlib.Path(__file__).resolve().parents[2]
runtime=root/'.artifact-runtime'; sock=pathlib.Path(sys.argv[1]).resolve()
if not sock.is_dir() or not str(sock).startswith('/tmp/yanlan-artifact-'):raise SystemExit('fixture_socket_directory_required')
font=runtime/'native/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc'
for p in [font,runtime/'site-packages',runtime/'native/usr/lib/x86_64-linux-gnu']:
    if not p.exists():raise SystemExit('fixture_dependency_missing')
args=['bwrap','--unshare-all','--die-with-parent','--new-session','--clearenv','--ro-bind','/usr','/usr','--symlink','usr/bin','/bin','--symlink','usr/lib','/lib','--symlink','usr/lib64','/lib64','--proc','/proc','--dev','/dev','--size','67108864','--tmpfs','/tmp','--dir','/etc','--dir','/etc/fonts','--ro-bind',str(root/'ops/artifacts/fonts.conf'),'/etc/fonts/fonts.conf','--dir','/fonts','--ro-bind',str(font),'/fonts/NotoSansCJK-Regular.ttc','--dir','/opt','--ro-bind',str(runtime/'site-packages'),'/opt/site','--ro-bind',str(runtime/'native/usr/lib/x86_64-linux-gnu'),'/opt/native','--ro-bind',str(root/'ops/artifacts/pdf-worker.py'),'/opt/pdf-worker.py','--dir','/run','--bind',str(sock),'/run/renderer','--uid','65534','--gid',str(os.getgid()),'--cap-drop','ALL','--setenv','PATH','/usr/bin','--setenv','PYTHONPATH','/opt/site','--setenv','LD_LIBRARY_PATH','/opt/native','--setenv','FONTCONFIG_FILE','/etc/fonts/fonts.conf','--setenv','HOME','/tmp','--setenv','LANG','C.UTF-8','--chdir','/tmp','/usr/bin/python3','/opt/pdf-worker.py']
print(json.dumps(args))
