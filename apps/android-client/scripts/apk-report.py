"""Public APK metadata only: never handle signing private keys or passwords."""
import hashlib,json,subprocess,sys,os,pathlib,zipfile,re

def signing_digest(output):
    # apksigner versions differ in whether the signer prefix itself has a colon.
    match=re.search(r'certificate SHA-256 digest:\s*([a-fA-F0-9]{64})',output)
    if match is None:
        raise ValueError('No valid SHA-256 signing certificate fingerprint')
    return match.group(1).lower()

def main():
    apk=pathlib.Path(sys.argv[1]);sdk=pathlib.Path(os.environ['ANDROID_HOME'])
    tools=sorted((sdk/'build-tools').iterdir())[-1]
    verify=subprocess.check_output([str(tools/'apksigner'),'verify','--print-certs',str(apk)],text=True)
    badging=subprocess.check_output([str(tools/'aapt'),'dump','badging',str(apk)],text=True).splitlines()[0]
    with zipfile.ZipFile(apk) as z:
        source=json.loads(z.read('assets/public/asset-manifest.json'))
    print(json.dumps({'commit':source['commit'],'apk':apk.name,'sha256':hashlib.sha256(apk.read_bytes()).hexdigest(),'certificate_sha256':signing_digest(verify),'package':badging,'application_id':re.search(r"name='([^']+)'",badging).group(1),'version_code':int(re.search(r"versionCode='(\d+)'",badging).group(1)),'version_name':re.search(r"versionName='([^']+)'",badging).group(1),'channel':'fixed-preview' if 'preview-release' in apk.name else 'ordinary-debug-NOT-stable-preview'},ensure_ascii=False,indent=2))

if __name__=='__main__':
    main()
