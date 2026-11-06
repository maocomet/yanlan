import importlib.util,json,hashlib
from pathlib import Path
import unittest
root=Path(__file__).resolve().parents[1]
spec=importlib.util.spec_from_file_location('release_sql',root/'ops/v03/memory-v2-release-sql.py');m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
class ReleaseSQL(unittest.TestCase):
 def setUp(self):
  self.applied=[(hashlib.sha256((root/'drizzle'/(e['tag']+'.sql')).read_bytes()).hexdigest(),e['when']) for e in json.loads((root/'drizzle/meta/_journal.json').read_text())['entries'][:37]]
 def build(self,**kw):
  args={'root':root,'applied':self.applied,'app_role':'fixture_app','reader':'fixture_reader','worker':'fixture_worker'};args.update(kw);return m.transaction(**args)
 def test_exact_prefix_and_atomic_activation(self):
  s=self.build();self.assertTrue(s.startswith('BEGIN;'));self.assertTrue(s.endswith('COMMIT;'));self.assertEqual(s.count('INSERT INTO drizzle.__drizzle_migrations'),4)
  self.assertLess(s.index('GRANT SELECT,INSERT,UPDATE,DELETE ON memory_function'),s.index('ALTER TABLE managed_memory ENABLE TRIGGER'))
 def test_mismatched_journal_fails_closed(self):
  with self.assertRaises(ValueError):self.build(applied=self.applied[:-1])
  with self.assertRaises(ValueError):self.build(applied=[('wrong',0)]+self.applied[1:])
 def test_no_existing_role_replacement(self):
  s=self.build();self.assertNotIn('ALTER ROLE',s);self.assertNotIn('DROP ROLE',s);self.assertEqual(s.count('CREATE ROLE'),2);self.assertNotIn('TO PUBLIC',s);self.assertIn('PASSWORD NULL',s)
 def test_invalid_role_rejected(self):
  with self.assertRaises(ValueError):self.build(reader='unsafe;DROP')
  with self.assertRaises(ValueError):self.build(reader='fixture_app')
 def test_only_restricted_worker_writes_and_no_memory_write(self):
  s=self.build();self.assertNotIn('GRANT UPDATE ON managed_memory TO "fixture_worker"',s);self.assertIn('NOINHERIT NOREPLICATION NOBYPASSRLS',s)
if __name__=='__main__':unittest.main()
