import {makeConnectedServer} from '../../ui/diary/serve.mjs';
const server=makeConnectedServer({backendPort:4570});
const handler=server.listeners('request')[0];server.removeAllListeners('request');
server.on('request',(req,res)=>{
 if(req.url==='/healthz'){
  res.writeHead(200,{'content-type':'application/json','cache-control':'no-store'});
  res.end(JSON.stringify({frontend:'memory-acceptance',backend:'isolated-memory-acceptance',build:'df45a183f01b3da0d091d4f8da3b4c62d475eea8',fixtures:true,real_model_calls:false,production_entry_switched:false}));return;
 }
 handler(req,res);
});
server.listen(4571,'127.0.0.1',()=>console.log('Memory acceptance frontend ready; independent loopback backend.'));
