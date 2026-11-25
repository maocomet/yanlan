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
    manifest=subprocess.check_output([str(tools/'aapt'),'dump','xmltree',str(apk),'AndroidManifest.xml'],text=True)
    services=re.split(r'(?m)^\s*E: service ',manifest)[1:]
    call_service=next((node for node in services if '.CallService"' in node.split('E: ',1)[0]),None)
    if not call_service:raise ValueError('Packaged native call service is missing')
    attrs=call_service.split('E: ',1)[0]
    fgs=re.search(r'android:foregroundServiceType[^=]*=\(type 0x[0-9a-f]+\)0x([0-9a-f]+)',attrs)
    if not fgs or int(fgs[1],16)!=0x82 or not re.search(r'android:exported[^=]*=\(type 0x12\)0x0\b',attrs):
        raise ValueError('Unexpected call foreground service types or exported flag')
    for permission in ['FOREGROUND_SERVICE','FOREGROUND_SERVICE_MICROPHONE','FOREGROUND_SERVICE_MEDIA_PLAYBACK','RECORD_AUDIO','WAKE_LOCK']:
        if '"android.permission.'+permission+'"' not in manifest:raise ValueError('Missing call permission: '+permission)
    with zipfile.ZipFile(apk) as z:
        source=json.loads(z.read('assets/public/asset-manifest.json'))
        files={item['path']:item['sha256'] for item in source['files']}
        for name, digest in files.items():
            if hashlib.sha256(z.read('assets/public/'+name)).hexdigest()!=digest:
                raise ValueError('Packaged resource digest differs: '+name)
        required={'viewport.js','composer-pet.js','composer-pet.css','html-artifact-sandbox.html',
                  'shared/memory-sky-layout-worker.js','voice-input.js','call.js','stickers.js','reading.js'}
        pets=pathlib.Path(__file__).resolve().parents[3]/'ui/diary/pets'
        required.update('pets/'+p.relative_to(pets).as_posix() for p in pets.rglob('*') if p.suffix.lower() in ('.gif','.png','.svg'))
        if required-files.keys():raise ValueError('Incomplete APK: '+str(required-files.keys()))
    if os.getenv('FIREBASE_CONFIG_B64'):
        config=json.loads((pathlib.Path(__file__).resolve().parents[1]/'android/app/src/preview/google-services.json').read_text())
        info=config['project_info']
        if hashlib.sha256(info['project_id'].encode()).hexdigest()!='630a26ca77c9b4bd241e28b9d71b7c706773c05a6029d8af0d140b885d37c33b':
            raise ValueError('Firebase project differs from the deployed sender')
        resources=subprocess.check_output([str(tools/'aapt'),'dump','--values','resources',str(apk)],text=True)
        client=next(c for c in config['client'] if c['client_info']['android_client_info']['package_name']=='im.maomao.yanlan.preview')
        for key,value in [('google_app_id',client['client_info']['mobilesdk_app_id']),('gcm_defaultSenderId',info['project_number']),('project_id',info['project_id'])]:
            if not re.search(r'string/'+key+r':(?:(?!\n\s*(?:spec )?resource ).){0,700}?'+re.escape(value),resources,re.S):
                raise ValueError('Missing or incorrect compiled Firebase resource: '+key)
    print(json.dumps({'commit':source['commit'],'call_service_types':['microphone','mediaPlayback'],'apk':apk.name,'sha256':hashlib.sha256(apk.read_bytes()).hexdigest(),'certificate_sha256':signing_digest(verify),'package':badging,'application_id':re.search(r"name='([^']+)'",badging).group(1),'version_code':int(re.search(r"versionCode='(\d+)'",badging).group(1)),'version_name':re.search(r"versionName='([^']+)'",badging).group(1),'channel':'fixed-preview' if 'preview-release' in apk.name else 'ordinary-debug-NOT-stable-preview'},ensure_ascii=False,indent=2))

if __name__=='__main__':
    main()
