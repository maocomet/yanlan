#!/usr/bin/env python3
"""Fictional filesystem fixtures only; never invoke the root backup entrypoint."""
import importlib.util
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
spec=importlib.util.spec_from_file_location('backup',Path(__file__).resolve().parents[1]/'ops/v03/memory-v2-private-backup.py')
m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)

class BackupSafety(unittest.TestCase):
    def test_identifier_is_quoted(self):
        self.assertEqual(m.ident('a"; DROP DATABASE x;--'),'"a""; DROP DATABASE x;--"')
    def test_source_missing_is_fatal(self):
        with patch.object(m,'SOURCES',('/does-not-exist-yanlan-fixture',)):
            with self.assertRaisesRegex(RuntimeError,'required_source_missing'):m.files_state()
    def test_files_detect_content_changes_without_following_links(self):
        with tempfile.TemporaryDirectory() as t:
            p=Path(t);(p/'item').write_text('fictional first');(p/'link').symlink_to('/no-private-read')
            with patch.object(m,'SOURCES',(t,)):
                before=m.files_state();(p/'item').write_text('fictional second');after=m.files_state()
            self.assertNotEqual(before[str(p/'item')],after[str(p/'item')])
            self.assertEqual(before[str(p/'link')],['symlink','/no-private-read'])
    def test_no_production_write_or_install_entrypoint(self):
        text=Path(m.__file__).read_text()
        self.assertNotIn('apt-get',text);self.assertNotIn('systemctl\',\'restart',text)
        self.assertIn('live_data_changed_during_backup',text)
        self.assertIn('restored_data_or_acl_mismatch',text)
        self.assertIn('AES256',text);self.assertIn('--auth-host=reject',text)
    def test_fail_closed_active_generation(self):
        with patch.object(m,'pg',return_value=b'1\n'):
            with self.assertRaisesRegex(RuntimeError,'active_generation'):m.idle({})
    def test_task_status_must_be_verified(self):
        with patch.object(m,'pg',side_effect=[b'0\n',b't\n',b'0\n']):
            with self.assertRaisesRegex(RuntimeError,'task_status_unverified'):m.idle({})
    def test_error_output_excludes_exception_text(self):
        text=Path(m.__file__).read_text();self.assertNotIn('str(error)',text);self.assertIn("'stage':STAGE",text)

if __name__=='__main__':unittest.main()
