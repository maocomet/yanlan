import{startReadOnlyApp}from'./read-only.js';
import{loadConfig}from'../config/index.js';
try{const config=loadConfig();const app=await startReadOnlyApp(config);await app.listen({host:config.host,port:config.port});}
catch{console.error('Yanlan read-only fallback could not start; inspect protected local service diagnostics');process.exitCode=1;}
