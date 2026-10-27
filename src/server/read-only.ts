import pg from 'pg';
import type{FastifyInstance}from'fastify';
import{loadConfig,type AppConfig}from'../config/index.js';
import{createDb}from'../db/db.js';
import{createSecretStore}from'../secret/index.js';
import{buildApp}from'./app.js';

/** Separate fallback entry: no startup recovery, private Tool Runtime listener, model runs or MCP hydration. */
export async function startReadOnlyApp(config:AppConfig=loadConfig()):Promise<FastifyInstance>{
 if(!config.databaseUrl)throw Error('Read-only fallback requires its existing database');
 const connection=new URL(config.databaseUrl);
 // Override even an existing libpq options parameter; deployment credentials remain server-side.
 const options=(connection.searchParams.get('options')??'')+' -c default_transaction_read_only=on';
 connection.searchParams.set('options',options);
 const pool=new pg.Pool({connectionString:connection.href,max:5,options,connectionTimeoutMillis:10000});
 const app=buildApp({config:{...config,readOnlyMode:true},db:createDb(pool),logger:false,
   secretStore:config.secretMasterKey?createSecretStore(config.secretMasterKey):undefined});
 app.addHook('onClose',async()=>{await pool.end();});
 try{await app.ready();return app;}catch(error){await pool.end();throw error;}
}
