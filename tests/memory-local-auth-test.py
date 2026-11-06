import importlib.util,unittest
from pathlib import Path
spec=importlib.util.spec_from_file_location('auth',Path(__file__).resolve().parents[1]/'ops/v03/memory-v2-local-auth.py');m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
class LocalAuth(unittest.TestCase):
 def test_only_exact_db_and_roles_and_existing_os_user(self):
  old='local all all peer\nhost all all 127.0.0.1/32 scram-sha-256\n';ident='# original\n'
  h,i=m.plan(old,ident,'yanlan_fixture','fixture-os','fixture_reader','fixture_worker')
  self.assertTrue(h.endswith(old));self.assertTrue(i.startswith(ident));self.assertIn('local yanlan_fixture fixture_reader,fixture_worker peer map=yanlan_memory_v2',h);self.assertNotIn('trust',h)
  self.assertEqual(i.count('fixture-os'),2);self.assertNotIn('all all',h.removesuffix(old))
 def test_rejects_wildcards_injection_and_existing_map(self):
  for bad in ['all','x,y','x\ny','/regex','"x"','x x']:
   if bad=='all':continue
   with self.assertRaises(ValueError):m.plan('old','old',bad,'fixture','reader','worker')
  with self.assertRaises(ValueError):m.plan(m.MARKER,'','fixture','fixture','reader','worker')
  with self.assertRaises(ValueError):m.plan('','', 'fixture','fixture','same','same')
 def test_reserved_all_database_rejected(self):
  with self.assertRaises(ValueError):m.plan('','','all','fixture','reader','worker')
if __name__=='__main__':unittest.main()
