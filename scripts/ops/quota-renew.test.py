import importlib.util
import json
import os
from pathlib import Path
import tempfile
import time
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('renew', Path(__file__).with_name('quota-renew.py'))
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)

class RenewalTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='yanlan-fictional-renew-')
        self.p = Path(self.temp.name)
        self.now = 10000
        self.put('.claude.json', {'oauthAccount': {'accountUuid': 'fictional-account'}})
        self.auth(self.now - 1)
        self.calls = []
    def tearDown(self):
        self.temp.cleanup()
    def put(self, name, data):
        p = self.p / name
        p.write_text(json.dumps(data)); p.chmod(0o600)
    def auth(self, expires, **extra):
        self.put('.credentials.json', {'claudeAiOauth': {'accessToken':'fictional-token', 'refreshToken':'fictional-refresh', 'expiresAt':expires*1000, 'scopes':['user:profile'], **extra}})
    def runner(self, *args):
        self.calls.append(args)
        self.auth(self.now + 3600)
    def run_renew(self, runner=None, expected='fictional-account'):
        return m.renew(self.p, expected, {'PATH':'/usr/bin','HOME':'/fictional','HTTPS_PROXY':'http://fictional:1','CLAUDE_CODE_OAUTH_TOKEN':'must-not-inherit','ANTHROPIC_API_KEY':'must-not-inherit','NODE_OPTIONS':'must-not-inherit'}, runner or self.runner, lambda:self.now)
    def test_fresh_does_not_launch(self):
        self.auth(self.now+3600);self.assertEqual(self.run_renew(),'not_due');self.assertFalse(self.calls)
    def test_expired_renews_only_pinned_independent_profile(self):
        self.assertEqual(self.run_renew(),'renewed');cmd,env,directory,check=self.calls[0]
        self.assertEqual(cmd,m.cli_command(m.CLI));self.assertEqual(cmd[1],'/usage');self.assertNotIn('-p',cmd)
        self.assertEqual(directory,str(self.p));self.assertEqual(env['CLAUDE_CONFIG_DIR'],str(self.p));self.assertEqual(env['HTTPS_PROXY'],'http://fictional:1')
        for key in ['CLAUDE_CODE_OAUTH_TOKEN','ANTHROPIC_API_KEY','NODE_OPTIONS']:self.assertNotIn(key,env)
        self.assertTrue(check())
    def test_wrong_account_is_rejected(self):
        with self.assertRaises(ValueError):self.run_renew(expected='other-account')
        self.assertFalse(self.calls)
    def test_broad_credential_denied(self):
        (self.p/'.credentials.json').chmod(0o644)
        with self.assertRaises(ValueError):self.run_renew()
    def test_broad_parent_denied(self):
        self.p.chmod(0o755)
        with self.assertRaises(ValueError):self.run_renew()
    def test_symlink_credential_denied(self):
        c=self.p/'.credentials.json';c.rename(self.p/'source');c.symlink_to(self.p/'source')
        with self.assertRaises(OSError):self.run_renew()
    def test_no_refresh_requires_reauth_without_cli(self):
        self.auth(self.now-1,refreshToken=None);self.assertEqual(self.run_renew(),'reauthorization_required');self.assertFalse(self.calls)
    def test_scope_denied(self):
        self.auth(self.now-1,scopes=['user:inference'])
        with self.assertRaises(ValueError):self.run_renew()
    def test_failure_backoff_persists_across_calls(self):
        def no_change(*args):self.calls.append(args)
        self.assertEqual(self.run_renew(no_change),'renewal_unavailable')
        self.assertEqual(self.run_renew(no_change),'backoff')
        self.now+=181;self.assertEqual(self.run_renew(no_change),'renewal_unavailable')
        self.now+=181;self.assertEqual(self.run_renew(no_change),'renewal_unavailable')
        self.now+=181;self.assertEqual(self.run_renew(no_change),'backoff');self.assertEqual(len(self.calls),3)
    def test_changed_account_after_cli_never_accepted(self):
        def change(*args):self.put('.claude.json',{'oauthAccount':{'accountUuid':'other'}});self.auth(self.now+3600)
        self.assertEqual(self.run_renew(change),'renewal_unavailable')
    def test_private_status_contains_no_tokens(self):
        self.run_renew();s=(self.p/'.yanlan-quota-renew-state.json').read_text()
        self.assertNotIn('fictional-token',s);self.assertNotIn('fictional-refresh',s)
    def test_pty_timeout_terminates_subprocess(self):
        pidfile=self.p/'pid'
        program='import os,time;from pathlib import Path;Path('+repr(str(pidfile))+').write_text(str(os.getpid()));time.sleep(60)'
        started=time.monotonic();m.run_cli(['/usr/bin/python3','-c',program],{'PATH':'/usr/bin'},str(self.p),lambda:False,timeout=1)
        self.assertLess(time.monotonic()-started,5)
        with self.assertRaises(ProcessLookupError):os.kill(int(pidfile.read_text()),0)

if __name__=='__main__':unittest.main()
