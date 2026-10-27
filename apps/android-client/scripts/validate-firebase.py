"""Validate user-provisioned Android CLIENT configuration, never print its contents."""
import json,sys,re

def validate(value,package='im.maomao.yanlan.preview'):
    def check(node):
        if isinstance(node,dict):
            if any(k in node for k in ('private_key','private_key_id','client_email')) or node.get('type')=='service_account':
                raise ValueError('Server credentials must never enter Android resources')
            for child in node.values():check(child)
        elif isinstance(node,list):
            for child in node:check(child)
    check(value)
    project=value.get('project_info',{}).get('project_id')
    if not isinstance(project,str) or not re.fullmatch(r'[a-z][a-z0-9-]{4,28}[a-z0-9]',project):raise ValueError('Invalid Firebase project ID')
    matches=[c for c in value.get('client',[]) if c.get('client_info',{}).get('android_client_info',{}).get('package_name')==package]
    if len(matches)!=1 or not matches[0].get('client_info',{}).get('mobilesdk_app_id'):raise ValueError('Missing matching Preview Firebase client')
    return True

if __name__=='__main__':
    with open(sys.argv[1]) as f:validate(json.load(f))
    print('Validated Preview Firebase client configuration; no server credentials')
