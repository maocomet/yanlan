// Verified existing private Draft APK only. Never builds/signs/publishes an APK.
import{readFileSync,mkdirSync,writeFileSync}from'node:fs';import{createHash}from'node:crypto';import{execFileSync}from'node:child_process';
const file=process.argv[2],directory=process.argv[3];if(!file||!directory)throw Error('APK and output directory required');
if(createHash('sha256').update(readFileSync(file)).digest('hex')!=='70b7210431e903cd57ebf1f490f1ebfcc0da5e804e654faab070d562c0185b60')throw Error('Preview 3 APK identity mismatch');
mkdirSync(directory,{recursive:true});
execFileSync('python3',['-c',`import zipfile,pathlib,sys
root=pathlib.Path(sys.argv[2]).resolve()
with zipfile.ZipFile(sys.argv[1]) as z:
 for n in z.namelist():
  if not n.startswith('assets/public/') or n.endswith('/'):continue
  relative=n.removeprefix('assets/public/')
  p=(root/relative).resolve()
  if not p.is_relative_to(root):raise RuntimeError('path escape')
  p.parent.mkdir(parents=True,exist_ok=True);p.write_bytes(z.read(n))
`,file,directory],{stdio:'pipe'});
writeFileSync(directory+'/verified-apk.json',JSON.stringify({versionCode:3,applicationId:'im.maomao.yanlan.preview',commit:'52fc6f77b0803fdd3f9bd257e84b9e05d9d4d9bd',sha256:'70b7210431e903cd57ebf1f490f1ebfcc0da5e804e654faab070d562c0185b60'}));
