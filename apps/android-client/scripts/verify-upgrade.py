"""Compare only public, apksigner-verified reports; never reads signing keys."""
import json,re,sys

def identity(report):
    p=report.get('package','')
    name=report.get('application_id') or re.search(r"name='([^']+)'",p).group(1)
    version=report.get('version_code') or int(re.search(r"versionCode='(\d+)'",p).group(1))
    cert=report['certificate_sha256'].replace(':','').lower()
    if not re.fullmatch('[0-9a-f]{64}',cert):raise ValueError('Invalid certificate fingerprint')
    return name,int(version),cert

def verify(old,new):
    a,va,ca=identity(old);b,vb,cb=identity(new)
    if a!=b:raise ValueError('Different applicationId: cannot be an in-place update')
    if ca!=cb:raise ValueError('Different signing identity: refuse uninstall/reinstall workaround')
    if vb<=va:raise ValueError('versionCode must increase')
    return {'application_id':b,'previous_version_code':va,'version_code':vb,'certificate_sha256':cb,'static_upgrade_compatible':True,'installed_data_retention_verified':False}
if __name__=='__main__':print(json.dumps(verify(json.load(open(sys.argv[1])),json.load(open(sys.argv[2]))),indent=2))
