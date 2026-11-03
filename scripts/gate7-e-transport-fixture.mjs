let input = '';
for await (const chunk of process.stdin) input += chunk;
const record = JSON.parse(input);
const mode = record.mode;
process.stdout.write(`${JSON.stringify({ phase:'A',ok:true,model_invocations:0 })}\n`);
if (mode === 'execute') process.stdout.write(`${JSON.stringify({ phase:'B',success:true,model_invocations:1 })}\n`);
process.stdout.write(`${JSON.stringify({ phase:'cleanup',done:true,model_invocations:mode === 'execute' ? 1 : 0 })}\n`);
