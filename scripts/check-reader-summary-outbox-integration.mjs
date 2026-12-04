import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';

// Disposable test containers only: never consult DATABASE_URL or broker credentials.
if(process.platform!=='linux')throw Error('This isolated gate requires a dedicated Linux Docker host');
const root=resolve('.');const id=randomBytes(6).toString('hex');
const tmp=mkdtempSync(join(tmpdir(),'TEST-reader-summary-'));const socket=join(tmp,'pgsocket');mkdirSync(socket);chmodSync(tmp,0o755);chmodSync(socket,0o777);
const network=`test-reader-summary-net-${id}`,pg=`test-reader-summary-pg-${id}`,rabbit=`test-reader-summary-rabbit-${id}`,nodeImage=`test-reader-summary-node-${id}`;
const useSudo=process.env.TEST_READER_SUMMARY_DOCKER_SUDO==='1';
const docker=(args,opts={})=>execFileSync(useSudo?'sudo':'docker',useSudo?['-n','docker',...args]:args,{encoding:'utf8',stdio:['pipe','pipe','pipe'],...opts});
const cleanup=(args)=>{try{docker(args)}catch{/* Cleanup is best effort. */}};
const images=['postgres@sha256:d74eeac9a635390a49bc21bd49fccd973de707e2a53a76ac49b552b8712ec46f','rabbitmq@sha256:c601bbed8c3138c74d13439d1db867c106ec76029c3c9e458c11e18c3de25b2e','node@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530'];
const tests=['reader-summary-outbox-rabbit','reader-summary-uow-postgres','reader-summary-worker-recovery','reader-summary-request-reliability','scan-attempt-compatibility'];
const migration=readFileSync(join(root,'prisma/migrations/20260723153000_tenant_row_level_security/migration.sql'),'utf8').replace(/^SET LOCAL ROLE .*;\s*$/gmu,'');
const deps=realpathSync(join(root,'node_modules'));
const mounts=['--mount',`type=bind,src=${root},dst=${root}`];
if(!deps.startsWith(root+'/'))mounts.push('--mount',`type=bind,src=${deps},dst=${deps}`);
mounts.push('--mount',`type=bind,src=${tmp},dst=${tmp}`);

const psql=(database,sql)=>docker(['exec','-i',pg,'psql','-U','postgres','-d',database,'-v','ON_ERROR_STOP=1'],{input:sql});
const nodeRun=(database,args)=>{
 const env={DATABASE_URL:`postgresql://postgres:password@localhost:5432/${database}?host=${socket}`,
  TEST_READER_SUMMARY_PG_SOCKET:socket,TEST_READER_SUMMARY_PG_DB:database,
  TEST_READER_SUMMARY_AMQP_URL:`amqp://TESTuser:password@${rabbit}:5672`,PRISMA_SCHEMA_ENGINE_BINARY:join(root,'node_modules/@prisma/engines/schema-engine-debian-openssl-3.0.x'),NODE_OPTIONS:'--experimental-vm-modules'};
 const options=Object.entries(env).flatMap(([key,value])=>['-e',`${key}=${value}`]);
 return docker(['run','--rm','--pull=never','--network',network,'--memory','768m','--cpus','2',...mounts,'-w',root,...options,'--entrypoint',`${tmp}/node`,images[0],...args],{stdio:'inherit'});
};
try{
 if(!existsSync(join(root,'prisma/generated/client/client.ts')))throw Error('Run npm run prisma:generate before the isolated gate');
 docker(['info','--format','{{.ServerVersion}}']);for(const image of images)docker(['image','inspect',image]);
 try{docker(['network','create','--internal',network])}catch{let created=false;for(let i=60;i<100;i++){try{docker(['network','create','--internal','--subnet',`198.18.${i}.0/24`,network]);created=true;break}catch{/* Try another isolated range. */}}if(!created)throw Error('Cannot allocate isolated Docker network')}
 docker(['run','-d','--pull=never','--name',pg,'--network','none','--tmpfs','/var/lib/postgresql/data:rw,size=512m','--mount',`type=bind,src=${socket},dst=/var/run/postgresql`,'--memory','512m','-e','POSTGRES_PASSWORD=password',images[0]]);
 docker(['run','-d','--pull=never','--name',rabbit,'--network',network,'--memory','768m','--cpus','1','--tmpfs','/var/lib/rabbitmq:rw,size=128m','-e','RABBITMQ_DEFAULT_USER=TESTuser','-e','RABBITMQ_DEFAULT_PASS=password','-e','RABBITMQ_SERVER_ADDITIONAL_ERL_ARGS=+S 2:2',images[1]]);
 for(const [container,command] of [[pg,['pg_isready','-U','postgres']],[rabbit,['rabbitmq-diagnostics','-q','ping']],[rabbit,['rabbitmq-diagnostics','-q','check_running']],[rabbit,['rabbitmq-diagnostics','-q','check_port_connectivity']]]){
  let ready=false;for(let i=0;i<60;i++){try{docker(['exec',container,...command]);ready=true;break}catch{await new Promise(r=>setTimeout(r,1000))}}
  if(!ready){const state=docker(['inspect','--format','{{.State.Status}} exit={{.State.ExitCode}} oom={{.State.OOMKilled}}',container]).trim();let logs='';try{logs=docker(['logs','--tail','30',container])}catch{/* Diagnostics are best effort. */}throw Error(`Synthetic container ${container} did not become ready: ${state}\n${logs}`);}
 }
 docker(['create','--name',nodeImage,images[2]]);docker(['cp',`${nodeImage}:/usr/local/bin/node`,`${tmp}/node`]);docker(['rm',nodeImage]);
 psql('postgres',"CREATE ROLE social_monitor_public_schema_owner NOLOGIN; CREATE ROLE test_scan_runtime LOGIN PASSWORD 'password' NOSUPERUSER NOBYPASSRLS; CREATE ROLE social_monitor_tenant_system_runtime NOLOGIN; CREATE ROLE test_summary_runtime LOGIN PASSWORD 'password' NOSUPERUSER NOBYPASSRLS; GRANT social_monitor_tenant_system_runtime TO test_summary_runtime;");
 for(let i=0;i<tests.length;i++){
  const database=`test_reader_summary_${id}_${i}`;psql('postgres',`CREATE DATABASE ${database}`);
  nodeRun(database,['./node_modules/prisma/build/index.js','db','push']);
  psql(database,'GRANT USAGE ON SCHEMA public TO test_summary_runtime; GRANT SELECT,INSERT,UPDATE,DELETE ON ALL TABLES IN SCHEMA public TO test_summary_runtime;');
  psql(database,migration);
  nodeRun(database,['./node_modules/jest/bin/jest.js','--config','jest.reader-summary-integration.config.mjs','--runInBand','--runTestsByPath',`scripts/lib/${tests[i]}.integration.ts`,'--silent']);
 }
 console.log('Isolated reader summary outbox integration gate passed');
}finally{
 cleanup(['rm','-f',pg,rabbit,nodeImage]);cleanup(['network','rm',network]);cleanup(['run','--rm','--pull=never','--network','none','--mount',`type=bind,src=${tmp},dst=/test`,'--entrypoint','sh',images[0],'-c','rm -rf /test/pgsocket /test/node']);rmSync(tmp,{recursive:true,force:true});
}
