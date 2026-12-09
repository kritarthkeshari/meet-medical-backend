// Isolated PostgreSQL only. This runner never loads the application's DATABASE_URL.
const {spawnSync}=require('node:child_process');
const crypto=require('node:crypto');
const fs=require('node:fs');
const container=`docnity-registration-e2e-${crypto.randomBytes(5).toString('hex')}`;
const password=crypto.randomBytes(24).toString('hex');
let created=false;
function docker(args,options={}){const r=spawnSync('docker',args,{encoding:'utf8',windowsHide:true,...options});if(r.status!==0)throw new Error(`Docker failed: ${r.stderr||r.error?.message}`);return r.stdout.trim();}
function node(args,env){const r=spawnSync(process.execPath,args,{stdio:'inherit',env,windowsHide:true});if(r.status!==0)throw new Error(`Test command failed (${r.status})`);}
(async()=>{try{
 docker(['run','--detach','--name',container,'--publish','127.0.0.1::5432','--env','POSTGRES_PASSWORD','--env','POSTGRES_DB=docnity_registration_e2e','postgres:16-alpine'],{env:{...process.env,POSTGRES_PASSWORD:password}});created=true;
 let ready=false;for(let i=0;i<40;i++){const r=spawnSync('docker',['exec',container,'pg_isready','-U','postgres','-d','docnity_registration_e2e'],{windowsHide:true});if(r.status===0){ready=true;break;}await new Promise(r=>setTimeout(r,500));}if(!ready)throw new Error('Test database did not become ready');
 const port=docker(['port',container,'5432/tcp']).split(':').pop();
 const env={...process.env,DATABASE_URL:`postgresql://postgres:${password}@127.0.0.1:${port}/docnity_registration_e2e?schema=public&connection_limit=5`,NODE_ENV:'test',REGISTRATION_E2E_ISOLATED:'1',JWT_SECRET:'registration-e2e-only-secret',ENCRYPTION_KEY:'0'.repeat(64),BOOKING_AUTO_REFUNDS_ENABLED:'false',RAZORPAY_MODE:'test',RAZORPAY_KEY_ID:'rzp_test_registration',RAZORPAY_KEY_SECRET:'registration-test-only',FIREBASE_PROJECT_ID:'',FIREBASE_CLIENT_EMAIL:'',FIREBASE_PRIVATE_KEY:''};
 console.log('Preparing a fresh isolated PostgreSQL registration test database.');
 node(['node_modules/prisma/build/index.js','db','push','--skip-generate'],env);
 // Exercise the actual additive migration SQL, rather than only db push's table.
 docker(['exec',container,'psql','-U','postgres','-d','docnity_registration_e2e','-v','ON_ERROR_STOP=1','-c','DROP TABLE provider_registration_drafts;']);
 docker(['exec','-i',container,'psql','-U','postgres','-d','docnity_registration_e2e','-v','ON_ERROR_STOP=1'],{input:fs.readFileSync('prisma/migrations/202610240001_provider_registration_drafts/migration.sql','utf8')});
 docker(['exec',container,'psql','-U','postgres','-d','docnity_registration_e2e','-v','ON_ERROR_STOP=1','-c',`CREATE UNIQUE INDEX provider_requests_one_pending ON provider_requests ("staffProfileId") WHERE status='PENDING';`]);
 node(['node_modules/jest/bin/jest.js','--config','jest.registration-e2e.config.cjs','--runInBand'],env);
 }finally{if(created)docker(['rm','--force','--volumes',container]);}
})().catch(error=>{console.error(error.message);process.exitCode=1;});
