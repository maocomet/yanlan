"""Read private Preview metadata only; fail closed on conflicting signing/version history."""
import json,os,subprocess,re,sys

def gh(*args):return subprocess.check_output(['gh',*args],text=True)
repo=os.environ['GH_REPO'];expected=os.environ['YANLAN_TEST_CERT_SHA256'].replace(':','').lower()
if not re.fullmatch('[0-9a-f]{64}',expected):raise ValueError('Invalid expected certificate')
latest=int(os.environ['LAST_VERSION_CODE'])
releases=json.loads(gh('api','--paginate','--slurp',f'repos/{repo}/releases?per_page=100'))
for page in releases:
 for release in page:
  if not release['tag_name'].startswith('android-preview-') and not re.fullmatch(r'檐岚 Preview \d+', release.get('name') or ''):continue
  assets=[a for a in release['assets'] if a['name']=='android-preview-report.json']
  if len(assets)!=1:raise ValueError('Preview history is missing its public identity report; inspect before publishing')
  report=json.loads(gh('api','-H','Accept: application/octet-stream',f"repos/{repo}/releases/assets/{assets[0]['id']}"))
  if report['application_id']!='im.maomao.yanlan.preview' or report['certificate_sha256'].replace(':','').lower()!=expected:raise ValueError('Conflicting Preview signing history; refuse replacement')
  latest=max(latest,int(report['version_code']))
if int(os.environ['NEXT_VERSION_CODE'])<=max(latest,1):raise ValueError('versionCode must exceed every previous Preview and configured baseline')
print(json.dumps({'previous_version_code':latest,'next_version_code':int(os.environ['NEXT_VERSION_CODE']),'certificate_identity_verified':True}))
