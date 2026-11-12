"""Synthetic guard regression: no host private directories or network access."""
import importlib.util,io,stat,unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch
spec=importlib.util.spec_from_file_location('pdf_guard',Path(__file__).with_name('pdf-worker.py'))
guard=importlib.util.module_from_spec(spec);spec.loader.exec_module(guard)
SENTINEL='42 1 0:25 /systemd/inaccessible/dir /root ro,nosuid,nodev,noexec - tmpfs tmpfs rw\n'
class Isolation(unittest.TestCase):
    def check(self,*,mode=stat.S_IFDIR,uid=0,mount=SENTINEL,denied=True,path='/root'):
        with patch.object(guard.os,'stat',return_value=SimpleNamespace(st_mode=mode,st_uid=uid)),patch('builtins.open',return_value=io.StringIO(mount)),patch.object(guard.os,'listdir',side_effect=PermissionError if denied else None,return_value=[]):
            return guard.inaccessible_systemd_placeholder(path)
    def test_exact_readonly_inaccessible_sentinel(self):self.assertTrue(self.check())
    def test_real_root_directory_rejected(self):self.assertFalse(self.check(mode=stat.S_IFDIR|0o700))
    def test_host_bind_mount_rejected(self):self.assertFalse(self.check(mount=SENTINEL.replace('/systemd/inaccessible/dir','/root')))
    def test_writable_sentinel_rejected(self):self.assertFalse(self.check(mount=SENTINEL.replace('ro,nosuid','rw,nosuid')))
    def test_readable_sentinel_rejected(self):self.assertFalse(self.check(denied=False))
    def test_symlink_or_other_owner_rejected(self):
        self.assertFalse(self.check(mode=stat.S_IFLNK));self.assertFalse(self.check(uid=1000))
    def test_other_private_path_never_allowed(self):self.assertFalse(self.check(path='/etc/passwd'))
    def test_unverified_mount_rejected(self):self.assertFalse(self.check(mount='malformed\n'))
if __name__=='__main__':unittest.main()
