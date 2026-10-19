import unittest,runpy,pathlib
extract=runpy.run_path(str(pathlib.Path(__file__).resolve().parent.parent/'scripts/apk-report.py'))['signing_digest']
class ApkReportTest(unittest.TestCase):
    def test_old_and_new_signer_prefixes(self):
        for prefix in ['Signer #1 ', 'Signer #1: ', 'Signer (minSdkVersion=24, maxSdkVersion=32): ']:
            self.assertEqual(extract(prefix+'certificate SHA-256 digest: '+'ab'*32),'ab'*32)
    def test_fail_closed_without_valid_fingerprint(self):
        with self.assertRaises(ValueError): extract('certificate SHA-256 digest: incomplete')
if __name__=='__main__': unittest.main()
