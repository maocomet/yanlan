#!/usr/bin/env python3
"""Fictional PG16 rehearsal only: fresh local instance, no production fallback.
No external model or private deployment settings are read. Cleans up only the
instance it creates. stdout is stage evidence, not SQL/credentials.
"""
import getpass
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import shutil
import socket
import subprocess
import tempfile

ROOT=Path(__file__).resolve().parents[2]
BIN='/usr/lib/postgresql/16/bin/'

def command(args, *, env=None, data=None, timeout=240):
    p=subprocess.run(args,cwd=ROOT,env=env,input=data,text=True,capture_output=True,timeout=timeout)
    if p.returncode:raise RuntimeError('fixture_command_failed')
    return p.stdout

def main():
    if os.geteuid()==0:raise RuntimeError('fixture_must_not_be_root')
    spec=importlib.util.spec_from_file_location('release_sql',Path(__file__).with_name('memory-v2-release-sql.py'))
    lib=importlib.util.module_from_spec(spec);spec.loader.exec_module(lib)
    critical=[Path(__file__),ROOT/'ops/v03/memory-v2-release-sql.py',ROOT/'ops/v03/memory-v2-write-gate.py',ROOT/'ops/v03/memory-v2-local-auth.py',ROOT/'ops/v03/memory-v2-safe-release.py',ROOT/'tests/memory-release-process.mjs',ROOT/'src/server/app.ts']
    before_code={str(p.relative_to(ROOT)):hashlib.sha256(p.read_bytes()).hexdigest() for p in critical}
    directory=Path(tempfile.mkdtemp(prefix='yanlan-memory-release-fixture-'));directory.chmod(0o700)
    data=directory/'data';unix=directory/'socket';unix.mkdir(mode=0o700)
    with socket.socket() as s:s.bind(('127.0.0.1',0));port=s.getsockname()[1]
    env=dict(os.environ,PGHOST=str(unix),PGPORT=str(port),PGUSER=getpass.getuser(),PGDATABASE='postgres',PGPASSWORD='',PGPASSFILE='/dev/null')
    # This fictional cluster binds loopback only for existing integration harnesses.
    command([BIN+'initdb','-D',str(data),'--no-locale','--encoding=UTF8','--auth-local=trust','--auth-host=trust'])
    command([BIN+'pg_ctl','-D',str(data),'-l',str(directory/'fixture.log'),'-o',"-c listen_addresses='127.0.0.1' -c unix_socket_directories='"+str(unix)+"' -c unix_socket_permissions=0700 -c port="+str(port),'-w','start'])
    checks=[]
    def sql(text, who=None, success=True):
        p=subprocess.run([BIN+'psql','-XqAt','-v','ON_ERROR_STOP=1'],input=text,text=True,env=dict(env,**({'PGUSER':who} if who else {})),capture_output=True,timeout=120)
        if (p.returncode==0)!=success:raise RuntimeError('fixture_sql_expectation_failed')
        return p.stdout.strip()
    def passed(name):checks.append(name);print('PASS '+name,flush=True)
    try:
        name='yanlan_memory_release_test';sql('CREATE DATABASE '+name+" TEMPLATE template0 ENCODING 'UTF8';");env['PGDATABASE']=name
        url='postgresql://'+getpass.getuser()+'@127.0.0.1:'+str(port)+'/'+name
        env.update(TEST_DATABASE_URL=url,TEST_DATABASE_NAME=name,DATABASE_URL=url,PG_BIN=BIN.rstrip('/'))
        old=directory/'old';shutil.copytree(ROOT/'drizzle',old)
        journal=json.loads((old/'meta/_journal.json').read_text());journal['entries']=journal['entries'][:37];(old/'meta/_journal.json').write_text(json.dumps(journal))
        code="import {runMigrations} from './dist/scripts/migrate.js'; await runMigrations(process.env.TEST_DATABASE_URL,process.env.FIXTURE_MIGRATIONS);"
        command(['node','--input-type=module','-e',code],env=dict(env,FIXTURE_MIGRATIONS=str(old)))
        sql('CREATE ROLE fixture_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT; GRANT USAGE ON SCHEMA public TO fixture_app; GRANT ALL ON ALL TABLES IN SCHEMA public TO fixture_app; GRANT USAGE,SELECT ON ALL SEQUENCES IN SCHEMA public TO fixture_app;')
        applied=[(hashlib.sha256((ROOT/'drizzle'/(x['tag']+'.sql')).read_bytes()).hexdigest(),x['when']) for x in journal['entries']]
        tx=lib.transaction(ROOT,applied,'fixture_app','fixture_reader','fixture_worker').replace('CURRENT_DATABASE_PLACEHOLDER',name)
        sql(tx.removesuffix('COMMIT;')+"DO $$ BEGIN RAISE EXCEPTION 'fictional_failure'; END $$; COMMIT;",success=False)
        assert sql('SELECT count(*) FROM drizzle.__drizzle_migrations')=='37'
        assert sql("SELECT count(*) FROM pg_roles WHERE rolname IN ('fixture_reader','fixture_worker')")=='0'
        assert sql("SELECT count(*) FROM pg_extension WHERE extname='vector'")=='0'
        sql('UPDATE managed_memory SET title=title WHERE false;',who='fixture_app')
        passed('injected activation failure rolls back roles, extension, all four migrations and permissions; existing app writer stays usable')
        sql(tx)
        assert sql('SELECT count(*) FROM drizzle.__drizzle_migrations')=='41'
        assert sql("SELECT extversion FROM pg_extension WHERE extname='vector'")=='0.8.7'
        sql('UPDATE managed_memory SET title=title WHERE false;',who='fixture_app')
        passed('exact production 0036 prefix -> 0037–0040 + pgvector 0.8.7 + grants/trigger activation committed atomically')

        gate_spec=importlib.util.spec_from_file_location('gate',Path(__file__).with_name('memory-v2-write-gate.py'))
        gate=importlib.util.module_from_spec(gate_spec);gate_spec.loader.exec_module(gate)
        sql(gate.INSTALL)
        result=subprocess.run([BIN+'psql','-XqAt','-v','ON_ERROR_STOP=1','-v','VERBOSITY=sqlstate','-c','INSERT INTO generation DEFAULT VALUES'],env=env,capture_output=True,text=True)
        assert result.returncode and '55000' in result.stderr
        sql(gate.REMOVE)
        assert sql("SELECT count(*) FROM pg_trigger WHERE tgname='yanlan_release_generation_gate_v2'")=='0'
        passed('transactional cutover gate blocks generation insertion before dispatch with 55000; removed without changing rows')

        for who in ('fixture_reader','fixture_worker'):
            sql('SELECT count(*) FROM managed_memory;',who=who)
            sql('DELETE FROM managed_memory WHERE false;',who=who,success=False)
            sql('SET ROLE fixture_app;',who=who,success=False)
        sql('UPDATE memory_check_run_v2 SET status=status WHERE false;',who='fixture_worker')
        sql('UPDATE memory_check_run_v2 SET status=status WHERE false;',who='fixture_reader',success=False)
        passed('actual independent role connections: reader cannot write; worker only checkup state; neither can assume app or mutate authoritative memory')
        # Rehearse narrowly scoped peer auth; old rules are preserved byte-for-byte.
        hba=data/'pg_hba.conf';ident=data/'pg_ident.conf';old_hba=hba.read_text();old_ident=ident.read_text()
        auth_spec=importlib.util.spec_from_file_location('auth',Path(__file__).with_name('memory-v2-local-auth.py'))
        auth=importlib.util.module_from_spec(auth_spec);auth_spec.loader.exec_module(auth)
        new_hba,new_ident=auth.plan(old_hba,old_ident,name,getpass.getuser(),'fixture_reader','fixture_worker')
        hba.write_text(new_hba);ident.write_text(new_ident)
        assert sql('SELECT count(*) FROM pg_hba_file_rules WHERE error IS NOT NULL')=='0'
        sql('SELECT pg_reload_conf();')
        import time;time.sleep(0.3)
        assert sql('SELECT current_user;',who='fixture_reader')=='fixture_reader'
        assert sql('SELECT current_user;',who='fixture_worker')=='fixture_worker'
        sql('DELETE FROM managed_memory WHERE false;',who='fixture_worker',success=False)
        # Wrong OS identity cannot use a different role through our exact map.
        sql('CREATE ROLE fixture_denied LOGIN;')
        hba.write_text('local '+name+' fixture_denied peer map=yanlan_memory_v2\n'+hba.read_text());sql('SELECT pg_reload_conf();');time.sleep(0.3)
        sql('SELECT current_user;',who='fixture_denied',success=False)
        hba.write_text(old_hba);ident.write_text(old_ident);sql('SELECT pg_reload_conf();');time.sleep(0.3)
        passed('scoped local peer map authenticates only intended DB roles; unrelated identity denied; original HBA/ident restored without restart')
        command(['node','tests/memory-vector-migration.mjs'],env=env);passed('real concurrent writer, failed permission activation, 42501 window and compatible re-upgrade rehearsal')
        command(['node','tests/memory-relations-migration.mjs'],env=env);passed('relations migration and superseded compatibility')
        command(['node','tests/memory-checkup-migration.mjs'],env=env);passed('checkup restricted roles, dump/restore and feature-off compatibility')
        command(['node','tests/memory-v2-integration-restore.mjs'],env=env);passed('all-table fictional dump/restore, CAS, append epochs, relations, todo privacy and data-preserving re-upgrade')
        command(['node','node_modules/vitest/vitest.mjs','run','tests/release-upgrade-rollback.db.test.ts','--retry=0'],env=env);passed('production-mode compatible read-only fallback has no attachment recovery or TTS scheduler; new-data preserving re-upgrade')
        command(['node','tests/memory-release-process.mjs'],env=env);passed('actual compiled entrypoint cutover normal -> compatible read-only -> normal, login/CAS/data/defaults preserved using restricted app role')
        assert before_code=={str(p.relative_to(ROOT)):hashlib.sha256(p.read_bytes()).hexdigest() for p in critical},'source changed during rehearsal'
        output={'fixture':'new isolated PG16, synthetic data only','checks':checks,'production_database_accessed':False,'paid_requests':0,'pgvector_version':'0.8.7','source_file_hashes':before_code}
        report=ROOT/'reports/memory-perf-production-release-resume-20261106/evidence/isolated-rehearsal.json';report.write_text(json.dumps(output,indent=2)+'\n')
    finally:
        command([BIN+'pg_ctl','-D',str(data),'-m','fast','-w','stop'])
        # Retain failure diagnostics only for fictional data, inside private tmp.
        print('fixture stopped',flush=True)

if __name__=='__main__':main()
