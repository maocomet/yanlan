"""Metadata only. Never handle signing private keys or passwords here."""
import hashlib,json,subprocess,sys,os,pathlib,zipfile
apk=pathlib.Path(sys.argv[1]);sdk=pathlib.Path(os.environ['ANDROID_HOME'])
builds=sorted((sdk/'build-tools').iterdir());tools=builds[-1]
verify=subprocess.check_output([str(tools/'apksigner'),'verify','--print-certs',str(apk)],text=True)
badging=subprocess.check_output([str(tools/'aapt'),'dump','badging',str(apk)],text=True).splitlines()[0]
cert=next(s.split(': ',1)[1] for s in verify.splitlines() if 'certificate SHA-256 digest:' in s)
with zipfile.ZipFile(apk) as z:
    source=json.loads(z.read('assets/public/asset-manifest.json'))
print(json.dumps({'commit':source['commit'],'apk':apk.name,'sha256':hashlib.sha256(apk.read_bytes()).hexdigest(),'certificate_sha256':cert,'package':badging,'channel':'fixed-preview' if 'preview-release' in apk.name else 'ordinary-debug-NOT-stable-preview'},ensure_ascii=False,indent=2))
