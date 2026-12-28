// Synthetic test fixture: writes only to the caller's temporary directory.
import path from 'node:path';
import { supervise } from './run-contained-test.mts';

const root = process.argv[2];
if (!root || !path.basename(root).startsWith('TEST-source-cgroup-signal-')) throw new Error('synthetic directory required');
const ready = path.join(root, 'ready');
const worker = 'process.on("SIGTERM",()=>{});setInterval(()=>{},1000)';
const leader = 'const {spawn}=require("node:child_process"),fs=require("node:fs");' +
  'const p=spawn(process.execPath,["-e",process.argv[1]],{detached:true,stdio:"ignore"});' +
  'p.unref();fs.writeFileSync(process.argv[2],String(p.pid),{flag:"wx"});setInterval(()=>{},1000)';
const quote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;
process.exitCode = await supervise([process.execPath, '-e', leader, worker, ready].map(quote).join(' '));
