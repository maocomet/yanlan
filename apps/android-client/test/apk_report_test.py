import unittest,runpy,pathlib
extract=runpy.run_path(str(pathlib.Path(__file__).resolve().parent.parent/'scripts/apk-report.py'))['signing_digest']
class ApkReportTest(unittest.TestCase):
    def test_old_and_new_signer_prefixes(self):
        for prefix in ['Signer #1 ', 'Signer #1: ', 'Signer (minSdkVersion=24, maxSdkVersion=32): ']:
            self.assertEqual(extract(prefix+'certificate SHA-256 digest: '+'ab'*32),'ab'*32)
    def test_fail_closed_without_valid_fingerprint(self):
        with self.assertRaises(ValueError): extract('certificate SHA-256 digest: incomplete')
verify=runpy.run_path(str(pathlib.Path(__file__).resolve().parent.parent/'scripts/verify-upgrade.py'))['verify']
class UpgradeTest(unittest.TestCase):
    def report(self,**changes):return dict(application_id='im.maomao.yanlan.preview',version_code=2,certificate_sha256='ab'*32,**changes)
    def test_same_identity_increasing_version(self):
        new=self.report();new['version_code']=3
        result=verify(self.report(),new)
        self.assertTrue(result['static_upgrade_compatible']);self.assertFalse(result['installed_data_retention_verified'])
    def test_refuse_identity_or_version_changes(self):
        for field,value in [('application_id','other'),('certificate_sha256','cd'*32),('version_code',1)]:
            new=self.report();new[field]=value
            with self.assertRaises(ValueError):verify(self.report(),new)
if __name__=='__main__': unittest.main()
