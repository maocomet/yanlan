import importlib.util,json,tempfile,unittest
from pathlib import Path
from unittest.mock import patch
spec=importlib.util.spec_from_file_location('release',Path(__file__).resolve().parents[1]/'ops/v03/memory-v2-safe-release.py');m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
class ReleaseSafety(unittest.TestCase):
 def test_merged_entry_not_just_base_unit_must_match_before_start(self):
  sha='a'*40;entry=Path('/fixture/releases')/sha/'dist/server/index.js'
  with patch.object(m,'run',side_effect=[('node '+str(entry)).encode(),str(entry.parents[2]).encode()]):m.effective_entry('fixture',entry,sha)
  with patch.object(m,'run',side_effect=[('node /fixture/releases/'+('b'*40)+'/dist/server/index.js').encode(),str(entry.parents[2]).encode()]):
   with self.assertRaisesRegex(RuntimeError,'effective_entry_overridden'):m.effective_entry('fixture',entry,sha)
  with patch.object(m,'run',side_effect=[('node '+str(entry)).encode(),b'/wrong-directory']):
   with self.assertRaisesRegex(RuntimeError,'effective_entry_overridden'):m.effective_entry('fixture',entry,sha)
 def test_release_override_sorts_after_legacy_z_chain(self):
  self.assertGreater(m.DROPIN,'z'*120+'-legacy-release.conf')
 def test_frontend_wait_requires_current_resources(self):
  from unittest.mock import MagicMock
  response=MagicMock();response.__enter__.return_value=response;response.status=200;response.read.return_value=('a'*40).encode()
  with patch.object(m.urllib.request,'urlopen',return_value=response):m.frontend_ready('a'*40)
  response.read.return_value=b'old frontend'
  with patch.object(m.urllib.request,'urlopen',return_value=response),patch.object(m.time,'sleep'):
   with self.assertRaisesRegex(RuntimeError,'frontend_resource_sha_not_ready'):m.frontend_ready('a'*40)
 def test_exact_head_success_is_required_for_each_workflow(self):
  sha='a'*40
  with patch.object(m,'run',return_value=b'[]'):
   with self.assertRaisesRegex(RuntimeError,'exact_head_ci_required'):m.ci(sha)
  rows=[{'workflowName':name,'headSha':sha,'status':'completed','conclusion':'success','databaseId':i} for i,name in enumerate(['Memory v2 and performance unified acceptance','Memory production read-only preflight safety'])]
  with patch.object(m,'run',return_value=json.dumps(rows).encode()):self.assertEqual(m.ci(sha),[0,1])
  rows[0]['headSha']='b'*40
  with patch.object(m,'run',return_value=json.dumps(rows).encode()):
   with self.assertRaises(RuntimeError):m.ci(sha)
 def test_multiline_systemd_environment_files_and_optional_file(self):
  with tempfile.TemporaryDirectory() as t:
   p=Path(t)/'fixture.env';p.write_text('TOKEN="fictional-value"\nDB=fictional\n')
   replies=[b'PORT=9999',f'{p} (ignore_errors=no)\n{t}/missing (ignore_errors=yes)\n'.encode()]
   with patch.object(m,'run',side_effect=replies):self.assertEqual(m.effective_environment('fixture'),{'PORT':'9999','TOKEN':'fictional-value','DB':'fictional'})
 def test_missing_required_file_blocks_restart(self):
  with patch.object(m,'run',side_effect=[b'',b'/does-not-exist-yanlan-fixture (ignore_errors=no)']):
   with self.assertRaisesRegex(RuntimeError,'environment_file_missing'):m.effective_environment('fixture')
 def test_pending_database_or_credential_change_not_silently_applied(self):
  with patch.object(m,'effective_environment',return_value={'TOKEN':'fictional-new'}):
   with self.assertRaisesRegex(RuntimeError,'pending_identity_or_data_config_change'):m.validate_pending_environment('fixture',{b'TOKEN':b'fictional-old'},['TOKEN'])
 def test_no_database_restore_or_shared_restart_in_executor(self):
  source=Path(m.__file__).read_text()
  self.assertNotIn('pg_restore',source);self.assertNotIn("'restart','postgresql",source);self.assertNotIn('DROP DATABASE',source)
  self.assertIn('read-only-entry.js',source);self.assertIn("'source_file_hashes'",source);self.assertIn('pending_identity_or_data_config_change',source)
if __name__=='__main__':unittest.main()
