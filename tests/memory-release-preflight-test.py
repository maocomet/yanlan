"""Fictional fixtures for the fail-closed, read-only release prerequisite probe."""
import contextlib
import copy
import hashlib
import importlib.util
import io
import json
import subprocess
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('release_preflight', ROOT / 'ops/v03/memory-v2-release-preflight.py')
probe = importlib.util.module_from_spec(spec)
spec.loader.exec_module(probe)


class PreflightTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        folder = self.root / 'drizzle'
        (folder / 'meta').mkdir(parents=True)
        entries = []
        self.rows = []
        for i in range(2):
            content = ('-- fictional migration ' + str(i) + '\n').encode()
            tag = '000' + str(i) + '_fictional'
            (folder / (tag + '.sql')).write_bytes(content)
            entries.append({'tag': tag, 'when': i + 1})
            self.rows.append({'hash': hashlib.sha256(content).hexdigest(), 'created_at': i + 1})
        (folder / 'meta/_journal.json').write_text(json.dumps({'entries': entries}))
        self.report = {
            'database': {'server_version_num': 160015, 'encoding': 'UTF8', 'vector_available': '0.8.2',
                         'application_superuser': False, 'application_createrole': False},
            'migration_journal': self.rows[:1],
            'units': [{'unit': u, 'state': 'active', 'substate': 'running',
                       'actual_process_path_shas': [probe.EXPECTED[u]] if u in probe.EXPECTED else []}
                      for u in probe.UNITS],
            'generation_states': [{'status': 'completed', 'count': 2}, {'status': 'aborted', 'count': 1}],
        }

    def assess(self):
        return probe.assess(self.report, self.root)

    def test_available_module_and_exact_prefix_pass_only_readonly_prerequisites(self):
        self.assertEqual(self.assess(), [])
        self.assertEqual(self.report['pending_migrations'], ['0001_fictional'])

    def test_missing_vector_is_hard_no_go_even_when_new_external_features_are_off(self):
        self.report['database']['vector_available'] = None
        self.report['restricted_connections_configured'] = {'reader': False, 'worker': False}
        self.assertEqual(self.assess(), ['PGVECTOR_UNAVAILABLE'])

    def test_historical_sql_hash_cannot_be_silently_replaced(self):
        self.report['migration_journal'][0]['hash'] = 'wrong'
        self.assertIn('MIGRATION_PREFIX_MISMATCH', self.assess())

    def test_timestamp_mismatch_rejected(self):
        self.report['migration_journal'][0]['created_at'] = 100
        self.assertIn('MIGRATION_PREFIX_MISMATCH', self.assess())

    def test_unknown_later_migration_rejected(self):
        self.report['migration_journal'] = self.rows + [{'hash': 'unknown', 'created_at': 3}]
        self.assertIn('MIGRATION_PREFIX_MISMATCH', self.assess())

    def test_empty_or_unreadable_journal_is_not_a_clean_install(self):
        self.report['migration_journal'] = []
        self.assertIn('MIGRATION_PREFIX_MISMATCH', self.assess())
        self.report['migration_journal'] = None
        self.assertIn('MIGRATION_PREFIX_UNVERIFIED', self.assess())

    def test_generation_in_progress_cannot_be_forcibly_ignored(self):
        self.report['generation_states'].append({'status': 'running', 'count': 1})
        self.assertIn('ACTIVE_GENERATIONS', self.assess())

    def test_missing_active_state_is_not_zero(self):
        del self.report['generation_states']
        self.assertIn('ACTIVE_GENERATIONS_UNVERIFIED', self.assess())

    def test_process_movement_and_incomplete_inventory_block(self):
        self.report['units'][0]['actual_process_path_shas'] = ['unreviewed']
        self.report['units'].pop()
        self.assertIn('RUNNING_BUILD_CHANGED', self.assess())
        self.assertIn('SERVICE_INVENTORY_INCOMPLETE', self.assess())

    def test_service_not_running_blocks(self):
        self.report['units'][0]['state'] = 'inactive'
        self.assertIn('SERVICE_NOT_RUNNING', self.assess())

    def test_app_admin_capability_is_not_accepted_as_least_privilege(self):
        self.report['database']['application_createrole'] = True
        self.assertIn('APPLICATION_ROLE_TOO_PRIVILEGED', self.assess())

    def test_different_pg_or_encoding_requires_new_rehearsal(self):
        self.report['database'].update(server_version_num=170001, encoding='SQL_ASCII')
        self.assertIn('DATABASE_ENVIRONMENT_REQUIRES_NEW_REHEARSAL', self.assess())

    def test_unix_socket_query_credentials_decode_once_and_reads_are_bounded(self):
        env = probe.connection_environment('postgresql:///fixture?host=%2Ftmp%2Ffixture&user=fictional&password=literal%2520')
        self.assertEqual(env['PGPASSWORD'], 'literal%20')
        self.assertEqual(env['PGHOST'], '/tmp/fixture')
        self.assertIn('default_transaction_read_only=on', env['PGOPTIONS'])
        self.assertIn('statement_timeout=4000', env['PGOPTIONS'])
        self.assertNotIn('DATABASE_URL', env)

    def test_authority_credentials_and_tls_policy_preserved(self):
        env = probe.connection_environment('postgresql://fictional:p%2520@127.0.0.1/fixture?sslmode=verify-full')
        self.assertEqual(env['PGPASSWORD'], 'p%20')
        self.assertEqual(env['PGSSLMODE'], 'verify-full')

    def test_remote_or_unidentified_database_does_not_trigger_a_connection(self):
        for url in ['postgresql://fictional:unused@untrusted.invalid/fixture', 'postgresql:///fixture', 'http://localhost/fixture']:
            with self.assertRaises(ValueError):
                probe.connection_environment(url)

    def test_minimal_environment_keeps_system_clients_resolvable_without_credentials_in_argv(self):
        env = probe.connection_environment('postgresql://fictional:PRIVATE_FIXTURE@127.0.0.1/fixture')
        result = subprocess.CompletedProcess([], 0, stdout='{"ok":true}', stderr='')
        with patch.object(probe.subprocess, 'run', return_value=result) as run:
            self.assertEqual(probe.metadata_query('fictional-os-user', env, 'SELECT 1'), {'ok': True})
        args, kwargs = run.call_args
        self.assertTrue(Path(args[0][0]).is_absolute())
        self.assertTrue(Path(args[0][4]).is_absolute())
        self.assertNotIn('PRIVATE_FIXTURE', ' '.join(args[0]))
        self.assertIn('default_transaction_read_only=on', kwargs['env']['PGOPTIONS'])
        self.assertEqual(kwargs['timeout'], 8)

    def test_raw_exception_and_credentials_are_never_printed(self):
        output = io.StringIO()
        with patch.object(sys, 'argv', ['probe', '--candidate', str(self.root)]), \
             patch.object(probe, 'collect', side_effect=RuntimeError('DO_NOT_PRINT_PRIVATE_VALUE')), \
             contextlib.redirect_stdout(output):
            self.assertEqual(probe.main(), 2)
        self.assertNotIn('DO_NOT_PRINT_PRIVATE_VALUE', output.getvalue())
        self.assertEqual(json.loads(output.getvalue())['blockers'], ['PRODUCTION_METADATA_UNVERIFIED'])

    def test_passing_metadata_cannot_claim_a_backup_or_release_is_verified(self):
        output = io.StringIO()
        with patch.object(sys, 'argv', ['probe', '--candidate', str(self.root)]), \
             patch.object(probe, 'collect', return_value=copy.deepcopy(self.report)), \
             contextlib.redirect_stdout(output):
            self.assertEqual(probe.main(), 0)
        result = json.loads(output.getvalue())
        self.assertEqual(result['release_status'], 'NOT_READY')
        self.assertIn('backup/restore', result['later_release_gates'])


if __name__ == '__main__':
    unittest.main()
